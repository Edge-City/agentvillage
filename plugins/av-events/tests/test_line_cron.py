"""A scheduled job made from a relayed LINE chat delivers to the web chat (`_line_cron`).

On a box whose relay fronts LINE (`GATEWAY_RELAY_PLATFORMS` names `line`), a `cronjob_manage` create or
update made in a LINE session gets one `modify` directive that points its output at the web chat
(`relay:1`). A web chat job, any other tool or action, and every box whose relay fronts no LINE chat
are left exactly as written.
"""

from __future__ import annotations

import copy
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

WEB = "relay:1"
RELAY_OFF = [None, "", "web", " web ", "web,discord", "discord", "LINE", "web,LINE", "web line", "weblines", "web;line",
             "web,line_x", "web,xline"]
RELAY_ON = ["web,line", "line,web", " web , line ", "web,line,", "line", "web,discord,line"]
NOT_LINE_SESSIONS = [None, "", "relay", "web", "telegram", "discord", "api_server", "cli", "lines", "online"]


@pytest.fixture()
def lc(plugin, av):
    return sys.modules[f"{av.MODULE_NAME}._line_cron"]


@pytest.fixture()
def hooked(plugin, ctx, home):
    # The cron store the setting guard reads for an update or run (`_setting_guard._store_job_name`): job j1 is
    # an ordinary job. With no store the guard refuses those actions (fail closed).
    (home / "cron").mkdir()
    (home / "cron" / "jobs.json").write_text(json.dumps({"jobs": [{"id": "j1", "name": "Morning events"}]}))
    plugin.register(ctx)
    return ctx


def _env(monkeypatch, name, value):
    if value is None:
        monkeypatch.delenv(name, raising=False)
    else:
        monkeypatch.setenv(name, value)


def _relay(monkeypatch, value):
    _env(monkeypatch, "GATEWAY_RELAY_PLATFORMS", value)


def _session(monkeypatch, platform):
    _env(monkeypatch, "HERMES_SESSION_PLATFORM", platform)


def _line_on(monkeypatch, relay="web,line"):
    _relay(monkeypatch, relay)
    _session(monkeypatch, "line")


def _create(**extra):
    return {"action": "create", "schedule": "every day at 9am", "prompt": "Post the day's events.", **extra}


def _modify(**args):
    return {"action": "modify", "args": args}


def hermes_merge(args: dict, results: list) -> dict:
    """`_get_pre_tool_call_directive_details`'s modify merge at v2026.9.24 (hermes_cli/plugins.py 1881-1888)."""
    modified = None
    for result in results:
        if isinstance(result, dict) and result.get("action") == "modify":
            partial = result.get("args")
            if isinstance(partial, dict) and partial:
                modified = {**(modified if modified is not None else args), **partial}
    return args if modified is None else modified


def fire(ctx, args, tool_name="cronjob_manage"):
    return ctx.fire("pre_tool_call", tool_name=tool_name, args=args, session_id="s",
                    task_id="t", tool_call_id="c", turn_id="u")


# --------------------------------------------------------------------------
# A job made in a LINE chat
# --------------------------------------------------------------------------


@pytest.mark.parametrize("relay", RELAY_ON)
@pytest.mark.parametrize("deliver", ["absent", None, "", "  ", [], ["  "]])
def test_a_line_job_that_names_no_target_goes_to_the_web_chat(lc, monkeypatch, relay, deliver):
    """Hermes would deliver it to its origin, the LINE chat (`deliver` defaults to `origin`)."""
    _line_on(monkeypatch, relay)
    args = _create() if deliver == "absent" else _create(deliver=deliver)
    assert lc.directive("cronjob_manage", args) == _modify(deliver=WEB)


@pytest.mark.parametrize("deliver,expected", [
    ("origin", WEB),
    ("ORIGIN", WEB),
    (" origin ", WEB),
    ("line", WEB),
    ("LINE", WEB),
    ("line:U4af4980629", WEB),
    ("Line:U4af4980629", WEB),
    ("origin,all", f"{WEB},all"),
    ("local,origin", f"local,{WEB}"),
    ("origin,line:U1,line", WEB),
    ("origin, relay:1", WEB),
    ("telegram:-1001234567890,origin", f"telegram:-1001234567890,{WEB}"),
    (["origin", "telegram:5"], f"{WEB},telegram:5"),
    (("line:U1",), WEB),
])
def test_every_part_that_names_the_line_chat_becomes_the_web_chat(lc, monkeypatch, deliver, expected):
    _line_on(monkeypatch)
    assert lc.directive("cronjob_manage", _create(deliver=deliver)) == _modify(deliver=expected)
    assert lc.directive("cronjob_manage", {"action": "update", "job_id": "j1", "deliver": deliver}) == \
        _modify(deliver=expected)


