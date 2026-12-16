"""O.235: `memory.backup_status`, what each box's memory backup did, once a UTC day.

An unchanged workspace uploads nothing and emits no `memory.snapshot`, so from
outside a box that is fine and a box whose backup cannot run look the same.
After a pass the plugin says which: one status a day (a second only when a
good word turns into a fault), counts and words only, never raising and never
changing the pass.
"""

from __future__ import annotations

import json
import os
import re
import sys
from datetime import datetime, timezone

import pytest

TENANT = "t_Dogfood-1"
TOKEN = "backup-token-for-tests-0123456789"
NOW = 1_790_000_000.0  # 2026-09-21T14:13:20Z
DAY = 86_400.0

ALLOWED = {
    "MEMORY.md": b"# Long-term\n- likes jazz\n",
    "USER.md": b"# Landing profile\nName: A.\n",
    "memories/MEMORY.md": b"tool memory entry\n",
    "memory/2026-09-20.md": b"- met B at the cafe\n",
}
FILES_BYTES = sum(len(v) for v in ALLOWED.values())

#: The payload the plugin sends, as ingest would register it: closed, every
#: string an enum or a date, every number bounded (the shape `memory.snapshot@1`
#: has, `memoryCount` and `memoryBytes`).
BACKUP_STATUS_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["status", "last_upload_date", "file_count", "bytes"],
    "properties": {
        "status": {
            "type": "string",
            "enum": ["uploaded", "unchanged", "empty", "unconfigured", "blocked", "blocked_by_restore", "too_large", "failed"],
        },
        "last_upload_date": {"type": ["string", "null"], "pattern": "^[0-9]{4}-[0-9]{2}-[0-9]{2}$"},
        "file_count": {"type": ["integer", "null"], "minimum": 0, "maximum": 2147483647},
        "bytes": {"type": ["integer", "null"], "minimum": 0, "maximum": 9007199254740991},
    },
}


def validate(schema: dict, value) -> list[str]:
    problems: list[str] = []
    types = schema.get("type")
    if types is not None:
        types = types if isinstance(types, list) else [types]
        ok = any(
            (t == "null" and value is None)
            or (t == "object" and isinstance(value, dict))
            or (t == "string" and isinstance(value, str))
            or (t == "integer" and isinstance(value, int) and not isinstance(value, bool))
            for t in types
        )
        if not ok:
            return [f"type {types} vs {type(value).__name__}"]
    if isinstance(value, dict):
        problems += [f"missing {k}" for k in schema.get("required", []) if k not in value]
        props = schema.get("properties", {})
        if schema.get("additionalProperties") is False:
            problems += [f"extra {k}" for k in value if k not in props]
        for key, sub in props.items():
            if key in value:
                problems += [f"{key}: {p}" for p in validate(sub, value[key])]
    if isinstance(value, str):
        if "pattern" in schema and not re.search(schema["pattern"], value):
            problems.append("pattern")
        if "enum" in schema and value not in schema["enum"]:
            problems.append("enum")
    if isinstance(value, int) and not isinstance(value, bool):
        if "minimum" in schema and value < schema["minimum"]:
            problems.append("minimum")
        if "maximum" in schema and value > schema["maximum"]:
            problems.append("maximum")
    return problems


def write_tree(home, files: dict) -> None:
    for rel, data in files.items():
        path = home / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)


class Uploads:
    def __init__(self, results=None, raises: BaseException | None = None) -> None:
        self.calls: list[dict] = []
        self.results = list(results or [])
        self.raises = raises

    def __call__(self, url, token, tenant, date, name, body, content_type, timeout):
        core = sys.modules["hermes_plugins.av_events._core"]
        self.calls.append({"name": name, "date": date})
        if self.raises is not None:
            raise self.raises
        status = self.results.pop(0) if self.results else 201
        return core.SendResult(200 <= status < 300, status)


@pytest.fixture()
def backup_env(home, monkeypatch):
    monkeypatch.setenv("AV_BACKUP_URL", "https://backup.invalid")
    monkeypatch.setenv("AV_BACKUP_TOKEN", TOKEN)
    monkeypatch.setenv("AV_TENANT_ID", TENANT)
    monkeypatch.setenv("AV_EVENTS_TOKEN", "events-token-for-tests")
    monkeypatch.setenv("AV_BACKUP_GRACE_S", "0")
    return home


