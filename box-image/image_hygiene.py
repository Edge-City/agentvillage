"""The box image's hygiene check: the last build step, as root (the control plane's checkpoint hygiene, for an image).

Usage (the Dockerfile's, under the base's /usr/bin/python3 -I, as root):
  image_hygiene.py baseline <out.json>                 the first build step: what the base already has
  image_hygiene.py check <baseline.json> [--hermes-patched] [<path>...]
                                                       the last: <path>s are more files the build wrote, held to the
                                                       installed trees' rule; --hermes-patched adds the two Hermes
                                                       files the build patches, found as the build finds them
  image_hygiene.py hermes-patched                      prints those two files, one per line

The build's last step and the image check (box-image/image_check.sh, run in the finished image) both run
`check /opt/av-box/build/baseline.json --hermes-patched`, so the two judge the same files: the patched files' paths
are found in one place (PATCHED_FILES_CODE), not written twice.

`baseline` records every setuid or setgid file and every file with a file capability on the base's root
filesystem, before this build changes anything, and prints `image_hygiene_baseline=taken`. `check` prints
`image_hygiene=clean`; or `image_hygiene=no-baseline` (the baseline cannot be read) or `image_hygiene=no-hermes`
(--hermes-patched, and Hermes's interpreter does not name the two files), exit 1; or `image_hygiene=dirty` with one
stderr line per finding (`dirty <kind> <path>`), exit 1:

  store         an approvald store, env file or token anywhere the image could carry one: /var/lib/approvald not
                empty, /home/hermes/.approvald, the hook's /home/hermes/.hermes/approval, /run/av-approvald or
                /run/av-approvald-store not empty, or a folder named .approvald or a file named agent-token anywhere.
                A baked store or token would be every box's.
  token         a token-shaped file under /opt/av-box or /opt/approvald: by name (.env, .npmrc, agent-token,
                *.pem, *.key, an ssh key, ...) or by content (a private key block, a GitHub, npm, Fly, AWS,
                OpenRouter or Anthropic token, a Telegram bot token, or an env line giving a *_TOKEN, *_SECRET,
                *_PASSWORD or *_KEY a long literal).
  setid         a setuid or setgid file the base did not have (the whole root filesystem against the baseline).
  capability    a file capability the base did not have (the same).
  missing       an installed tree or file that is not there.
  owner, writable, setid-installed, dangling-link
                in every tree this build installs (/opt/av-box, /opt/approvald, /opt/node with approval-md in
                it, the /usr/local/bin/approval wrapper, the patched Hermes files) and in whatever is at
                /usr/local/bin/node, npm, npx and bun (the build's link or the base's own; absent is fine): not root's,
                writable by group or other, setuid or setgid, or a link that leads nowhere; and in every folder
                above each one, and above each fully resolved target: not root's or writable by group or other.
                A link is judged by what it points at, and its own owner too.
  sudoers       a sudo rule naming hermes or approvald, or one for ALL users.
  group         hermes or approvald in a group that hands out root, the disk, logs or the shadow file.

Every image path is joined under ROOT ("/" in the image); only a test that imports this module points it at a
folder of its own. Standard library only.
"""

import json
import os
import re
import stat
import subprocess
import sys

ROOT = "/"
#: The uid every installed file must belong to (root); a test sets its own.
OWNER_UID = 0
STORE_EMPTY = ["/var/lib/approvald", "/run/av-approvald", "/run/av-approvald-store"]
STORE_ABSENT = ["/home/hermes/.approvald", "/home/hermes/.hermes/approval"]
STORE_NAMES_DIR = {".approvald"}
STORE_NAMES_FILE = {"agent-token"}
TOKEN_TREES = ["/opt/av-box", "/opt/approvald"]
#: approval-md is installed under /opt/node; /usr/local/bin/approval is the wrapper the build writes (required).
INSTALLED_TREES = ["/opt/av-box", "/opt/approvald", "/opt/node"]
INSTALLED_PATHS = ["/usr/local/bin/approval"]
#: Whatever is at these names, linked by this build into /opt/node or /opt/av-box/bin, or kept from the base: present,
#: judged with every link resolved (the entry, its fully resolved target and every folder on the way to it); absent,
#: fine. A Node or Bun any user's PATH can reach is held to the installed trees' rule whoever put it there.
RESOLVED_PATHS = ["/usr/local/bin/node", "/usr/local/bin/npm", "/usr/local/bin/npx", "/usr/local/bin/bun"]
SUDOERS = ["/etc/sudoers", "/etc/sudoers.d"]
USERS = ("hermes", "approvald")
PRIVILEGED_GROUPS = {"root", "sudo", "wheel", "adm", "disk", "shadow", "staff", "docker", "lxd", "kvm"}
#: Read from each file for the content sweep (the Bun binary is ~90 MB; a token is near the top of a token file).
SCAN_BYTES = 1 << 20