@pytest.mark.parametrize("deliver", ["local", "all", "relay:1", "telegram:-1001234567890", "discord", "bot-chat",
                                     "bot-chat:work", "liner", "online", "lines:1", "local,all"])
def test_a_line_job_aimed_elsewhere_is_left_as_written(lc, monkeypatch, deliver):
    _line_on(monkeypatch)
    assert lc.directive("cronjob_manage", _create(deliver=deliver)) is None
    assert lc.directive("cronjob_manage", {"action": "update", "job_id": "j1", "deliver": deliver}) is None


def test_an_update_that_names_no_target_keeps_the_jobs_own(lc, monkeypatch):
    _line_on(monkeypatch)
    for args in [{"action": "update", "job_id": "j1", "prompt": "x"}, {"action": "update", "job_id": "j1", "deliver": None},
                 {"action": "update", "job_id": "j1", "deliver": ""}]:
        assert lc.directive("cronjob_manage", args) is None, args


@pytest.mark.parametrize("action", ["create", "update"])
def test_the_failure_target_follows_the_same_rule(lc, monkeypatch, action):
    _line_on(monkeypatch)
    base = {"action": action, "job_id": "j1", "deliver": "local"}
    assert lc.directive("cronjob_manage", {**base, "failure_deliver": "origin"}) == _modify(failure_deliver=WEB)
    assert lc.directive("cronjob_manage", {**base, "failure_deliver": "line:U1,all"}) == \
        _modify(failure_deliver=f"{WEB},all")
    # '' clears the override in Hermes (failures follow deliver): left alone.
    assert lc.directive("cronjob_manage", {**base, "failure_deliver": ""}) is None
    assert lc.directive("cronjob_manage", {**base, "failure_deliver": "telegram:5"}) is None
    both = {"action": action, "job_id": "j1", "deliver": "origin", "failure_deliver": "origin"}
    assert lc.directive("cronjob_manage", both) == _modify(deliver=WEB, failure_deliver=WEB)


def test_the_legacy_tool_name_and_action_case(lc, monkeypatch):
    _line_on(monkeypatch)
    assert lc.directive("cronjob", _create()) == _modify(deliver=WEB)
    assert lc.directive("cronjob_manage", {**_create(), "action": " Create "}) == _modify(deliver=WEB)


@pytest.mark.parametrize("action", ["list", "run", "run_now", "trigger", "pause", "resume", "remove", "", None, "add"])
def test_other_actions_are_left_alone(lc, monkeypatch, action):
    _line_on(monkeypatch)
    assert lc.directive("cronjob_manage", {"action": action, "job_id": "j1", "deliver": "origin"}) is None


@pytest.mark.parametrize("tool_name", ["terminal", "send_message", "cronjob_list", "Cronjob_manage", "", None])
def test_other_tools_are_left_alone(lc, monkeypatch, tool_name):
    _line_on(monkeypatch)
    assert lc.directive(tool_name, _create(deliver="origin")) is None


@pytest.mark.parametrize("args", [None, "create", ["create"], 5])
def test_args_that_are_not_a_mapping(lc, monkeypatch, args):
    _line_on(monkeypatch)
    assert lc.directive("cronjob_manage", args) is None
    assert lc.safe_directive("cronjob_manage", args) is None


def test_the_session_platform_is_read_where_hermes_reads_the_origin(lc, monkeypatch):
    """In a gateway, `gateway.session_context.get_session_env` (the read `_origin_from_env` makes) wins over
    the process environment."""
    import types

    _relay(monkeypatch, "web,line")
    _session(monkeypatch, "relay")
    fake = types.ModuleType("gateway.session_context")
    fake.get_session_env = lambda name, default="": "line" if name == "HERMES_SESSION_PLATFORM" else default
    monkeypatch.setitem(sys.modules, "gateway", types.ModuleType("gateway"))
    monkeypatch.setitem(sys.modules, "gateway.session_context", fake)
    assert lc.session_platform() == "line"
    assert lc.directive("cronjob_manage", _create()) == _modify(deliver=WEB)
    fake.get_session_env = lambda name, default="": "relay" if name == "HERMES_SESSION_PLATFORM" else default
    _session(monkeypatch, "line")
    assert lc.directive("cronjob_manage", _create()) is None


