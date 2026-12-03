"""Check approval-md's lockfile before `npm ci` uses it, and the tree `npm ci` installed from it (build steps, as root).

Usage: /usr/bin/python3 -I check_approval_md_lock.py lock <package-lock.json> <APPROVAL_MD_VERSION>
       /usr/bin/python3 -I check_approval_md_lock.py tree <package dir> <package-lock.json>

approval-md publishes no shrinkwrap, so the image carries a lockfile for its whole dependency tree
(box-image/approval-md/package-lock.json, its bytes pinned by APPROVAL_MD_LOCK_SHA256). The build unpacks the checked
approval-md tarball, puts this lock beside its package.json and runs `npm ci --omit=dev --ignore-scripts` there: npm
installs only what the lock names, refuses a lock that disagrees with the package.json, and refuses any tarball whose
sha512 differs from the lock's. No install script runs; the native builds named in NATIVE_BUILDS are run by the
Dockerfile explicitly. The tests run the same functions on the repo's lock and on bad copies.

`lock` prints `approval_md_lock=<word>`:
  ok              lockfileVersion 3, its root approval-md at the given version, every other entry a registry
                  tarball with a sha512 integrity, and no install script in what is installed but NATIVE_BUILDS
  unreadable      not a readable JSON object
  lock-version    not lockfileVersion 3 (npm 10's: every package's resolved and integrity in one `packages` map)
  root-mismatch   the lock's own name or version, or its root entry's, is not approval-md at the given version
  bad-path        an entry that is not a node_modules path, or that names approval-md itself again
  unpinned        an entry with no sha512 integrity, not a tarball on https://registry.npmjs.org/ of its version,
                  a link, or a bundled or in-tree package (npm would take it unverified)
  install-script  a package the install keeps (not dev) that has an install script and is not in NATIVE_BUILDS
  native-missing  a package in NATIVE_BUILDS that the lock does not install

`tree` prints `approval_md_tree=<word>`, after `npm ci`:
  ok              the installed packages are exactly the lock's non-dev entries, each at its locked version,
                  and none but NATIVE_BUILDS has a preinstall, install or postinstall script or a binding.gyp (read
                  from the installed package.json, not from the registry's word in the lock)
  unreadable      the lock, or an installed package.json, cannot be read
  tree-mismatch   a package installed that the lock does not keep, one missing, or one at another version
  install-script  an installed package with an install script or a binding.gyp that is not in NATIVE_BUILDS

Exit 0 only for `ok`; on any other word one stderr line names the entry. Standard library only.
"""

import json
import os
import re
import sys

NAME = "approval-md"
#: The packages whose native build the image runs itself (node-gyp, from source, against /opt/node's headers), by
#: lock path. Every other install script in the tree is never run.
NATIVE_BUILDS = {"node_modules/better-sqlite3"}
#: npm's install-time hooks. `prepare` is not one: npm never runs it for a registry tarball.
INSTALL_HOOKS = ("preinstall", "install", "postinstall")
REGISTRY = "https://registry.npmjs.org/"
INTEGRITY = re.compile(r"sha512-[A-Za-z0-9+/]{86}==")
#: A lock path: node_modules/<name>, nested under other packages; a name is scoped (@scope/name) or plain.
SEGMENT = r"(?:@[a-z0-9][a-z0-9._~-]*/)?[a-z0-9][a-z0-9._~-]*"
LOCK_PATH = re.compile(rf"node_modules/{SEGMENT}(?:/node_modules/{SEGMENT})*")


def package_name(path):
    return path.rsplit("node_modules/", 1)[1]


def read_lock(path):
    try:
        with open(path, encoding="utf-8") as handle:
            lock = json.load(handle)
    except (OSError, ValueError):
        return None
    return lock if isinstance(lock, dict) and isinstance(lock.get("packages"), dict) else None


def kept(entry):
    """npm ci --omit=dev installs every entry but the dev-only ones."""
    return not entry.get("dev")


