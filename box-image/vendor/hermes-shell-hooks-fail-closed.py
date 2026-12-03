#!/usr/bin/env python3
"""Checkpoint-time patch to the pinned hermes-agent (DATA-228): under
``fail_closed``, a pre_tool_call hook that exits non-zero without a block
directive blocks the call.

UPSTREAM (hermes-agent v2026.9.21 through v2026.9.24, agent/shell_hooks.py
``_evaluate_result``, identical in both). Under ``fail_closed: true`` a hook
blocks the call when it cannot be spawned, when it times out, when it exits 2,
and when it prints something that is not a JSON object. A hook that exits any
OTHER non-zero code (1, 3, 127, a signal's negative code) with nothing usable
on stdout falls through all of those: the exit is logged as a warning, stdout
parses to no directive, and no directive is an allow.

The approval-md-hosted image's patch (hermes-image/patches/
shell_hooks-signal-fail-closed.py, Bountify) closes the negative-code case
only. On a Railway sandbox the hook runs as the agent's own user (the gateway
has NoNewPrivs=1, so there is no setuid switch), and the agent can make its
hook die in more ways than a signal: an interpreter that is missing, a shim
that cannot read its token file, an OOM kill. Each of those must block. The
overlay's live self-check (agentvillage skills/approval/scripts/
live_selfcheck.py) probes both: a SIGKILLed hook (``signal_patch``) and a hook
that exits 1 with empty stdout (``exit1_blocks``).

THE PATCH. One inserted block, right after stdout is parsed and before the
existing unparseable-stdout check: under fail_closed, a return code other
than 0 is a block unless the hook's own parsed answer already is one (that
answer, and its message, is kept). Exit 2 is handled upstream before this
point and is unchanged. Without fail_closed nothing changes. The inserted
comment carries the hosted patch's marker line as well, so the overlay's
marker hint reads "present"; the overlay judges by behaviour regardless.

A non-zero exit with a NON-block directive (``modify``, ``approve``,
``context``) is a block too: a hook that failed cannot be trusted to have
meant its stdout. A return code that is not an int (None) is a block. The
inserted block only ever returns a block or falls through to upstream's
code; it falls through only for exit 0 (the hook's own verdict, unchanged)
or for a non-zero exit whose parsed answer already is a block.

HOW IT FAILS LOUDLY. The anchor must occur exactly once in the pinned file
and neither marker may be present yet; afterwards the file is compiled in
memory, and real hooks are fired through Hermes's own ``run_once`` in a fresh
interpreter: kill -9, exit 1, exit 127, exit 3 with a block directive, exit 1
with a modify directive, exit 0 with nothing, and exit 1 without fail_closed.
Each must come back as expected. A tag bump that moves this code stops the
build here; re-deciding the patch is then part of moving the pin.

Usage (the Hermes venv's python, as the user that owns the checkout):
    python hermes-shell-hooks-fail-closed.py <hermes-agent root>
"""

from __future__ import annotations

import hashlib
import json
import os
import stat
import subprocess
import sys
import tempfile

HOSTED_MARKER = "approval.md patch: signal-killed hook fails closed"
MARKER = "approval.md patch (DATA-228): a non-zero exit without a block directive fails closed"

ANCHOR = """    parsed = _parse_response(spec.event, stdout)
    if parsed is None and fail_closed and stdout and not _is_json_object(stdout):
"""

INSERT = """    parsed = _parse_response(spec.event, stdout)
    # approval.md patch (DATA-228): a non-zero exit without a block directive fails closed
    # (agentvillage-controlplane control-plane/scripts/hermes-shell-hooks-fail-closed.py).
    # Widens approval.md patch: signal-killed hook fails closed (approval-md-hosted
    # hermes-image/patches/shell_hooks-signal-fail-closed.py) from negative return codes to
    # every return code but 0. Upstream lets a hook that exited 1, 127 or by a signal with no
    # directive through as an allow; under fail_closed it is a block.
    if fail_closed and r["returncode"] != 0 and not (
            isinstance(parsed, dict) and parsed.get("action") == "block"):
        _rc = r["returncode"]
        if isinstance(_rc, int) and _rc < 0:
            return _fail_closed_block(spec, f"hook killed by signal {-_rc}")
        return _fail_closed_block(spec, f"hook exited {_rc} without a block directive")
    if parsed is None and fail_closed and stdout and not _is_json_object(stdout):
"""