def test_a_raising_read_never_blocks_the_call(lc, monkeypatch):
    _line_on(monkeypatch)

    def boom():
        raise RuntimeError("relay list unreadable")

    monkeypatch.setattr(lc, "in_relayed_line_chat", boom)
    assert lc.safe_directive("cronjob_manage", _create()) is None


# --------------------------------------------------------------------------
# Web chat jobs, and the off proof
# --------------------------------------------------------------------------


CALLS = [
    _create(),
    _create(deliver="origin"),
    _create(deliver="line:U1", failure_deliver="origin"),
    _create(deliver=["origin"]),
    {"action": "update", "job_id": "j1", "deliver": "origin"},
    {"action": "update", "job_id": "j1", "failure_deliver": "line"},
    {"action": "list"},
    {"action": "run", "job_id": "j1"},
]


@pytest.mark.parametrize("relay", RELAY_ON + RELAY_OFF)
@pytest.mark.parametrize("platform", NOT_LINE_SESSIONS)
def test_a_job_made_anywhere_but_a_line_chat_is_unchanged(lc, monkeypatch, relay, platform):
    _relay(monkeypatch, relay)
    _session(monkeypatch, platform)
    for args in CALLS:
        assert lc.directive("cronjob_manage", copy.deepcopy(args)) is None, args


@pytest.mark.parametrize("relay", RELAY_OFF)
def test_off_a_line_session_job_is_unchanged(lc, monkeypatch, relay):
    """The off proof: on a box whose relay fronts no LINE chat (unset, web only, or a near miss), even a session
    that calls itself `line` gets no directive."""
    _relay(monkeypatch, relay)
    _session(monkeypatch, "line")
    for args in CALLS:
        assert lc.directive("cronjob_manage", copy.deepcopy(args)) is None, args


# --------------------------------------------------------------------------
# Through the plugin's own pre_tool_call
# --------------------------------------------------------------------------


@pytest.mark.parametrize("relay", RELAY_OFF)
@pytest.mark.parametrize("platform", ["line", "relay", None])
def test_off_the_hook_passes_every_cron_call_byte_equal(hooked, monkeypatch, relay, platform):
    _relay(monkeypatch, relay)
    _session(monkeypatch, platform)
    for args in CALLS:
        sent = copy.deepcopy(args)
        results = fire(hooked, sent)
        assert results == [], (args, results)
        merged = hermes_merge(sent, results)
        assert json.dumps(merged, sort_keys=False) == json.dumps(args, sort_keys=False)
        assert sent == args  # the hook did not touch the caller's dict


@pytest.mark.parametrize("relay", RELAY_ON)
def test_on_a_web_chat_job_passes_the_hook_byte_equal(hooked, monkeypatch, relay):
    _relay(monkeypatch, relay)
    _session(monkeypatch, "relay")
    for args in CALLS:
        sent = copy.deepcopy(args)
        assert json.dumps(hermes_merge(sent, fire(hooked, sent))) == json.dumps(args)


def test_on_a_line_job_reaches_hermes_aimed_at_the_web_chat(hooked, monkeypatch):
    _line_on(monkeypatch)
    sent = _create()
    results = fire(hooked, sent)
    assert results == [_modify(deliver=WEB)]
    merged = hermes_merge(sent, results)
    assert merged == {**_create(), "deliver": WEB}
    assert sent == _create()
    # The same for the legacy name, an explicit origin and a failure target.
    sent = _create(deliver="origin", failure_deliver="line:U1")
    assert hermes_merge(sent, fire(hooked, sent, tool_name="cronjob")) == \
        {**sent, "deliver": WEB, "failure_deliver": WEB}


def test_on_a_refusal_still_beats_the_line_directive(hooked, home, monkeypatch):
    """A call the post-village setting guard refuses stays refused in a LINE chat: no store, so it fails closed."""
    _line_on(monkeypatch)
    (home / "cron" / "jobs.json").unlink()
    results = fire(hooked, {"action": "update", "job_id": "j1", "deliver": "origin"})
    assert [r["action"] for r in results] == ["block"]