def check_lock(lock, version):
    """(word, detail) for a parsed lock against the approval-md version the image installs."""
    if lock is None:
        return "unreadable", "the lock is not a JSON object with a packages map"
    if lock.get("lockfileVersion") != 3:
        return "lock-version", f"lockfileVersion is {lock.get('lockfileVersion')!r}, not 3"
    packages = lock["packages"]
    root = packages.get("")
    if not (isinstance(root, dict) and lock.get("name") == NAME and lock.get("version") == version
            and root.get("name") == NAME and root.get("version") == version):
        return "root-mismatch", f"the lock's root is not {NAME}@{version}"
    for path, entry in packages.items():
        if path == "":
            continue
        if not (isinstance(entry, dict) and LOCK_PATH.fullmatch(path)) or package_name(path) == NAME:
            return "bad-path", f"{path!r} is not a dependency's node_modules path"
        name, got = package_name(path), entry.get("version")
        basename = name.rsplit("/", 1)[-1]
        if (entry.get("link") or entry.get("inBundle") or "name" in entry or not isinstance(got, str)
                or entry.get("resolved") != f"{REGISTRY}{name}/-/{basename}-{got}.tgz"
                or not isinstance(entry.get("integrity"), str) or not INTEGRITY.fullmatch(entry["integrity"])):
            return "unpinned", f"{path} is not a registry tarball of its version with a sha512 integrity"
        if kept(entry) and entry.get("hasInstallScript") and path not in NATIVE_BUILDS:
            return "install-script", f"{path} has an install script and is not a native build the image runs"
    for path in sorted(NATIVE_BUILDS):
        if path not in packages or not kept(packages[path]):
            return "native-missing", f"{path} is not installed by the lock"
    return "ok", ""


def installed(package_dir):
    """Every package under <package dir>/node_modules, by lock path (scoped and nested ones included)."""
    found, stack = {}, ["node_modules"]
    while stack:
        rel = stack.pop()
        folder = os.path.join(package_dir, rel)
        if not os.path.isdir(folder):
            continue
        for name in sorted(os.listdir(folder)):
            if name.startswith("."):
                continue
            names = [name]
            if name.startswith("@"):
                names = [f"{name}/{sub}" for sub in sorted(os.listdir(os.path.join(folder, name)))]
            for each in names:
                path = f"{rel}/{each}"
                found[path] = os.path.join(package_dir, path)
                stack.append(f"{path}/node_modules")
    return found


def check_tree(package_dir, lock):
    """(word, detail) for the tree `npm ci` installed in <package dir> from the parsed lock."""
    if lock is None:
        return "unreadable", "the lock is not a JSON object with a packages map"
    want = {path: entry.get("version") for path, entry in lock["packages"].items() if path and kept(entry)}
    have = installed(package_dir)
    if set(have) != set(want):
        extra, missing = sorted(set(have) - set(want)), sorted(set(want) - set(have))
        return "tree-mismatch", f"installed but not locked {extra[:3]}, locked but not installed {missing[:3]}"
    for path, folder in sorted(have.items()):
        try:
            with open(os.path.join(folder, "package.json"), encoding="utf-8") as handle:
                meta = json.load(handle)
        except (OSError, ValueError):
            return "unreadable", f"{path}/package.json cannot be read"
        if not isinstance(meta, dict) or meta.get("version") != want[path]:
            return "tree-mismatch", f"{path} is not at its locked version {want[path]}"
        scripts = meta.get("scripts") if isinstance(meta.get("scripts"), dict) else {}
        native = any(hook in scripts for hook in INSTALL_HOOKS) or os.path.exists(os.path.join(folder, "binding.gyp"))
        if native and path not in NATIVE_BUILDS:
            return "install-script", f"{path} has an install script or a binding.gyp and is not a native build"
    return "ok", ""


def main(argv):
    if len(argv) != 4 or argv[1] not in ("lock", "tree"):
        print("usage: check_approval_md_lock.py lock <package-lock.json> <version> | tree <package dir> "
              "<package-lock.json>", file=sys.stderr)
        return 64
    if argv[1] == "lock":
        prefix = "approval_md_lock="
        word, detail = check_lock(read_lock(argv[2]), argv[3])
    else:
        prefix = "approval_md_tree="
        word, detail = check_tree(argv[2], read_lock(argv[3]))
    print(prefix + word)
    if word != "ok":
        print("error: " + detail, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
