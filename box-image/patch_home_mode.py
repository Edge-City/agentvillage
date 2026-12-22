"""Keep the Hermes home's own folder mode when Hermes saves a credential, at build time (the Dockerfile runs this as root).

Usage: /usr/bin/python3 -I patch_home_mode.py <hermes_constants.py>

HERMES_HOME_MODE is Hermes's own setting for the mode of its home's folders (v2026.9.24, hermes_constants.py
apply_secure_dir_policy; its example is 0701, "pass through, no listing"). One place does not read it:
secure_parent_dir, which every save of auth.json, a lease or a cached secret goes through, sets the file's folder to
0700 whatever the setting says. auth.json sits in the home itself, so the first saved credential closed the home again.

The patch: when that folder is the Hermes home and HERMES_HOME_MODE holds an octal number, the folder takes that mode.
Any other folder (mcp-tokens and the rest), and the home with the setting unset or not a number, is 0700 as upstream.
The files themselves are 0600 either way.

Prints one line, home_mode_patch=<word>. Exit 0 only for `applied`. Any other word (anchor-missing, anchor-twice,
already-applied, not-found, compile-failed, write-failed) fails the build, so a Hermes whose code moved never yields an
image that closes the home unseen. The patched text must compile before it is written; the file is replaced whole (a
temp file beside it, then a rename) and keeps its mode and owner. Standard library only.
"""

import os
import sys

#: In the text this patch writes: what marks the file as patched (the image check counts it).
PATCH_MARKER = "agentvillage overlay patch (box-image/patch_home_mode.py)"

#: The end of secure_parent_dir at v2026.9.24.
ANCHOR = (
    "    with contextlib.suppress(OSError):\n"
    "        os.chmod(parent, 0o700)\n"
    "\n"
    "\n"
    "def _norm_home_path("
)

PATCHED = (
    "    mode = 0o700\n"
    "    # " + PATCH_MARKER + ": the home itself keeps the mode\n"
    "    # HERMES_HOME_MODE gives it (apply_secure_dir_policy); every other folder, or no number there: 0700.\n"
    "    if parent == get_hermes_home().resolve():\n"
    "        with contextlib.suppress(ValueError):\n"
    "            mode = int(os.environ.get(\"HERMES_HOME_MODE\", \"\").strip(), 8)\n"
    "    with contextlib.suppress(OSError):\n"
    "        os.chmod(parent, mode)\n"
    "\n"
    "\n"
    "def _norm_home_path("
)


def patch_source(source):
    """(new source, word): all or nothing."""
    if PATCH_MARKER in source:
        return source, "already-applied"
    found = source.count(ANCHOR)
    if found != 1 or source.count("def secure_parent_dir(") != 1:
        return source, "anchor-twice" if found > 1 else "anchor-missing"
    return source.replace(ANCHOR, PATCHED, 1), "applied"


def patch_file(path):
    """The word for the file at `path`; writes only for `applied`."""
    if not os.path.isfile(path):
        return "not-found"
    path = os.path.realpath(path)
    try:
        with open(path, encoding="utf-8", newline="") as handle:
            source = handle.read()
    except (OSError, UnicodeDecodeError):
        return "write-failed"
    patched, word = patch_source(source)
    if word != "applied":
        return word
    try:
        compile(patched, path, "exec", dont_inherit=True)
    except (SyntaxError, ValueError):
        return "compile-failed"
    tmp = os.path.join(os.path.dirname(path), "." + os.path.basename(path) + "." + str(os.getpid()) + ".av-tmp")
    try:
        info = os.stat(path)
        with open(tmp, "w", encoding="utf-8", newline="") as handle:
            handle.write(patched)
        os.chmod(tmp, info.st_mode & 0o7777)
        if os.geteuid() == 0:
            os.chown(tmp, info.st_uid, info.st_gid)
        os.replace(tmp, path)
    except OSError:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        return "write-failed"
    return word


def main(argv):
    if len(argv) != 2:
        print("usage: patch_home_mode.py <hermes_constants.py>", file=sys.stderr)
        return 64
    word = patch_file(argv[1])
    print("home_mode_patch=" + word)
    if word != "applied":
        print("error: the Hermes home mode patch was not applied (" + word + "); see box-image/README.md", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