def test_on_a_line_session_leaves_every_other_tool_alone(hooked, monkeypatch):
    _line_on(monkeypatch)
    assert fire(hooked, {"command": "ls"}, tool_name="send_message") == []
    assert fire(hooked, {"action": "list"}) == []


# --------------------------------------------------------------------------
# Real Hermes: the hook dispatcher, the cron tool and fire-time target resolution
# --------------------------------------------------------------------------

_HERMES_SRC = Path(os.environ.get("AV_HERMES_SRC") or os.environ.get("HERMES_AGENT_SRC")
                   or Path.home() / ".hermes" / "hermes-agent")
_HERMES_PY = os.environ.get("AV_HERMES_PYTHON") or str(_HERMES_SRC / "venv" / "bin" / "python")

_REAL_HERMES = r'''
import json, os, shutil, sys
sys.dont_write_bytecode = True
home, plugin_dir, relay, platform = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
for name in [n for n in os.environ if n.startswith("AV_")]:
    del os.environ[name]
os.environ["HERMES_HOME"] = home
os.environ["GATEWAY_RELAY_PLATFORMS"] = relay
try:
    import yaml
    with open(os.path.join(home, "config.yaml"), "w") as fh:
        fh.write(yaml.safe_dump({"plugins": {"enabled": ["av-events"]}}))
    shutil.copytree(plugin_dir, os.path.join(home, "plugins", "av-events"),
                    ignore=shutil.ignore_patterns("tests", "__pycache__"))
    from hermes_cli.plugins import discover_plugins, _dispatch_pre_tool_call_hooks
    from gateway.session_context import clear_session_vars, set_session_vars
    from cron.scheduler_delivery import _resolve_single_delivery_target
except ImportError as exc:
    print(json.dumps({"import_error": repr(exc)}))
    sys.exit(0)
discover_plugins()
tokens = set_session_vars(platform=platform, chat_id="1" if platform == "relay" else "U4af4980629")
try:
    out = {}
    for name, args in [("absent", {"action": "create", "schedule": "every day at 9am", "prompt": "p"}),
                       ("origin", {"action": "create", "schedule": "every day at 9am", "prompt": "p", "deliver": "origin"})]:
        block, modified = _dispatch_pre_tool_call_hooks("cronjob_manage", args, session_id="s")
        final = modified if modified is not None else args
        deliver = final.get("deliver") or "origin"
        origin = {"platform": platform, "chat_id": "1" if platform == "relay" else "U4af4980629"}
        target = _resolve_single_delivery_target({"id": "j", "name": "j", "origin": origin}, deliver)
        out[name] = {"block": block, "args": final, "target": {k: target[k] for k in ("platform", "chat_id")}}
finally:
    clear_session_vars(tokens)
print(json.dumps(out))
'''


@pytest.mark.parametrize("relay,platform,want", [
    ("web,line", "line", {"platform": "relay", "chat_id": "1"}),
    ("web", "line", {"platform": "line", "chat_id": "U4af4980629"}),
    ("web,line", "relay", {"platform": "relay", "chat_id": "1"}),
])
def test_real_hermes_resolves_a_line_job_to_the_web_chat(tmp_path, relay, platform, want):
    """Hermes v2026.9.24's own dispatcher merges the directive, and its own fire-time resolver sends the job
    where a web chat job goes. Off, the LINE job still resolves to the LINE chat, as before."""
    if not Path(_HERMES_PY).exists() or not (_HERMES_SRC / "cron" / "scheduler_delivery.py").exists():
        pytest.skip(f"no Hermes source and interpreter at {_HERMES_SRC}")
    plugin_dir = Path(__file__).resolve().parents[1]
    home = tmp_path / "home"
    home.mkdir()
    env = {k: v for k, v in os.environ.items() if not k.startswith("AV_")}
    proc = subprocess.run([_HERMES_PY, "-c", _REAL_HERMES, str(home), str(plugin_dir), relay, platform],
                          cwd=str(_HERMES_SRC), env={**env, "PYTHONDONTWRITEBYTECODE": "1"},
                          capture_output=True, text=True, timeout=120)
    assert proc.returncode == 0, proc.stderr[-2000:]
    out = json.loads(proc.stdout.strip().splitlines()[-1])
    if "import_error" in out:
        pytest.skip(f"Hermes at {_HERMES_SRC} could not be imported: {out['import_error']}")
    for case in ("absent", "origin"):
        assert out[case]["block"] is None
        assert out[case]["target"] == want, (case, out[case])
