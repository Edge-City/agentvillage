"""Check the box image's pins file (box-image/pins.env) before any build step uses it.

Usage: /usr/bin/python3 -I check_pins.py <pins.env> [--image <HERMES_IMAGE>] [--overlay-ref <OVERLAY_REF>]

The Dockerfile runs this as root before every step that sources the file, and the tests run the same function on
the repo's file and on bad copies, so the build and the tests refuse the same things. Prints one line,
`pins=<word>`, and exits 0 only for `ok`. Any other word fails the build; one line on stderr names the pin (or
the line number) and why. The values are public pins, never secrets.

  bad-line    a line that is neither blank, a `#` comment, nor NAME=value with a shell-inert value
  unknown     a name this file does not pin (a typo is never silently ignored)
  duplicate   a name given twice
  missing     a pin not in the file
  empty       a pin with no value
  pending     a pin still reading PENDING: someone has yet to fill it, so no image can be built
  misshapen   a value of the wrong shape (the control plane's own checkpoint-build rules are the model)
  image-not-by-digest   --image is not `<name>@sha256:<64 hex>`
  image-digest-mismatch --image's digest is not HERMES_IMAGE_DIGEST
  image-repo-mismatch   --image's repository is not HERMES_IMAGE_REPO, exactly (a tag beside the digest included)
  overlay-ref-misshapen --overlay-ref is not a full 40-hex commit
  unreadable  the file cannot be read

Standard library only: it runs under the base's /usr/bin/python3 before anything is installed.
"""

import re
import sys

PENDING = "PENDING"

#: name -> (shape, a check on the parsed match or None). Regexes are the control plane's (build-checkpoint.js).
SHAPES = {
    # Bun 1.2 or later: the overlay's skills need its Unicode 17 tables.
    "BUN_VERSION": (r"(\d{1,3})\.(\d{1,3})\.(\d{1,3})", lambda m: (int(m[1]), int(m[2])) >= (1, 2)),
    "BUN_SHA256": (r"[0-9a-f]{64}", None),
    # Node 20 or later: approval-md's engines floor.
    "NODE_VERSION": (r"(\d{2,3})\.\d{1,3}\.\d{1,3}", lambda m: int(m[1]) >= 20),
    "NODE_SHA256": (r"[0-9a-f]{64}", None),
    "APPROVAL_MD_VERSION": (r"\d{1,4}\.\d{1,4}\.\d{1,6}(-[0-9A-Za-z.]{1,40})?", None),
    "APPROVAL_MD_INTEGRITY": (r"sha512-[A-Za-z0-9+/]{86}==", None),
    "APPROVAL_MD_LOCK_SHA256": (r"[0-9a-f]{64}", None),
    "CP_COMMIT": (r"[0-9a-f]{40}", None),
    "APPROVALD_LAUNCHER_SHA256": (r"[0-9a-f]{64}", None),
    "SHELL_HOOKS_PATCH_SHA256": (r"[0-9a-f]{64}", None),
    "GATE_HARDEN_PATCH_SHA256": (r"[0-9a-f]{64}", None),
    # The Hermes base: its repository (Docker's reference grammar, lowercase, no tag and no registry port) and the
    # digest of what the release's tag named when it was read. --image must be exactly the two joined by `@`.
    "HERMES_IMAGE_REPO": (r"[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*", None),
    "HERMES_IMAGE_DIGEST": (r"sha256:[0-9a-f]{64}", None),
    # A hermes-agent release tag, v2026.9.21 or later (the control plane's floor).
    "HERMES_VERSION": (r"v(\d{4})\.(\d{1,2})\.(\d{1,2})",
                       lambda m: (int(m[1]), int(m[2]), int(m[3])) >= (2026, 9, 21)),
}

#: A line the build may source in sh: a plain assignment, nothing quoted, expanded or run. `:` is inert there (no `~`
#: can follow it, so no tilde expansion); the image digest needs it.
LINE = re.compile(r"([A-Z][A-Z0-9_]*)=([A-Za-z0-9.+/=:_-]*)")
IMAGE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._/:-]*@sha256:[0-9a-f]{64}")
COMMIT = re.compile(r"[0-9a-f]{40}")


def check_text(text):
    """(word, detail, pins): word is "ok" or the first refusal; pins the parsed NAME -> value."""
    pins = {}
    for number, line in enumerate(text.split("\n"), 1):
        if not line.strip() or line.startswith("#"):
            continue
        m = LINE.fullmatch(line)
        if not m:
            return "bad-line", f"line {number} is not NAME=value with a plain value", pins
        name, value = m[1], m[2]
        if name not in SHAPES:
            return "unknown", f"{name} (line {number}) is not a pin of this image", pins
        if name in pins:
            return "duplicate", f"{name} is given twice (line {number})", pins
        pins[name] = value
    for name, (shape, rule) in SHAPES.items():
        if name not in pins:
            return "missing", f"{name} is not in the file", pins
        value = pins[name]
        if not value:
            return "empty", f"{name} has no value", pins
        if value == PENDING:
            return "pending", f"{name} is still PENDING: fill it in before building", pins
        m = re.fullmatch(shape, value)
        if not m or (rule and not rule(m)):
            return "misshapen", f"{name} is not of the shape {shape}", pins
    return "ok", "", pins


def check(text, image=None, overlay_ref=None):
    word, detail, pins = check_text(text)
    if word == "ok" and image is not None:
        repo, _, digest = image.rpartition("@")
        if not IMAGE.fullmatch(image):
            word, detail = "image-not-by-digest", "HERMES_IMAGE must be <image>@sha256:<64 hex>"
        elif digest != pins["HERMES_IMAGE_DIGEST"]:
            word, detail = "image-digest-mismatch", "HERMES_IMAGE's digest is not HERMES_IMAGE_DIGEST in the pins file"
        elif repo != pins["HERMES_IMAGE_REPO"]:
            word, detail = ("image-repo-mismatch",
                            "HERMES_IMAGE must be HERMES_IMAGE_REPO@HERMES_IMAGE_DIGEST from the pins file, no tag")
    if word == "ok" and overlay_ref is not None and not COMMIT.fullmatch(overlay_ref):
        word, detail = "overlay-ref-misshapen", "OVERLAY_REF must be the 40-hex commit the image is built from"
    return word, detail, pins


def main(argv):
    args = argv[1:]
    options = {}
    while len(args) > 1 and args[-2] in ("--image", "--overlay-ref"):
        options[args[-2]] = args[-1]
        args = args[:-2]
    if len(args) != 1:
        print("usage: check_pins.py <pins.env> [--image <ref>] [--overlay-ref <commit>]", file=sys.stderr)
        return 64
    try:
        with open(args[0], encoding="utf-8", newline="") as handle:
            text = handle.read()
    except (OSError, UnicodeDecodeError):
        word, detail = "unreadable", f"{args[0]} cannot be read as text"
    else:
        word, detail, _ = check(text, options.get("--image"), options.get("--overlay-ref"))
    print("pins=" + word)
    if word != "ok":
        print("error: " + detail, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
