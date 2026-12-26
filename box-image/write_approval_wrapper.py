"""Write /usr/local/bin/approval: approval-md's CLI, always on the image's own Node (a build step, as root).

Usage: /usr/bin/python3 -I write_approval_wrapper.py <package dir> <node> <wrapper>
  in the image: /opt/node/lib/node_modules/approval-md /opt/node/bin/node /usr/local/bin/approval

approval-md is installed under the image's Node (/opt/node), never beside a Node the base may already have in
/usr/local. Its CLI is reached at /usr/local/bin/approval (the approvald loop's PATH and the hook's shim look there)
through this two-line wrapper, so it runs on /opt/node/bin/node whatever PATH says:

    #!/bin/sh
    exec /opt/node/bin/node <approval-md's bin script, absolute> "$@"

No PATH lookup and no `env node`. The bin script is read from the installed package.json's `bin` (a string, or
an object's `approval`), resolved with every link followed, and must be a regular file inside the package; its
path is written in, so it must be plain characters. The wrapper is written beside its final place and renamed
over it, mode 0755 (root's, as the build runs it). A wrapper path that already exists is refused: the build never
replaces a command the base has.

Prints one line, `approval_wrapper=<word>`: `written`, or `no-package-json`, `no-bin`, `bin-escapes` (outside the
package, a link included), `bin-not-file`, `path-unsafe`, `node-missing`, `exists`, `no-dir`, `write-failed`.
Exit 0 only for `written`. Standard library only.
"""

import json
import os
import re
import stat
import sys

BIN_NAME = "approval"
#: A path written into the wrapper: plain characters only, so it needs no quoting in sh.
PLAIN = re.compile(r"/[A-Za-z0-9._/@+-]+")


def bin_script(package):
    """(word, absolute path) of the package's `approval` bin script, every link resolved."""
    try:
        with open(os.path.join(package, "package.json"), encoding="utf-8") as handle:
            meta = json.load(handle)
    except (OSError, ValueError):
        return "no-package-json", None
    found = meta.get("bin") if isinstance(meta, dict) else None
    if isinstance(found, dict):
        found = found.get(BIN_NAME)
    if not isinstance(found, str) or not found.strip():
        return "no-bin", None
    root = os.path.realpath(package)
    target = os.path.realpath(os.path.join(root, found))
    if not target.startswith(root + os.sep):
        return "bin-escapes", None
    try:
        st = os.stat(target)
    except OSError:
        return "bin-not-file", None
    if not stat.S_ISREG(st.st_mode):
        return "bin-not-file", None
    return "ok", target


def wrapper_text(node, script):
    return f'#!/bin/sh\nexec {node} {script} "$@"\n'


def write(package, node, wrapper):
    word, script = bin_script(package)
    if word != "ok":
        return word
    if not (PLAIN.fullmatch(script) and PLAIN.fullmatch(node)):
        return "path-unsafe"
    if not (os.path.isabs(node) and os.path.isfile(node) and os.access(node, os.X_OK)):
        return "node-missing"
    if os.path.lexists(wrapper):
        return "exists"
    folder = os.path.dirname(wrapper)
    if not os.path.isdir(folder):
        return "no-dir"
    tmp = os.path.join(folder, f".{os.path.basename(wrapper)}.{os.getpid()}")
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(wrapper_text(node, script))
        os.chmod(tmp, 0o755)
        os.rename(tmp, wrapper)
    except OSError:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        return "write-failed"
    return "written"


def main(argv):
    if len(argv) != 4:
        print("usage: write_approval_wrapper.py <package dir> <node> <wrapper>", file=sys.stderr)
        return 64
    word = write(argv[1], argv[2], argv[3])
    print("approval_wrapper=" + word)
    if word != "written":
        print(f"error: the approval wrapper was not written ({word})", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
