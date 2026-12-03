"""av-godconst: the send window and its label are in the community's zone (AV_COMMUNITY_TIMEZONE), India time when unset."""

from __future__ import annotations

from datetime import datetime, timezone

WINTER = datetime(2026, 12, 2, 15, 30, tzinfo=timezone.utc).timestamp()  # 21:00 IST, 07:30 PST
SUMMER = datetime(2027, 7, 1, 15, 30, tzinfo=timezone.utc).timestamp()  # 21:00 IST, 08:30 PDT


def test_default_is_india_time_and_says_ist(plugin, monkeypatch):
    L = plugin.L
    monkeypatch.delenv("AV_COMMUNITY_TIMEZONE", raising=False)
    assert L.in_send_window(WINTER) is True
    assert L.ist_label(WINTER) == "21:00 IST, Wed 2 Dec"
    monkeypatch.setenv("AV_COMMUNITY_TIMEZONE", "Mars/Olympus")
    assert L.in_send_window(WINTER) is True
    assert L.ist_label(WINTER) == "21:00 IST, Wed 2 Dec"


def test_a_los_angeles_community_keeps_0800_to_2130_pacific_and_names_its_zone(plugin, monkeypatch):
    L = plugin.L
    monkeypatch.setenv("AV_COMMUNITY_TIMEZONE", "America/Los_Angeles")
    assert L.in_send_window(WINTER) is False
    assert L.in_send_window(SUMMER) is True
    assert L.ist_label(WINTER) == "07:30 PST, Wed 2 Dec"
    assert L.ist_label(SUMMER) == "08:30 PDT, Thu 1 Jul"


# ---------------------------------------------------------------- one rule in both languages (review S1/S2)

import ast  # noqa: E402
import json  # noqa: E402
import logging  # noqa: E402
import os  # noqa: E402
from datetime import timedelta  # noqa: E402
from pathlib import Path  # noqa: E402

import pytest  # noqa: E402

REPO = Path(__file__).resolve().parents[3]
VECTORS = json.loads((REPO / "skills/index-network/scripts/tests/community-zone-vectors.json").read_text())
COPIES = ("plugins/av-elicit/__init__.py", "plugins/av-godconst/_logic.py", "plugins/av-events/_outcome_ask.py",
          "plugins/village-bridge/_forkicks_grant.py", "plugins/av-rate/__init__.py",
          "skills/index-network/scripts/memory_signal_gate.py")


def _segments(path):
    """The source of `_COMMUNITY_ZONES = ...` and `def community_zone` in one plugin file."""
    text = (REPO / path).read_text()
    found = {}
    for node in ast.parse(text).body:
        if isinstance(node, ast.FunctionDef) and node.name == "community_zone":
            found["def"] = ast.get_source_segment(text, node)
        elif isinstance(node, ast.AnnAssign) and getattr(node.target, "id", None) == "_COMMUNITY_ZONES":
            found["cache"] = ast.get_source_segment(text, node)
    assert set(found) == {"def", "cache"}, path
    return found


def _copy(path):
    """That copy's code, run on its own: (community_zone, the zone's IANA name)."""
    ist = timezone(timedelta(hours=5, minutes=30))
    seg = _segments(path)
    space = {"os": os, "IST": ist, "COMMUNITY_ZONE_ENV": "AV_COMMUNITY_TIMEZONE"}
    exec(seg["cache"] + "\n" + seg["def"], space)  # noqa: S102 - the repo's own source
    return space["community_zone"], lambda zone: "Asia/Kolkata" if zone is ist else zone.key


def test_the_four_copies_are_one_code():
    first = _segments(COPIES[0])
    for path in COPIES[1:]:
        assert _segments(path) == first, path


@pytest.mark.parametrize("path", COPIES)
def test_each_copy_gives_the_shared_cases_the_typescript_reader_gives(path, monkeypatch):
    zone_of, name_of = _copy(path)
    for case in VECTORS["zones"]:
        if case["set"] is None:
            monkeypatch.delenv("AV_COMMUNITY_TIMEZONE", raising=False)
        else:
            monkeypatch.setenv("AV_COMMUNITY_TIMEZONE", case["set"])
        assert (case["set"], name_of(zone_of())) == (case["set"], case["zone"])
    for case in VECTORS["dates"]:
        if case["set"] is None:
            monkeypatch.delenv("AV_COMMUNITY_TIMEZONE", raising=False)
        else:
            monkeypatch.setenv("AV_COMMUNITY_TIMEZONE", case["set"])
        at = datetime.fromisoformat(case["at"].replace("Z", "+00:00")).timestamp()
        assert (case["set"], case["at"], datetime.fromtimestamp(at, zone_of()).date().isoformat()) == (case["set"], case["at"], case["date"])


