"""Quiesce: the last memory backup and the pending events, before a v3 box sleeps.

    python3 plugins/av-events/quiesce.py [--budget SECONDS]

The control plane runs it (through `bun install/sleep.ts quiesce`, which finds
Hermes's Python and kills this process QUIESCE_KILL_GRACE_MS after the budget)
right before it suspends or stops a box (docs/sleep-mode.md). Hermes is not a
dependency: the plugin package is loaded the way Hermes loads it, and a
`Collector` is built from the same environment and `$HERMES_HOME/.env`.

What it does, in this process, alongside a running gateway or without one:

1. one memory snapshot pass now (`Collector.snapshot_once`): the turn that
   just ended is backed up without waiting out the plugin's 90 s grace. The
   archive is content-addressed, so an unchanged workspace uploads nothing;
2. events: until every rotated batch is sent and no process's current file
   holds events, or the budget runs out, it force-rotates its own buffer (the
   snapshot's `memory.snapshot` event) and runs the flusher's pass
   (`Collector.tick`: dead processes' files adopted, batches sent under the
   usual retry, 72-hour and `rejected/` rules). A live gateway's current file
   is the gateway's to rotate, which its flusher does within
   `FLUSH_INTERVAL_S`; the next pass here then sends it, unless the gateway
   already has. Ingest keeps one row per `event_id`, so a batch both send is
   stored once.

It prints one JSON line, `{"backup": <status>, "events": <status>, "sent": n,
"left": n, "timedOut": bool}`, and exits within the budget (the work runs on a
daemon thread, and the process leaves through `os._exit` when the budget is
spent) with its outcome (`outcome`): 0 when the flush finished (everything sent,
or nothing to send), 1 when the backup failed or a send failed with events left
(`events: "failed"`, `sendFailed`), EXIT_TIMEOUT (3) only when the budget ran
out with work left and no error seen. An error wins over a timeout. Safe to call twice (the second finds
nothing to do) and safe to skip: whatever is not sent stays on disk for the
next process, as today. Whether a job runs is `install/sleep.ts quiesce`'s check.
"""

from __future__ import annotations

import importlib.util
import json
import os
import sys
import threading
import time
import types
from typing import Any, Callable

#: The default budget, seconds; `--budget` caps at MAX_BUDGET_S.
DEFAULT_BUDGET_S = 20.0
MAX_BUDGET_S = 120.0
#: Between two event passes while a batch is still waiting.
PASS_INTERVAL_S = 0.5
#: The exits: the flush finished; it failed; its budget ran out with work left (install/sleep.ts QUIESCE_STEP_TIMEOUT_EXIT).
EXIT_DONE = 0
EXIT_ERROR = 1
EXIT_TIMEOUT = 3

PLUGIN_DIR = os.path.dirname(os.path.abspath(__file__))
MODULE_NAME = "hermes_plugins.av_events"