TOKEN_NAMES = {"agent-token", "tenant-token", "token", ".env", ".npmrc", ".netrc", ".git-credentials", ".pypirc",
               "credentials", "credentials.json", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"}
TOKEN_SUFFIXES = (".token", ".pem", ".key", ".p12", ".pfx")
TOKEN_CONTENT = [re.compile(p) for p in (
    rb"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----",
    rb"\bgh[pousr]_[A-Za-z0-9]{36}\b",
    rb"\bgithub_pat_[A-Za-z0-9_]{40,}",
    rb"\bnpm_[A-Za-z0-9]{36}\b",
    rb"_authToken\s*=\s*[^\s$]",
    rb"\bsk-(?:or-v1-|ant-|proj-)[A-Za-z0-9_-]{32,}",
    rb"\b\d{8,10}:AA[A-Za-z0-9_-]{33}\b",
    rb"FlyV1 fm\d_[A-Za-z0-9_+/=-]{20,}",
    rb"\bAKIA[0-9A-Z]{16}\b",
    rb"(?m)^(?:export[ \t]+)?[A-Z][A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|_KEY)=['\"]?[A-Za-z0-9_+/=.:-]{20,}",
)]

SETID = stat.S_ISUID | stat.S_ISGID

#: The two Hermes files the build patches, found as the Dockerfile's patch steps find them: Hermes's own interpreter
#: (an image path) is asked where hermes_cli is. The checkout is the folder above it, holding agent/shell_hooks.py
#: (the shell_hooks patch); the Telegram adapter is plugins/platforms/telegram/adapter.py under HERMES_BUNDLED_PLUGINS
#: when that is set, else under the checkout. A test runs this beside the Dockerfile's own snippets on a fake
#: hermes_cli and holds the answers equal.
HERMES_PYTHON = "/opt/hermes/.venv/bin/python"
PATCHED_FILES_CODE = (
    "import os, hermes_cli\n"
    "root = os.path.dirname(os.path.dirname(os.path.realpath(hermes_cli.__file__)))\n"
    "plugins = os.environ.get('HERMES_BUNDLED_PLUGINS') or os.path.join(root, 'plugins')\n"
    "print(os.path.join(root, 'agent', 'shell_hooks.py'))\n"
    "print(os.path.join(plugins, 'platforms', 'telegram', 'adapter.py'))\n"
)
HERMES_PATCHED_FLAG = "--hermes-patched"


def at(path):
    """An image path under ROOT."""
    return os.path.join(ROOT, path.lstrip("/"))


def shown(real):
    """A path under ROOT as the image sees it."""
    rel = os.path.relpath(real, ROOT)
    return "/" if rel == "." else "/" + rel


def caps_of(path):
    """True when the file at `path` (not followed) carries a file capability. Linux only; elsewhere none can."""
    getxattr = getattr(os, "getxattr", None)
    if getxattr is None:
        return False
    try:
        return bool(getxattr(path, "security.capability", follow_symlinks=False))
    except OSError:
        return False


def walk_root():
    """Every entry of the root filesystem under ROOT, (path, lstat), never crossing onto another device (/proc,
    /sys, /dev and the build's bind mounts) and never following a link."""
    top = os.lstat(ROOT)
    stack = [ROOT]
    while stack:
        current = stack.pop()
        try:
            names = os.listdir(current)
        except OSError:
            continue
        for name in names:
            path = os.path.join(current, name)
            try:
                st = os.lstat(path)
            except OSError:
                continue
            yield path, st
            if stat.S_ISDIR(st.st_mode) and st.st_dev == top.st_dev:
                stack.append(path)


def privilege_set():
    """(setid paths, capability paths) of the root filesystem, as image paths."""
    setid, caps = [], []
    for path, st in walk_root():
        if not stat.S_ISREG(st.st_mode):
            continue
        if st.st_mode & SETID:
            setid.append(shown(path))
        if caps_of(path):
            caps.append(shown(path))
    return sorted(setid), sorted(caps)


def baseline():
    setid, caps = privilege_set()
    return {"setid": setid, "caps": caps}


def store_findings():
    out = []
    for path in STORE_EMPTY:
        real = at(path)
        if os.path.islink(real):
            out.append(("store", path))
        elif os.path.isdir(real) and os.listdir(real):
            out.append(("store", path))
        elif os.path.exists(real) and not os.path.isdir(real):
            out.append(("store", path))
    for path in STORE_ABSENT:
        if os.path.lexists(at(path)):
            out.append(("store", path))
    for path, st in walk_root():
        name = os.path.basename(path)
        if (stat.S_ISDIR(st.st_mode) and name in STORE_NAMES_DIR) or (
                not stat.S_ISDIR(st.st_mode) and name in STORE_NAMES_FILE):
            finding = ("store", shown(path))
            if finding not in out:
                out.append(finding)
    return out


def token_name(name):
    lowered = name.lower()
    return lowered in TOKEN_NAMES or lowered.endswith(TOKEN_SUFFIXES)


def token_findings():
    out = []
    for tree in TOKEN_TREES:
        real = at(tree)
        for current, dirs, files in os.walk(real):
            dirs.sort()
            for name in sorted(files):
                path = os.path.join(current, name)
                if token_name(name):
                    out.append(("token", shown(path)))
                    continue
                try:
                    st = os.lstat(path)
                    if not stat.S_ISREG(st.st_mode):
                        continue
                    with open(path, "rb") as handle:
                        data = handle.read(SCAN_BYTES)
                except OSError:
                    continue
                if any(p.search(data) for p in TOKEN_CONTENT):
                    out.append(("token", shown(path)))
    return out


def judge(path, out, setid=True):
    """One installed entry: a link by what it points at; root's, not group- or other-writable, and (inside a tree,
    `setid`) no setid bit. A folder above a tree is judged on its owner and write bits only, as the control plane's
    checkpoint build judges them: a distribution's setgid /usr/local (group staff, not writable) is not this build's."""
    try:
        st = os.stat(path)
    except OSError:
        out.append(("dangling-link" if os.path.islink(path) else "missing", shown(path)))
        return
    if st.st_uid != OWNER_UID:
        out.append(("owner", shown(path)))
    if st.st_mode & 0o022:
        out.append(("writable", shown(path)))
    if setid and st.st_mode & SETID:
        out.append(("setid-installed", shown(path)))


def chain(path):
    """The image folders from / down to the one holding `path`."""
    parts = [p for p in os.path.dirname(path.rstrip("/")).split("/") if p]
    return ["/"] + ["/" + "/".join(parts[:i + 1]) for i in range(len(parts))]


def installed_findings(extra=()):
    out, seen = [], set()
    above = set()

    def once(image_path):
        if image_path not in seen:
            seen.add(image_path)
            judge(at(image_path), out)

    def ancestor(image_path):
        if image_path not in seen and image_path not in above:
            above.add(image_path)
            judge(at(image_path), out, setid=False)

    for tree in INSTALLED_TREES:
        for folder in chain(tree):
            ancestor(folder)
        real = at(tree)
        if not os.path.lexists(real):
            out.append(("missing", tree))
            continue
        once(tree)
        for current, dirs, files in os.walk(real):
            dirs.sort()
            for name in sorted(dirs) + sorted(files):
                once(shown(os.path.join(current, name)))
    for path in list(INSTALLED_PATHS) + list(extra):
        for folder in chain(path):
            ancestor(folder)
        if not os.path.lexists(at(path)):
            out.append(("missing", path))
            continue
        once(path)
    for path in RESOLVED_PATHS:
        real = at(path)
        try:
            entry = os.lstat(real)
        except OSError:
            continue  # absent: fine
        for folder in chain(path):
            ancestor(folder)
        if entry.st_uid != OWNER_UID:
            out.append(("owner", path))
        if not stat.S_ISLNK(entry.st_mode):
            once(path)
            continue
        target = os.path.realpath(real)
        if not os.path.exists(target):
            out.append(("dangling-link", path))
            continue
        resolved = shown(target)
        for folder in chain(resolved):
            ancestor(folder)
        once(resolved)
    return out


def privilege_findings(before):
    setid, caps = privilege_set()
    out = [("setid", p) for p in setid if p not in set(before.get("setid", []))]
    out += [("capability", p) for p in caps if p not in set(before.get("caps", []))]
    return out


def sudoers_findings():
    rule = re.compile(r"(^|[^A-Za-z0-9_])(" + "|".join(USERS) + r")([^A-Za-z0-9_]|$)|^[ \t]*ALL[ \t]", re.M)
    out = []
    for entry in SUDOERS:
        real = at(entry)
        files = [real] if os.path.isfile(real) else []
        if os.path.isdir(real):
            files = [os.path.join(real, n) for n in sorted(os.listdir(real))]
        for path in files:
            try:
                with open(path, encoding="utf-8", errors="replace") as handle:
                    text = handle.read()
            except OSError:
                continue
            if rule.search(text):
                out.append(("sudoers", shown(path)))
    return out


def group_findings():
    """Each user's groups, from the image's own /etc/passwd and /etc/group."""
    def rows(path):
        try:
            with open(at(path), encoding="utf-8", errors="replace") as handle:
                return [line.rstrip("\n").split(":") for line in handle if line.strip() and not line.startswith("#")]
        except OSError:
            return []

    primary = {r[0]: r[3] for r in rows("/etc/passwd") if len(r) >= 4}
    out = []
    for row in rows("/etc/group"):
        if len(row) < 4 or row[0] not in PRIVILEGED_GROUPS:
            continue
        members = set(filter(None, row[3].split(",")))
        for user in USERS:
            if user in members or primary.get(user) == row[2]:
                out.append(("group", f"{user}:{row[0]}"))
    return out


def hermes_patched_files():
    """The two patched files' image paths (shell_hooks.py, then adapter.py), from Hermes's own interpreter run -I.
    ValueError when it cannot say: no interpreter, an error, or anything but two absolute paths."""
    try:
        proc = subprocess.run([at(HERMES_PYTHON), "-I", "-c", PATCHED_FILES_CODE], capture_output=True, text=True,
                              timeout=300)
    except (OSError, subprocess.SubprocessError) as err:
        raise ValueError(f"{HERMES_PYTHON} could not be run: {err}") from None
    paths = proc.stdout.splitlines()
    if proc.returncode != 0 or len(paths) != 2 or not all(p.startswith("/") for p in paths):
        raise ValueError(f"{HERMES_PYTHON} did not name the two patched files (exit {proc.returncode})")
    return paths


def check(before, extra=()):
    return (store_findings() + token_findings() + privilege_findings(before) + installed_findings(extra)
            + sudoers_findings() + group_findings())


def main(argv):
    if len(argv) == 3 and argv[1] == "baseline":
        data = baseline()
        with open(argv[2], "x", encoding="utf-8") as handle:
            json.dump(data, handle, indent=1, sort_keys=True)
            handle.write("\n")
        print("image_hygiene_baseline=taken")
        return 0
    if len(argv) == 2 and argv[1] == "hermes-patched":
        try:
            paths = hermes_patched_files()
        except ValueError as err:
            print(f"error: {err}", file=sys.stderr)
            return 1
        print("\n".join(paths))
        return 0
    if len(argv) >= 3 and argv[1] == "check":
        try:
            with open(argv[2], encoding="utf-8") as handle:
                before = json.load(handle)
        except (OSError, ValueError):
            print("image_hygiene=no-baseline")
            return 1
        extra = [a for a in argv[3:] if a != HERMES_PATCHED_FLAG]
        if HERMES_PATCHED_FLAG in argv[3:]:
            try:
                extra = hermes_patched_files() + extra
            except ValueError as err:
                print(f"error: {err}", file=sys.stderr)
                print("image_hygiene=no-hermes")
                return 1
        findings = check(before, extra)
        if findings:
            for kind, path in findings:
                print(f"dirty {kind} {path}", file=sys.stderr)
            print("image_hygiene=dirty")
            return 1
        print("image_hygiene=clean")
        return 0
    print("usage: image_hygiene.py baseline <out.json> | check <baseline.json> [--hermes-patched] [<path>...] | "
          "hermes-patched", file=sys.stderr)
    return 64


if __name__ == "__main__":
    sys.exit(main(sys.argv))