@pytest.fixture()
def collector(plugin, backup_env):
    col = plugin.Collector()
    plugin._COLLECTOR = col
    col.backup_uploader = Uploads()
    yield col
    col._stop.set()
    col._wake.set()


def backup_mod():
    return sys.modules["hermes_plugins.av_events._backup"]


def statuses(av, col) -> list[dict]:
    return [e for e in av.read_buffer(col) if e["event_type"] == "memory.backup_status"]


def words(av, col) -> list[str]:
    return [e["payload"]["status"] for e in statuses(av, col)]


def state_bytes(home) -> bytes | None:
    path = home / "av-events" / "backup.json"
    return path.read_bytes() if path.exists() else None


def restore_marker(home, at: float) -> None:
    stamp = datetime.fromtimestamp(at, tz=timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    write_tree(home, {"av-events/restore.json": json.dumps({"status": "error", "workspace_empty": True, "at": stamp}).encode()})


# --------------------------------------------------------------------------
# Each status word
# --------------------------------------------------------------------------


def _setup_uploaded(col, home, monkeypatch):
    write_tree(home, ALLOWED)


def _setup_unchanged(col, home, monkeypatch):
    write_tree(home, ALLOWED)
    assert col.snapshot_once(now=NOW - DAY) == "uploaded"  # yesterday


def _setup_empty(col, home, monkeypatch):
    pass


def _setup_unconfigured(col, home, monkeypatch):
    monkeypatch.delenv("AV_BACKUP_URL")
    col.reload_config()
    write_tree(home, ALLOWED)


def _setup_blocked(col, home, monkeypatch):
    write_tree(home, ALLOWED)
    col.backup_blocked_until = float("inf")


def _setup_blocked_by_restore(col, home, monkeypatch):
    write_tree(home, ALLOWED)
    restore_marker(home, NOW - 60)


def _setup_too_large(col, home, monkeypatch):
    monkeypatch.setenv("AV_BACKUP_MAX_BYTES", "64")
    col.reload_config()
    write_tree(home, ALLOWED)


def _setup_failed(col, home, monkeypatch):
    write_tree(home, ALLOWED)
    col.backup_uploader = Uploads(results=[503])


SETUPS = {
    "uploaded": _setup_uploaded,
    "unchanged": _setup_unchanged,
    "empty": _setup_empty,
    "unconfigured": _setup_unconfigured,
    "blocked": _setup_blocked,
    "blocked_by_restore": _setup_blocked_by_restore,
    "too_large": _setup_too_large,
    "failed": _setup_failed,
}


def test_the_words_are_the_ones_the_module_names(plugin):
    assert tuple(SETUPS) == backup_mod().STATUS_WORDS
    assert BACKUP_STATUS_SCHEMA["properties"]["status"]["enum"] == list(backup_mod().STATUS_WORDS)


@pytest.mark.parametrize("word", list(SETUPS))
def test_each_pass_result_is_said_once(collector, backup_env, monkeypatch, av, word):
    SETUPS[word](collector, backup_env, monkeypatch)
    assert collector.snapshot_once(now=NOW) == word
    # `unchanged` set itself up with yesterday's pass, which said `uploaded`.
    assert words(av, collector) == (["uploaded", word] if word == "unchanged" else [word])
    event = statuses(av, collector)[-1]
    assert validate(BACKUP_STATUS_SCHEMA, event["payload"]) == []
    assert event["schema_version"] == 1
    assert event["evidence_class"] == "agent_report"


def test_the_counts_are_the_last_upload_and_its_date(collector, backup_env, av):
    write_tree(backup_env, ALLOWED)
    assert collector.snapshot_once(now=NOW) == "uploaded"
    (first,) = statuses(av, collector)
    assert first["payload"] == {
        "status": "uploaded",
        "last_upload_date": "2026-09-21",
        "file_count": len(ALLOWED),
        "bytes": FILES_BYTES,
    }
    assert collector.snapshot_once(now=NOW + 2 * DAY) == "unchanged"
    second = statuses(av, collector)[-1]
    assert second["payload"] == {**first["payload"], "status": "unchanged"}


def test_a_box_with_no_upload_on_record_says_null(collector, backup_env, av):
    assert collector.snapshot_once(now=NOW) == "empty"
    (event,) = statuses(av, collector)
    assert event["payload"] == {"status": "empty", "last_upload_date": None, "file_count": None, "bytes": None}


def test_an_owed_snapshot_event_is_unchanged_and_an_exception_is_failed(collector, backup_env, monkeypatch, av):
    b = backup_mod()
    assert b.status_word("emitted") == "unchanged"
    assert b.status_word("error") == "failed"
    assert b.status_word("disabled") is None
    write_tree(backup_env, ALLOWED)
    collector.backup_uploader = Uploads(raises=RuntimeError("boom"))
    assert collector.snapshot_once(now=NOW) == "error"
    assert words(av, collector) == ["failed"]


# --------------------------------------------------------------------------
# One a day
# --------------------------------------------------------------------------


def test_one_status_a_day_then_the_next_day_again(collector, backup_env, av):
    write_tree(backup_env, ALLOWED)
    assert collector.snapshot_once(now=NOW) == "uploaded"
    for k in range(1, 6):
        assert collector.snapshot_once(now=NOW + 600 * k) == "unchanged"
    assert words(av, collector) == ["uploaded"]
    # 2026-09-22, then 2026-09-23: one each.
    assert collector.snapshot_once(now=NOW + DAY) == "unchanged"
    assert collector.snapshot_once(now=NOW + DAY + 600) == "unchanged"
    assert collector.snapshot_once(now=NOW + 2 * DAY) == "unchanged"
    assert words(av, collector) == ["uploaded", "unchanged", "unchanged"]
    state = json.loads((backup_env / "av-events" / "backup_status.json").read_text())
    assert state == {"date": "2026-09-23", "sent": ["unchanged"]}


def test_the_day_is_the_utc_date_of_the_pass(collector, backup_env, av):
    write_tree(backup_env, ALLOWED)
    midnight = 1_790_035_200.0  # 2026-09-22T00:00:00Z
    assert collector.snapshot_once(now=midnight - 1) == "uploaded"
    assert collector.snapshot_once(now=midnight + 1) == "unchanged"
    assert words(av, collector) == ["uploaded", "unchanged"]
    state = json.loads((backup_env / "av-events" / "backup_status.json").read_text())
    assert state == {"date": "2026-09-22", "sent": ["unchanged"]}


def test_a_fault_after_a_good_word_is_said_the_same_day_and_capped_at_two(collector, backup_env, av):
    write_tree(backup_env, ALLOWED)
    assert collector.snapshot_once(now=NOW) == "uploaded"
    write_tree(backup_env, {"memory/2026-09-21.md": b"- new\n"})
    collector.backup_uploader = Uploads(results=[503, 503, 503])
    assert collector.snapshot_once(now=NOW + 600) == "failed"
    assert words(av, collector) == ["uploaded", "failed"]
    # Blocked while backing off, failed again, recovered: nothing more today.
    assert collector.snapshot_once(now=NOW + 700) == "blocked"
    collector.backup_blocked_until = 0.0
    assert collector.snapshot_once(now=NOW + 800) == "failed"
    collector.backup_blocked_until = 0.0
    collector.backup_uploader = Uploads()
    assert collector.snapshot_once(now=NOW + 900) == "uploaded"
    assert words(av, collector) == ["uploaded", "failed"]


def test_a_fault_first_is_not_followed_by_a_recovery_status(collector, backup_env, av):
    write_tree(backup_env, ALLOWED)
    collector.backup_uploader = Uploads(results=[503])
    assert collector.snapshot_once(now=NOW) == "failed"
    collector.backup_blocked_until = 0.0
    assert collector.snapshot_once(now=NOW + 600) == "uploaded"
    # The recovery is told by its memory.snapshot, not a second status.
    assert words(av, collector) == ["failed"]
    assert [e["event_type"] for e in av.read_buffer(collector)].count("memory.snapshot") == 1


def test_status_due_rules(plugin):
    due = backup_mod().status_due
    assert due([], "unchanged") and due([], "failed")
    assert due(["unchanged"], "failed") and due(["uploaded"], "blocked_by_restore")
    assert not due(["unchanged"], "uploaded")
    assert not due(["failed"], "uploaded") and not due(["failed"], "blocked")
    assert not due(["unchanged", "failed"], "too_large")


def test_a_new_process_reads_what_was_sent_today(plugin, backup_env, av):
    write_tree(backup_env, ALLOWED)
    first = plugin.Collector()
    first.backup_uploader = Uploads()
    assert first.snapshot_once(now=NOW) == "uploaded"
    first._stop.set()
    second = plugin.Collector()
    second.backup_uploader = Uploads()
    try:
        assert second.snapshot_once(now=NOW + 600) == "unchanged"
        assert words(av, second) == ["uploaded"]
    finally:
        second._stop.set()


def test_an_unwritable_status_file_still_holds_one_a_day(collector, backup_env, av, monkeypatch):
    write_tree(backup_env, ALLOWED)
    real = collector._write_json

    def write(path, data):
        if path.endswith("backup_status.json"):
            return None  # `_write_json` swallows OSError: nothing lands
        return real(path, data)

    monkeypatch.setattr(collector, "_write_json", write)
    assert collector.snapshot_once(now=NOW) == "uploaded"
    for k in range(1, 4):
        assert collector.snapshot_once(now=NOW + 600 * k) == "unchanged"
    assert words(av, collector) == ["uploaded"]


def test_a_garbled_status_file_is_ignored(collector, backup_env, av):
    write_tree(backup_env, {**ALLOWED, "av-events/backup_status.json": b'{"date":"2026-09-21","sent":"x"}'})
    assert collector.snapshot_once(now=NOW) == "uploaded"
    assert words(av, collector) == ["uploaded"]


# --------------------------------------------------------------------------
# Counts and words only
# --------------------------------------------------------------------------


@pytest.mark.parametrize("word", list(SETUPS))
def test_no_file_name_path_hash_or_tenant_in_any_field(collector, backup_env, monkeypatch, av, word):
    SETUPS[word](collector, backup_env, monkeypatch)
    collector.snapshot_once(now=NOW)
    events = statuses(av, collector)
    assert events
    snapshot_hashes = {e["payload"]["content_hash"] for e in av.read_buffer(collector) if e["event_type"] == "memory.snapshot"}
    forbidden = [*ALLOWED, "memory/", "memories", ".md", str(backup_env), TENANT, TOKEN, "backup/", *snapshot_hashes]
    for event in events:
        payload = event["payload"]
        assert set(payload) == {"status", "last_upload_date", "file_count", "bytes"}
        assert validate(BACKUP_STATUS_SCHEMA, payload) == []
        text = json.dumps(payload)
        for needle in forbidden:
            assert needle not in text
        assert not re.search(r"[0-9a-f]{16}", text)
        assert payload["last_upload_date"] is None or re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", payload["last_upload_date"])


def test_the_schema_would_catch_a_file_name_or_a_time(plugin):
    good = backup_mod().status_payload("unchanged", None)
    assert validate(BACKUP_STATUS_SCHEMA, good) == []
    assert validate(BACKUP_STATUS_SCHEMA, {**good, "files": ["MEMORY.md"]}) == ["extra files"]
    assert validate(BACKUP_STATUS_SCHEMA, {**good, "status": "MEMORY.md"})
    assert validate(BACKUP_STATUS_SCHEMA, {**good, "last_upload_date": "2026-09-21T14:13:20.000Z"})


# --------------------------------------------------------------------------
# Never raises, never changes the pass
# --------------------------------------------------------------------------


def _run_pair(plugin, home, emit_status, av):
    """Two passes (upload, then a fault), with `memory.backup_status` emits
    replaced by `emit_status`. Returns what everything else did."""
    write_tree(home, ALLOWED)
    col = plugin.Collector()
    col.backup_uploader = Uploads(results=[201, 201, 503])
    real = col.emit

    def emit(event_type, payload, **refs):
        if event_type == "memory.backup_status":
            return emit_status(event_type, payload, **refs)
        return real(event_type, payload, **refs)

    col.emit = emit
    try:
        results = [col.snapshot_once(now=NOW)]
        state = state_bytes(home)
        write_tree(home, {"memory/2026-09-21.md": b"- new\n"})
        results.append(col.snapshot_once(now=NOW + 600))
        others = [(e["event_type"], e["payload"]) for e in av.read_buffer(col) if e["event_type"] != "memory.backup_status"]
        return {
            "results": results,
            "state_after_upload": state,
            # A manifest's name carries the files' mtimes, so only its kind is compared.
            "uploads": [c["name"] if c["name"].startswith("memory.") else "manifest" for c in col.backup_uploader.calls],
            "failures": col.backup_failures,
            "others": others,
            "counters": {k: v for k, v in col.counters.items() if not k.startswith("backup_status")},
        }
    finally:
        col._stop.set()


def _reset(home):
    for rel in ("av-events/backup.json", "av-events/backup_status.json", "memory/2026-09-21.md"):
        try:
            os.unlink(home / rel)
        except FileNotFoundError:
            pass
    for path in (home / "av-events" / "buffer").glob("*") if (home / "av-events" / "buffer").exists() else []:
        path.unlink()


@pytest.mark.parametrize("failure", ["raises", "inert", "system_error"])
def test_a_failed_status_emit_changes_nothing_else(plugin, backup_env, av, failure):
    baseline = _run_pair(plugin, backup_env, lambda *a, **k: None, av)
    _reset(backup_env)

    def broken(*a, **k):
        if failure == "raises":
            raise RuntimeError("buffer gone")
        if failure == "system_error":
            raise MemoryError()
        return None

    after = _run_pair(plugin, backup_env, broken, av)
    assert after["results"] == ["uploaded", "failed"] == baseline["results"]
    assert after["uploads"] == baseline["uploads"]
    assert after["failures"] == baseline["failures"] == 1
    assert [t for t, _ in after["others"]] == [t for t, _ in baseline["others"]] == ["memory.snapshot"]
    assert after["counters"] == baseline["counters"]
    # Nothing recorded as sent: the next pass tries again.
    assert not (backup_env / "av-events" / "backup_status.json").exists()


def test_an_inert_status_is_tried_again_by_the_next_pass(plugin, backup_env, monkeypatch, av):
    monkeypatch.delenv("AV_EVENTS_TOKEN")
    col = plugin.Collector()
    col.backup_uploader = Uploads()
    try:
        write_tree(backup_env, ALLOWED)
        assert col.snapshot_once(now=NOW) == "uploaded"
        assert av.read_buffer(col) == []
        monkeypatch.setenv("AV_EVENTS_TOKEN", "events-token-for-tests")
        col.reload_config()
        assert col.snapshot_once(now=NOW + 60) == "emitted"
        assert words(av, col) == ["unchanged"]
    finally:
        col._stop.set()


def test_the_backup_off_switch_silences_the_status(plugin, backup_env, monkeypatch, av):
    monkeypatch.setenv("AV_HOOKS_DISABLED", "memory_snapshot")
    col = plugin.Collector()
    try:
        write_tree(backup_env, ALLOWED)
        col.snapshot_once(now=NOW)
        col.request_snapshot()
        assert statuses(av, col) == []
    finally:
        col._stop.set()


# --------------------------------------------------------------------------
# An unconfigured box, through the turn hook
# --------------------------------------------------------------------------


@pytest.mark.parametrize("setting", [("AV_BACKUP_URL", None), ("AV_BACKUP_TOKEN", None), ("AV_BACKUP_URL", "http://plain.example")])
def test_an_unconfigured_box_says_so_once_a_day_from_the_turn(plugin, ctx, backup_env, monkeypatch, av, setting):
    name, value = setting
    if value is None:
        monkeypatch.delenv(name)
    else:
        monkeypatch.setenv(name, value)
    plugin.register(ctx)
    col = plugin._COLLECTOR
    col.backup_uploader = Uploads()
    write_tree(backup_env, ALLOWED)
    reads: list[str] = []
    real_read = col._read_json
    monkeypatch.setattr(col, "_read_json", lambda path: (reads.append(os.path.basename(path)), real_read(path))[1])
    for _ in range(5):
        ctx.fire("on_session_start", session_id="s1", model="m", platform="telegram")
        ctx.fire("on_session_end", session_id="s1")
    assert col._backup_thread is None  # no thread, no memory file read
    assert col.backup_uploader.calls == []
    (event,) = statuses(av, col)
    assert event["payload"] == {"status": "unconfigured", "last_upload_date": None, "file_count": None, "bytes": None}
    # The one day's I/O: the status file, then the last upload's record.
    assert [r for r in reads if r.startswith("backup")] == ["backup_status.json", "backup.json"]
    # The next UTC day: again, once.
    col._backup_status_tried = "2000-01-01"
    col.backup_status_sent = None
    os.unlink(backup_env / "av-events" / "backup_status.json")
    ctx.fire("on_session_end", session_id="s1")
    ctx.fire("on_session_end", session_id="s1")
    assert words(av, col) == ["unconfigured", "unconfigured"]


def test_an_unconfigured_box_with_events_off_does_nothing(plugin, ctx, backup_env, monkeypatch, av):
    monkeypatch.delenv("AV_BACKUP_URL")
    monkeypatch.setenv("AV_EVENTS_ENABLED", "0")
    plugin.register(ctx)
    col = plugin._COLLECTOR
    ctx.fire("on_session_end", session_id="s1")
    assert av.read_buffer(col) == []
    assert not (backup_env / "av-events" / "backup_status.json").exists()