def test_a_refused_value_is_logged_once_and_gives_india_time(monkeypatch, caplog):
    zone_of, name_of = _copy(COPIES[1])
    monkeypatch.setenv("AV_COMMUNITY_TIMEZONE", "UTC")
    with caplog.at_level(logging.WARNING, logger="agentvillage.community"):
        assert name_of(zone_of()) == "Asia/Kolkata"
        assert name_of(zone_of()) == "Asia/Kolkata"
    assert [r.getMessage() for r in caplog.records] == [
        "AV_COMMUNITY_TIMEZONE='UTC' is not an Area/Location zone this box's tz database knows; using Asia/Kolkata"]


def test_no_tz_database_on_the_box_is_logged_and_gives_india_time(monkeypatch, caplog):
    zone_of, name_of = _copy(COPIES[1])
    import zoneinfo

    monkeypatch.setattr(zoneinfo, "available_timezones", lambda: set())
    monkeypatch.setenv("AV_COMMUNITY_TIMEZONE", "America/Los_Angeles")
    with caplog.at_level(logging.WARNING, logger="agentvillage.community"):
        assert name_of(zone_of()) == "Asia/Kolkata"
    assert len(caplog.records) == 1


def test_the_memory_signal_gate_dates_runs_in_the_community_zone(monkeypatch):
    import importlib.util

    spec = importlib.util.spec_from_file_location("msg_gate_zone", REPO / "skills/index-network/scripts/memory_signal_gate.py")
    gate = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(gate)
    at = datetime(2026, 12, 2, 3, 0, tzinfo=timezone.utc).timestamp()
    monkeypatch.delenv("AV_COMMUNITY_TIMEZONE", raising=False)
    assert gate.village_date(at) == "2026-12-02"
    monkeypatch.setenv("AV_COMMUNITY_TIMEZONE", "America/Los_Angeles")
    assert gate.village_date(at) == "2026-12-01"


# ---------------------------------------------------------------- the raw .env, as Hermes loads it (review S1)

DOTENV = json.loads((REPO / "skills/index-network/scripts/tests/community-dotenv-vectors.json").read_text())
_HERMES_LOAD = r"""
import json, os, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from hermes_cli.env_loader import _load_dotenv_with_fallback, _sanitize_env_file_if_needed
path = Path(sys.argv[2])
_sanitize_env_file_if_needed(path)
_load_dotenv_with_fallback(path, override=True)
print(json.dumps(os.environ.get("AV_COMMUNITY_TIMEZONE")))
"""


def _python_dotenv_environ(text, env):
    """What Hermes's _load_dotenv_with_fallback leaves (override on): _sanitize_env_lines, python-dotenv's parser, then ${VAR} from the file's earlier lines over the environment."""
    from io import StringIO

    from dotenv.main import DotEnv
    from dotenv.variables import parse_variables

    lines = [(raw if not raw.strip() or raw.strip().startswith("#") else raw.strip()) + "\n"
             for raw in (line.rstrip("\r\n") for line in StringIO(text.removeprefix("\ufeff"), newline=None).readlines())]
    resolved = {}
    for name, value in DotEnv(dotenv_path=None, stream=StringIO("".join(lines)), interpolate=False).parse():
        if value is not None:
            value = "".join(atom.resolve({**env, **resolved}) for atom in parse_variables(value))
        resolved[name] = value
    found = resolved.get("AV_COMMUNITY_TIMEZONE")
    return found if found is not None else env.get("AV_COMMUNITY_TIMEZONE")


@pytest.mark.parametrize("case", DOTENV["cases"], ids=lambda case: case["case"])
def test_each_raw_dotenv_gives_the_value_the_typescript_reader_reads(case, tmp_path):
    ref = os.environ.get("HERMES_AGENT_REF", "").strip()
    if ref:
        import subprocess
        import sys

        path = tmp_path / ".env"
        path.write_bytes(case["dotenv"].encode())
        env = {"PATH": os.environ.get("PATH", ""), "PYTHONDONTWRITEBYTECODE": "1", "HOME": str(tmp_path), "HERMES_HOME": str(tmp_path), **case["env"]}
        run = subprocess.run([sys.executable, "-c", _HERMES_LOAD, ref, str(path)], env=env, capture_output=True, text=True, timeout=60, check=True)
        assert json.loads(run.stdout.strip().splitlines()[-1]) == case["environ"]
        return
    pytest.importorskip("dotenv")
    assert _python_dotenv_environ(case["dotenv"], case["env"]) == case["environ"]
