"""Check that the installed approval-md offers everything the launcher passes it (a build step, as root).

Usage: /usr/bin/python3 -I check_approval_help.py <up-help.txt> <serve-help.txt>

The two files hold `approval up --help` and `approval serve --help`, run by the build as the approvald user from an
empty environment (which also proves that uid can run the CLI). The control plane's checkpoint build makes the same
check (build-checkpoint.js REQUIRED_FLAGS and assertApprovalMdCapabilities): an approval-md without one of these
flags would start a daemon that refuses its own argv on every start. One thing more here: the image's approvald
always listens on a unix socket (the supervisor's /run/av-approvald/serve.sock), so `serve` must take
`unix:<path>`, which the checkpoint build needs only in its unix mode.

Prints one line, `approval_md_capabilities=<word>`: `ok`, `no-help` (a file empty or unreadable),
`missing-flags` (stderr lists them) or `no-unix-listen`. Exit 0 only for `ok`. Standard library only.
"""

import re
import sys

#: Every flag the launcher passes, by subcommand (`up`'s help names `--dir` only as "every daemon run flag").
REQUIRED_FLAGS = {
    "up": ["--no-preflight", "--no-web", "--api-base", "--no-telegram"],
    "serve": ["--dir", "--listen", "--hook-harness-cap", "--hook-threads", "--as"],
}
UNIX_LISTEN = "unix:<path>"


def flag_named(flag, text):
    """The control plane's test: the flag after a start of line, space, [, |, / or (, and not followed by a word."""
    return re.search(r"(^|[\s\[|/(])" + re.escape(flag) + r"(?![\w-])", text, re.M) is not None


def check(helps):
    """`helps`: {"up": text, "serve": text}. Returns (word, missing)."""
    if not all(helps.get(sub, "").strip() for sub in REQUIRED_FLAGS):
        return "no-help", []
    missing = [f"{sub} {flag}" for sub, flags in REQUIRED_FLAGS.items() for flag in flags
               if not flag_named(flag, helps[sub])]
    if missing:
        return "missing-flags", missing
    if UNIX_LISTEN not in helps["serve"]:
        return "no-unix-listen", []
    return "ok", []


def main(argv):
    if len(argv) != 3:
        print("usage: check_approval_help.py <up-help.txt> <serve-help.txt>", file=sys.stderr)
        return 64
    helps = {}
    for sub, path in zip(("up", "serve"), argv[1:]):
        try:
            with open(path, encoding="utf-8", errors="replace") as handle:
                helps[sub] = handle.read()
        except OSError:
            helps[sub] = ""
    word, missing = check(helps)
    print("approval_md_capabilities=" + word)
    if word != "ok":
        detail = ", ".join(missing) if missing else word
        print(f"error: approval-md lacks what the launcher needs ({detail}); pin an APPROVAL_MD_VERSION that has it",
              file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
