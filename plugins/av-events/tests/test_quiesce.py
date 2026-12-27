"""v3 sleep mode: `quiesce.py`, run by the control plane right before a box is suspended or stopped.

It must back up the turn that just ended and send the buffered events, and it must exit within its
budget, twice in a row and with ingest down or hanging (docs/sleep-mode.md): 0 only when the flush
finished, 3 when the budget ran out with work left, 1 when the backup or the send failed.
"""

from __future__ import annotations

import importlib.util
import json
import os
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

TENANT = "11111111-2222-4333-8444-555555555555"
SESSION = "sess-quiesce"


def load_quiesce(av):
    spec = importlib.util.spec_from_file_location("av_events_quiesce_under_test", av.PLUGIN_DIR / "quiesce.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def make_collector(plugin, monkeypatch, url):
    monkeypatch.setenv("AV_EVENTS_TOKEN", "test-token")
    monkeypatch.setenv("AV_EVENTS_URL", url)
    monkeypatch.setenv("TENANT_ID", TENANT)
    collector = sys.modules[f"{plugin.__name__}._collector"].Collector()
    collector._ensure_buffer()
    return collector


def rotated_batch(collector, count=3):
    """`count` events in a rotated batch on disk, as a gateway leaves them between two flushes."""
    for index in range(count):
        collector.emit("session.started", {"n": index}, session_id=SESSION)
    collector.buffer.rotate_if_due(force=True)
    return [e["event_id"] for e in json.loads("[" + ",".join(
        line for name in sorted(os.listdir(collector.config.buffer_dir)) if name.endswith(".jsonl")
        for line in (Path(collector.config.buffer_dir) / name).read_text().splitlines() if line.strip()
    ) + "]")]


def run_script(av, home, budget, env_extra):
    env = {k: v for k, v in os.environ.items() if not k.startswith("AV_")}
    env.update({"HERMES_HOME": str(home), "AV_EVENTS_TOKEN": "test-token", "TENANT_ID": TENANT, **env_extra})
    started = time.monotonic()
    proc = subprocess.run(
        [sys.executable, str(av.PLUGIN_DIR / "quiesce.py"), "--budget", str(budget)],
        env=env, capture_output=True, text=True, timeout=budget + 30,
    )
    return proc, time.monotonic() - started


def test_quiesce_sends_waiting_batches_and_a_second_run_finds_nothing(av, plugin, home, monkeypatch):
    with av.StubIngest() as ingest:
        writer = make_collector(plugin, monkeypatch, ingest.url)
        ids = rotated_batch(writer)
        q = load_quiesce(av)
        out = {"backup": "unconfigured", "events": "starting", "sent": 0, "left": 0}
        result = q.quiesce(plugin.Collector(), time.monotonic() + 10, out, sleep=lambda s: None)
        assert result["events"] == "drained" and result["left"] == 0 and result["sent"] == 1
        assert [e["event_id"] for e in ingest.received] == ids
        again = q.quiesce(plugin.Collector(), time.monotonic() + 10, {"backup": "unconfigured", "events": "", "sent": 0, "left": 0})
        assert again["events"] == "drained" and again["sent"] == 0
        assert len(ingest.received) == len(ids)


def test_quiesce_takes_the_memory_backup_now_and_sends_its_event(av, plugin, home, monkeypatch):
    (home / "MEMORY.md").write_text("- remembers the resident's last ask\n")
    monkeypatch.setenv("AV_BACKUP_URL", "https://backup.invalid")
    monkeypatch.setenv("AV_BACKUP_TOKEN", "backup-token")
    monkeypatch.setenv("AV_TENANT_ID", TENANT)
    puts = []

    def uploader(url, token, tenant, date, name, body, content_type, timeout):
        puts.append(name)
        return sys.modules[f"{plugin.__name__}._core"].SendResult(True, 201)

    with av.StubIngest() as ingest:
        collector = make_collector(plugin, monkeypatch, ingest.url)
        collector.backup_uploader = uploader
        q = load_quiesce(av)
        out = q.quiesce(collector, time.monotonic() + 10, {"backup": "unconfigured", "events": "", "sent": 0, "left": 0}, sleep=lambda s: None)
        assert out["backup"] == "uploaded" and out["events"] == "drained"
        assert any(name.startswith("memory.") for name in puts)
        assert "memory.snapshot" in av.types_of(ingest.received)
        # Twice: content-addressed, so nothing is uploaded again.
        out = q.quiesce(collector, time.monotonic() + 10, {"backup": "unconfigured", "events": "", "sent": 0, "left": 0}, sleep=lambda s: None)
        assert out["backup"] == "unchanged"


def test_no_token_is_inactive_and_touches_nothing(av, plugin, home):
    q = load_quiesce(av)
    out = q.quiesce(plugin.Collector(), time.monotonic() + 5, {"backup": "unconfigured", "events": "", "sent": 0, "left": 0})
    assert out == {"backup": "unconfigured", "events": "inactive", "sent": 0, "left": 0}


def test_the_script_exits_3_within_its_budget_when_ingest_hangs(av, plugin, home, monkeypatch):
    """A server that accepts and never answers: the send would wait out its own timeout. The budget wins."""
    server = socket.socket()
    server.bind(("127.0.0.1", 0))
    server.listen(8)
    held = []
    stop = threading.Event()

    def accept():
        server.settimeout(0.2)
        while not stop.is_set():
            try:
                held.append(server.accept()[0])
            except OSError:
                continue

    thread = threading.Thread(target=accept, daemon=True)
    thread.start()
    url = f"http://127.0.0.1:{server.getsockname()[1]}"
    try:
        rotated_batch(make_collector(plugin, monkeypatch, url))
        proc, took = run_script(av, home, 2, {"AV_EVENTS_URL": url})
        assert proc.returncode == 3
        out = json.loads(proc.stdout.strip().splitlines()[-1])
        assert out["timedOut"] is True and out["left"] >= 0
        assert took < 2 + 5
        # The batch is still on disk for the next process.
        assert any(not n.startswith("current-") and n.endswith(".jsonl") for n in os.listdir(home / "av-events" / "buffer"))
    finally:
        stop.set()
        thread.join(2)
        for conn in held:
            conn.close()
        server.close()


def test_the_script_drains_then_exits_0_and_is_safe_twice(av, plugin, home, monkeypatch):
    with av.StubIngest() as ingest:
        ids = rotated_batch(make_collector(plugin, monkeypatch, ingest.url))
        for expected_sent in (1, 0):
            proc, _ = run_script(av, home, 10, {"AV_EVENTS_URL": ingest.url})
            assert proc.returncode == 0
            out = json.loads(proc.stdout.strip().splitlines()[-1])
            assert out == {"backup": "unconfigured", "events": "drained", "left": 0, "sent": expected_sent, "timedOut": False}
        assert [e["event_id"] for e in ingest.received] == ids


def test_ingest_refusing_leaves_the_batch_and_exits_1_an_error_wins_over_the_timeout(av, plugin, home, monkeypatch):
    """ov#652 S1 (the lead's ruling): a failed send with events left and the budget also spent is exit 1, never 3."""
    with av.StubIngest(statuses=[503] * 50) as ingest:
        rotated_batch(make_collector(plugin, monkeypatch, ingest.url))
        proc, took = run_script(av, home, 2, {"AV_EVENTS_URL": ingest.url})
        assert proc.returncode == 1 and took < 2 + 5
        out = json.loads(proc.stdout.strip().splitlines()[-1])
        assert out["sendFailed"] is True and out["events"] in ("failed", "sending") and out["left"] >= 1
        assert ingest.received == []


@pytest.mark.parametrize("argv,expected", [([], 20.0), (["--budget", "5"], 5.0), (["--budget", "0"], 20.0), (["--budget", "999"], 20.0), (["--budget", "x"], 20.0), (["--other"], 20.0)])
def test_budget_argument(av, argv, expected):
    assert load_quiesce(av).budget_from(argv) == expected


def test_no_token_the_script_exits_0(av, home):
    proc, _ = run_script(av, home, 5, {"AV_EVENTS_TOKEN": ""})
    assert proc.returncode == 0
    assert json.loads(proc.stdout.strip().splitlines()[-1])["events"] == "inactive"


def test_an_error_loading_the_plugin_exits_1(av, home, tmp_path):
    """quiesce.py beside a plugin package that cannot be imported: the send never ran, so not success."""
    broken = tmp_path / "av-events"
    broken.mkdir()
    (broken / "quiesce.py").write_text((av.PLUGIN_DIR / "quiesce.py").read_text())
    (broken / "__init__.py").write_text("raise RuntimeError('broken plugin')\n")
    env = {k: v for k, v in os.environ.items() if not k.startswith("AV_")}
    env.update({"HERMES_HOME": str(home)})
    proc = subprocess.run([sys.executable, str(broken / "quiesce.py"), "--budget", "5"], env=env, capture_output=True, text=True, timeout=35)
    assert proc.returncode == 1
    assert json.loads(proc.stdout.strip().splitlines()[-1])["events"] == "error"


def test_a_failed_backup_with_events_left_and_the_time_spent_is_an_error(av, plugin, home, monkeypatch):
    """ov#652 S1, the reviewer's case: the backup upload fails and ingest refuses; the budget runs out. Exit 1."""
    (home / "MEMORY.md").write_text("- remembers the resident's last ask\n")
    monkeypatch.setenv("AV_BACKUP_URL", "https://backup.invalid")
    monkeypatch.setenv("AV_BACKUP_TOKEN", "backup-token")
    monkeypatch.setenv("AV_TENANT_ID", TENANT)
    with av.StubIngest(statuses=[503] * 50) as ingest:
        collector = make_collector(plugin, monkeypatch, ingest.url)
        collector.backup_uploader = lambda *a, **k: sys.modules[f"{plugin.__name__}._core"].SendResult(False, 503)
        rotated_batch(collector)
        q = load_quiesce(av)
        out = q.quiesce(collector, time.monotonic() + 1.5, {"backup": "unconfigured", "events": "", "sent": 0, "left": 0}, sleep=lambda s: time.sleep(0.05))
        out["timedOut"] = True
        assert out["backup"] == "failed" and out["left"] >= 1
        assert q.outcome(out) == 1


@pytest.mark.parametrize("out,expected", [
    ({"backup": "unconfigured", "events": "drained", "timedOut": False}, 0),
    ({"backup": "unchanged", "events": "inactive", "timedOut": False}, 0),
    ({"backup": "uploaded", "events": "no-buffer", "timedOut": False}, 0),
    ({"backup": "too_large", "events": "drained", "timedOut": False}, 0),
    ({"backup": "unconfigured", "events": "drained", "timedOut": True}, 3),
    ({"backup": "unconfigured", "events": "left", "timedOut": False}, 3),
    ({"backup": "unconfigured", "events": "sending", "timedOut": False}, 3),
    ({"backup": "unconfigured", "events": "starting", "timedOut": False}, 3),
    ({"backup": "running", "events": "starting", "timedOut": False}, 3),
    ({"backup": "unconfigured", "events": "error", "timedOut": False}, 1),
    ({"backup": "failed", "events": "drained", "timedOut": False}, 1),
    ({"backup": "error", "events": "drained", "timedOut": False}, 1),
    # ov#652 S1: an error wins over a timeout.
    ({"backup": "failed", "events": "left", "timedOut": True}, 1),
    ({"backup": "failed", "events": "sending", "timedOut": True}, 1),
    ({"backup": "running", "events": "error", "timedOut": True}, 1),
    ({"backup": "unconfigured", "events": "failed", "timedOut": False}, 1),
    ({"backup": "unconfigured", "events": "sending", "sendFailed": True, "timedOut": True}, 1),
    ({"backup": "unconfigured", "events": "left", "timedOut": True}, 3),
    # A send that failed and was then retried through: drained is done.
    ({"backup": "unconfigured", "events": "drained", "sendFailed": True, "timedOut": False}, 0),
])
def test_outcome(av, out, expected):
    assert load_quiesce(av).outcome(out) == expected


def test_the_exit_is_the_one_of_the_line_it_printed(av, monkeypatch):
    """The work goes on while the line is written: the exit still goes by what the line says."""
    q = load_quiesce(av)
    written, done = threading.Event(), threading.Event()

    class SlowBackup:
        plugin_disabled = False

        class config:
            active, backup_configured = False, True

        def snapshot_once(self, timeout):
            assert written.wait(10)
            return "failed"

    def work(collector, deadline, out):
        try:
            return real(collector, deadline, out)
        finally:
            done.set()

    class Out:
        lines: list = []

        def write(self, text):
            self.lines.append(text)

        def flush(self):
            written.set()
            assert done.wait(10)

    real, codes = q.quiesce, []
    monkeypatch.setattr(q, "quiesce", work)
    monkeypatch.setattr(q, "load_plugin", lambda: type("Plugin", (), {"Collector": SlowBackup}))
    monkeypatch.setattr(q.sys, "stdout", Out())
    monkeypatch.setattr(q.os, "_exit", codes.append)
    q.main(["--budget", "0.05"])
    said = json.loads("".join(Out.lines))
    assert (said["backup"], said["timedOut"]) == ("running", True)
    assert codes == [q.outcome(said)] == [q.EXIT_TIMEOUT]