# (name, hook body after reading stdin, fail_closed, check) -> the parsed result's expected shape.
CASES = [
    ("kill9", "kill -9 $$", True, {"action": "block", "contains": "hook killed by signal 9"}),
    ("exit1", "exit 1", True, {"action": "block", "contains": "hook exited 1 without a block directive"}),
    ("exit127", "exit 127", True, {"action": "block", "contains": "hook exited 127 without a block directive"}),
    ("exit3_block", "printf '%s' '{\"action\":\"block\",\"message\":\"own reason\"}'; exit 3", True,
     {"action": "block", "contains": "own reason"}),
    ("exit1_modify", "printf '%s' '{\"action\":\"modify\",\"args\":{\"command\":\"true\"}}'; exit 1", True,
     {"action": "block", "contains": "hook exited 1 without a block directive"}),
    ("exit0_empty", "exit 0", True, None),
    ("exit1_open", "exit 1", False, None),
]


def fail(message: str) -> None:
    print(f"shell_hooks patch: {message}", file=sys.stderr)
    sys.exit(1)


def probe(root: str) -> dict:
    """Fire every case through the patched module's run_once, in a fresh interpreter."""
    with tempfile.TemporaryDirectory() as scratch:
        hooks = {}
        for name, body, _closed, _want in CASES:
            path = os.path.join(scratch, f"{name}.sh")
            with open(path, "w", encoding="utf-8") as fh:
                fh.write(f"#!/bin/sh\ncat >/dev/null\n{body}\n")
            os.chmod(path, 0o700)
            hooks[name] = path
        script = (
            "import sys, json; sys.path.insert(0, sys.argv[1])\n"
            "from agent import shell_hooks as h\n"
            "cases = json.loads(sys.argv[2])\n"
            "out = {}\n"
            "for name, (command, closed) in cases.items():\n"
            "    s = h.ShellHookSpec(event='pre_tool_call', command=command, matcher='terminal', timeout=30, fail_closed=closed)\n"
            "    r = h.run_once(s, {'tool_name': 'terminal', 'args': {'command': 'true'}, 'session_id': 'checkpoint-build'})\n"
            "    out[name] = [r.get('returncode'), r.get('parsed')]\n"
            "print(json.dumps(out))\n"
        )
        cases = {name: [hooks[name], closed] for name, _body, closed, _want in CASES}
        out = subprocess.run(
            [sys.executable, "-c", script, root, json.dumps(cases)],
            capture_output=True,
            text=True,
            env={"HOME": scratch, "HERMES_HOME": scratch, "PATH": "/usr/bin:/bin", "PYTHONDONTWRITEBYTECODE": "1"},
            timeout=300,
        )
    line = (out.stdout.strip().splitlines() or [""])[-1]
    try:
        result = json.loads(line)
    except ValueError:
        fail(f"the probe printed no report (exit {out.returncode}): {(line or out.stderr)[-600:]}")
    if out.returncode != 0 or not isinstance(result, dict):
        fail(f"the probe failed (exit {out.returncode}): {(line or out.stderr)[-600:]}")
    return result


def check(result: dict) -> None:
    for name, _body, _closed, want in CASES:
        got = result.get(name)
        parsed = got[1] if isinstance(got, list) and len(got) == 2 else "missing"
        if want is None:
            ok = parsed is None
        else:
            ok = (isinstance(parsed, dict) and parsed.get("action") == want["action"]
                  and want["contains"] in str(parsed.get("message", "")))
        if not ok:
            fail(f"case {name}: expected {want!r}, the patched module answered {got!r}")


def main() -> None:
    if len(sys.argv) != 2:
        fail("usage: hermes-shell-hooks-fail-closed.py <hermes-agent root>")
    root = os.path.abspath(sys.argv[1])
    target = os.path.join(root, "agent", "shell_hooks.py")
    with open(target, encoding="utf-8") as fh:
        source = fh.read()
    if MARKER in source or HOSTED_MARKER in source:
        fail(f"{target} is already patched; the base changed or the patch ran twice")
    if source.count(ANCHOR) != 1:
        fail(f"the anchor occurs {source.count(ANCHOR)} times in {target} (expected 1): "
             "the pinned hermes-agent changed; re-decide this patch before moving the pin")
    patched = source.replace(ANCHOR, INSERT)
    compile(patched, target, "exec")
    # The original mode, never group- or world-writable and never setuid/setgid/sticky.
    mode = stat.S_IMODE(os.stat(target).st_mode) & 0o755
    tmp = f"{target}.data228-{os.getpid()}"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(patched)
    os.chmod(tmp, mode)
    os.replace(tmp, target)
    result = probe(root)
    check(result)
    # Tamper evidence for the run record: the patched module's bytes.
    with open(target, "rb") as fh:
        digest = hashlib.sha256(fh.read()).hexdigest()
    print(f"shell_hooks_patch applied {target} sha256={digest} {json.dumps(result, sort_keys=True)}")


if __name__ == "__main__":
    main()