def load_plugin() -> Any:
    """Import the package as Hermes's PluginManager does (tests/conftest.py `load_plugin`)."""
    if MODULE_NAME in sys.modules:
        return sys.modules[MODULE_NAME]
    parent = MODULE_NAME.rsplit(".", 1)[0]
    if parent not in sys.modules:
        namespace = types.ModuleType(parent)
        namespace.__path__ = []  # type: ignore[attr-defined]
        namespace.__package__ = parent
        sys.modules[parent] = namespace
    spec = importlib.util.spec_from_file_location(
        MODULE_NAME, os.path.join(PLUGIN_DIR, "__init__.py"), submodule_search_locations=[PLUGIN_DIR]
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    module.__package__ = MODULE_NAME
    module.__path__ = [PLUGIN_DIR]  # type: ignore[attr-defined]
    sys.modules[MODULE_NAME] = module
    spec.loader.exec_module(module)
    return module


def waiting(root: str) -> int:
    """Batches not yet sent: rotated files, and current files that hold anything."""
    try:
        names = os.listdir(root)
    except OSError:
        return 0
    count = 0
    for name in names:
        if not name.endswith(".jsonl"):
            continue
        if name.startswith("current-"):
            try:
                if os.path.getsize(os.path.join(root, name)) == 0:
                    continue
            except OSError:
                continue
        count += 1
    return count


def quiesce(collector: Any, deadline: float, out: dict, sleep: Callable[[float], None] = time.sleep) -> dict:
    """The work, recorded into `out` as it goes (the caller prints `out` even when the budget cuts it short)."""
    if collector.plugin_disabled or not collector.config.active:
        out["events"] = "inactive"
    if collector.config.backup_configured and not collector.plugin_disabled:
        out["backup"] = "running"
        timeout = max(1.0, min(30.0, deadline - time.monotonic()))
        out["backup"] = collector.snapshot_once(timeout=timeout)
    if out["events"] == "inactive":
        return out
    buffer = collector._ensure_buffer()
    if buffer is None:
        out["events"] = "no-buffer"
        return out
    out["events"] = "sending"
    before = waiting(buffer.root)
    while True:
        buffer.rotate_if_due(force=True)
        collector.tick()
        left = waiting(buffer.root)
        out["left"] = left
        out["sent"] = max(0, before - left)
        # A send that failed (ingest refused or errored: the batch waits in the retry backoff, or this token is
        # blocked) is recorded at once, so a budget that runs out after it still reads as a failure (outcome).
        if left and send_failed(collector):
            out["sendFailed"] = True
        else:
            out.pop("sendFailed", None)
        if left == 0:
            out["events"] = "drained"
            return out
        if time.monotonic() + PASS_INTERVAL_S >= deadline:
            out["events"] = "failed" if out.get("sendFailed") else "left"
            return out
        sleep(PASS_INTERVAL_S)


def send_failed(collector: Any) -> bool:
    """Whether the last pass left a batch waiting on a failed send: in the retry backoff, or this token blocked."""
    return bool(getattr(collector, "_backoff", None)) or bool(getattr(collector, "_auth_blocked_until", 0.0))


def outcome(out: dict) -> int:
    """The exit for a recorded `out`. An error wins over a timeout (the lead's ruling on ov#652 S1): a failed backup,
    or events left behind a failed send, is EXIT_ERROR even when the budget also ran out. EXIT_TIMEOUT is only for
    work the budget cut short with no error seen."""
    if (out.get("events") in ("error", "failed") or out.get("backup") in ("error", "failed")
            or (out.get("sendFailed") and out.get("events") != "drained")):
        return EXIT_ERROR
    if out.get("timedOut") or out.get("events") in ("starting", "sending", "left") or out.get("backup") == "running":
        return EXIT_TIMEOUT
    return EXIT_DONE


def budget_from(argv: list[str]) -> float:
    """`--budget <seconds>`, within (0, MAX_BUDGET_S]; anything else is the default."""
    if len(argv) == 2 and argv[0] == "--budget":
        try:
            value = float(argv[1])
        except ValueError:
            return DEFAULT_BUDGET_S
        if 0 < value <= MAX_BUDGET_S:
            return value
    return DEFAULT_BUDGET_S


def main(argv: list[str]) -> None:
    budget = budget_from(argv)
    deadline = time.monotonic() + budget
    out: dict = {"backup": "unconfigured", "events": "starting", "sent": 0, "left": 0, "timedOut": False}

    def work() -> None:
        try:
            plugin = load_plugin()
            quiesce(plugin.Collector(), deadline, out)
        except Exception:  # noqa: BLE001 - a quiesce never fails the sleep
            out["events"] = "error"

    thread = threading.Thread(target=work, name="av-events-quiesce", daemon=True)
    thread.start()
    thread.join(max(0.0, deadline - time.monotonic()))
    if thread.is_alive():
        out["timedOut"] = True
    # The work may still be writing `out`: the line and the exit go by one copy.
    said = dict(out)
    sys.stdout.write(json.dumps(said, sort_keys=True) + "\n")
    sys.stdout.flush()
    # No atexit drain and no waiting on the daemon thread: the budget is the bound.
    os._exit(outcome(said))


if __name__ == "__main__":
    main(sys.argv[1:])
