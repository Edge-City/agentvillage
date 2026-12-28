"""The first message ever in a private chat: the welcome is sent before the model is asked (own_first_message).

Hermes's method, its adapter and its child-environment builder are stand-ins with the shapes of v2026.9.24
(gateway/run_turn.py:1410-1438, gateway/authz_mixin.py:285, gateway/run.py:4176, tools/environments/local.py:317);
the two gate scripts are really started, through a stand-in `bun` (sh)."""

import asyncio
import importlib
import json
import logging
import os
import re
import signal
import sys
import types
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[3]
HERMES_REF = Path(os.environ.get("HERMES_AGENT_SRC") or Path.home() / "dev" / "hermes-agent-ref-v2026.9.24")
#: Hermes v2026.9.24's two first-contact notes (gateway/run_turn.py:1418-1422; agent/onboarding.py:131), cut.
INTRO_NOTE = (
    "[System note: This is the user's very first message ever. "
    "Briefly introduce yourself and mention that /help shows available commands. "
    "Keep the introduction concise -- one or two sentences max.]"
)
PROFILE_NOTE = (
    "\n\n[System note: This is the user's very first message ever. After a one-sentence introduction (mention /help "
    "shows commands), OFFER — do not assume — to build a short profile of them ...]"
)
WELCOME = "Welcome to Agent Village\n\nI'm Mira, your personal agent in Agent Village.\n\nWhat can you ask me?"
NAME = "Your name is Mira. The resident chose it for you: introduce yourself and sign as Mira, not Edge."


class Source:
    chat_id = "1"

    def __init__(self, chat_type="dm"):
        self.chat_type = chat_type


class Adapter:
    def __init__(self, success=True, error=None):
        self.success, self.error, self.sent = success, error, []

    async def send(self, chat_id, content, reply_to=None, metadata=None):
        if self.error:
            raise self.error
        self.sent.append((chat_id, content, metadata))
        return types.SimpleNamespace(success=self.success)


@pytest.fixture
def first(plugin):
    """plugins/av-display/_first_message.py, as the plugin itself imports it."""
    return importlib.import_module(f"{plugin.__name__}._first_message")


@pytest.fixture
def box(plugin, first, monkeypatch, tmp_path):
    """A box with both gates: `say(script, text, code, seconds)` sets what a script does; `run()` is one first message."""
    home = tmp_path / "hermes"
    for script in (first.NAME_GATE_SCRIPT, first.WELCOME_GATE_SCRIPT):
        path = home / script
        path.parent.mkdir(parents=True)
        path.write_text("stand-in\n")
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    bun = bin_dir / "bun"
    bun.write_text(
        "#!/bin/sh\n"
        'n=$(basename "$1")\n'
        f'echo "$n $PWD $HERMES_HOME secret=${{TOP_SECRET:-none}}" >> "{tmp_path}/ran"\n'
        f'[ -f "{tmp_path}/$n.wait" ] && exec sleep 30\n'
        f'echo "a line for the operator" >&2; cat "{tmp_path}/$n.out"; exit "$(cat "{tmp_path}/$n.code")"\n')
    bun.chmod(0o755)
    monkeypatch.setenv("PATH", f"{bin_dir}:/usr/bin:/bin")
    monkeypatch.setenv("HERMES_HOME", str(home))
    monkeypatch.setenv("TOP_SECRET", "in the gateway only")

    local = types.ModuleType("tools.environments.local")
    local.hermes_subprocess_env = lambda: {k: v for k, v in os.environ.items() if k != "TOP_SECRET"}
    for name in ("tools", "tools.environments"):
        monkeypatch.setitem(sys.modules, name, types.ModuleType(name))
    monkeypatch.setitem(sys.modules, "tools.environments.local", local)

    module = types.ModuleType("gateway.run_turn")

    class GatewayTurnMixin:
        note = PROFILE_NOTE
        any_sessions = False

        async def _hmwa_first_contact_notes(self, source, history, turn_sidecar_notes):
            if history or self.any_sessions:
                return
            turn_sidecar_notes.append(self.note.strip())

    class Runner(GatewayTurnMixin):
        adapter = Adapter()

        def _delivery_adapter_for(self, source):
            return self.adapter

        def _thread_metadata_for_source(self, source):
            return {"thread": source.chat_id}

    module.GatewayTurnMixin = GatewayTurnMixin
    assert plugin.apply_first_contact_notes(module) is True

    class Box:
        runner = Runner()

        def __init__(self):
            self.home, self.tmp = home, tmp_path
            self.runner.adapter = Adapter()
            self.say("profile.ts", NAME)
            self.say("welcome.ts", WELCOME)

        def say(self, script, text="", code=0, wait=False):
            (tmp_path / f"{script}.out").write_text(text + ("\n" if text else ""))
            (tmp_path / f"{script}.code").write_text(str(code))
            if wait:
                (tmp_path / f"{script}.wait").write_text("")

        def ran(self):
            path = tmp_path / "ran"
            return path.read_text().splitlines() if path.exists() else []

        def first_message(self, source=None, history=(), notes=None):
            notes = [] if notes is None else notes
            asyncio.run(self.runner._hmwa_first_contact_notes(source or Source(), list(history), notes))
            return notes

    return Box()


@pytest.mark.parametrize("note", [INTRO_NOTE, PROFILE_NOTE])
def test_the_scripts_text_is_sent_word_for_word_with_no_model_in_between(first, box, note):
    box.runner.note = note
    notes = box.first_message(notes=["an earlier note"])
    assert box.runner.adapter.sent == [("1", WELCOME, {"thread": "1"})]
    assert notes[0] == "an earlier note" and len(notes) == 2
    said = notes[1]
    assert said.startswith("[System note: This is the user's very first message ever.")
    # The agent knows its name, what was sent, and that there is nothing left to introduce or offer.
    assert NAME in said and WELCOME in said
    assert "already done for this session" in said and "Do not run either again" in said
    assert "do not write memory/welcome-state.json" in said
    # Hermes's own requests are gone: they are what the agent followed in place of the welcome.
    for theirs in ("Briefly introduce yourself", "OFFER", "short profile", "/help", "/village"):
        assert theirs not in said


def test_the_scripts_run_in_the_agents_home_without_the_gateways_secrets(first, box):
    box.first_message()
    home = os.path.realpath(box.home)
    assert [re.sub(re.escape(str(box.home)), home, line) for line in box.ran()] == [
        f"welcome.ts {home} {home} secret=none", f"profile.ts {home} {home} secret=none"]


def test_a_welcome_already_sent_is_not_sent_again(first, box):
    box.say("welcome.ts", 'WELCOME_ALREADY_SENT\nREFUSED_SEEDS [{"line":"x","kind":null,"question":null}]')
    (said,) = box.first_message()
    assert box.runner.adapter.sent == []
    assert "They have had their welcome" in said and 'REFUSED_SEEDS [{"line":"x"' in said and NAME in said


@pytest.mark.parametrize("adapter", [Adapter(success=False), Adapter(error=RuntimeError("closed")), None])
def test_a_welcome_that_cannot_be_sent_goes_to_the_agent_to_begin_its_reply(first, box, adapter):
    box.runner.adapter = adapter
    (said,) = box.first_message()
    assert "begin your reply with it, exactly as written" in said and WELCOME in said
    assert "just sent" not in said


@pytest.mark.parametrize("says", [{"text": "bun: not found", "code": 127}, {"text": ""}, {"text": WELCOME, "code": 1}, {"wait": True}])
def test_a_welcome_script_that_fails_leaves_the_gates_to_the_agent_and_takes_hermess_requests_away(first, box, monkeypatch, says):
    monkeypatch.setattr(first, "WELCOME_GATE_TIMEOUT_S", 0.5)
    box.say("welcome.ts", **says)
    assert box.first_message() == [first.FIRST_MESSAGE_GATES_NOTE]
    assert box.runner.adapter.sent == []


@pytest.mark.parametrize("script, limit", [("welcome.ts", "WELCOME_GATE_TIMEOUT_S"), ("profile.ts", "NAME_GATE_TIMEOUT_S")])
def test_a_script_that_runs_past_its_limit_is_killed(first, box, monkeypatch, script, limit):
    """The stand-in would run for 30 s. It must be gone while the event loop still runs, as the gateway's does."""
    monkeypatch.setattr(first, limit, 0.5)
    box.say(script, "too late to be used", wait=True)
    started = {}
    start = asyncio.create_subprocess_exec

    async def recorded(bun, path, **options):
        started[Path(path).name] = process = await start(bun, path, **options)
        return process

    monkeypatch.setattr(asyncio, "create_subprocess_exec", recorded)
    notes = []

    async def first_message():
        await box.runner._hmwa_first_contact_notes(Source(), [], notes)
        process = started[script]
        try:
            assert await asyncio.wait_for(process.wait(), 10) == -signal.SIGKILL
        finally:
            if process.returncode is None:
                process.kill()
        with pytest.raises(ProcessLookupError):
            os.kill(process.pid, 0)

    asyncio.run(first_message())
    if script == "welcome.ts":  # nothing was sent: both gates are left to the agent
        assert notes == [first.FIRST_MESSAGE_GATES_NOTE] and box.runner.adapter.sent == []
    else:  # the welcome went out before it: only the name is missing
        assert [text for _, text, _ in box.runner.adapter.sent] == [WELCOME]
        assert len(notes) == 1 and "The name gate printed" not in notes[0]


def test_the_welcome_is_out_before_the_name_script_runs(first, box, monkeypatch):
    """The welcome script has claimed the welcome: a gateway that stops while the name script runs has sent it."""
    run, sent_before = first._run_gate_script, {}

    async def noted(home, script, timeout_s):
        sent_before[Path(script).name] = [text for _, text, _ in box.runner.adapter.sent]
        return await run(home, script, timeout_s)

    monkeypatch.setattr(first, "_run_gate_script", noted)
    (said,) = box.first_message()
    assert sent_before == {"welcome.ts": [], "profile.ts": [WELCOME]}
    assert "just sent to them" in said and NAME in said


def test_no_bun_leaves_the_gates_to_the_agent(first, box, monkeypatch):
    monkeypatch.setattr(first, "_bun_path", lambda: None)
    assert box.first_message() == [first.FIRST_MESSAGE_GATES_NOTE]


def test_without_hermess_environment_builder_nothing_is_run(first, box, monkeypatch):
    monkeypatch.delattr(sys.modules["tools.environments.local"], "hermes_subprocess_env")
    assert box.first_message() == [first.FIRST_MESSAGE_GATES_NOTE]
    assert box.ran() == []


def test_a_name_script_that_fails_does_not_hold_the_welcome(first, box):
    box.say("profile.ts", "", 1)
    (said,) = box.first_message()
    assert len(box.runner.adapter.sent) == 1 and "The name gate printed" not in said


def test_only_the_first_message_ever_in_a_private_chat_of_an_agent_with_the_gates(plugin, first, box):
    village = plugin.point_at_village(PROFILE_NOTE.strip())
    assert box.first_message(history=[{"role": "user"}]) == []
    assert box.first_message(source=Source("group")) == [village]
    (box.home / first.WELCOME_GATE_SCRIPT).unlink()
    assert box.first_message() == [village]
    assert box.ran() == [] and box.runner.adapter.sent == []


def test_the_log_says_what_happened_and_never_the_text(first, box, caplog):
    with caplog.at_level(logging.DEBUG):
        box.first_message()
        box.say("welcome.ts", "Mira's own words", 3)
        box.first_message()
    lines = [r.getMessage() for r in caplog.records if "first message" in r.getMessage()]
    assert lines == ["av-display: first message: welcome sent", "av-display: first message: welcome.ts exit=3 printed=True"]


def test_the_scripts_and_the_words_are_the_ones_the_repo_ships(first):
    agents = (REPO / "workspace" / "AGENTS.md").read_text(encoding="utf-8")
    assert "## First-message gates" in agents
    for script in (first.NAME_GATE_SCRIPT, first.WELCOME_GATE_SCRIPT):
        assert (REPO / script).is_file() and f"bun {script}" in agents
    welcome = (REPO / first.WELCOME_GATE_SCRIPT).read_text(encoding="utf-8")
    assert f"export const ALREADY_SENT = {json.dumps(first.WELCOME_ALREADY_SENT)};" in welcome
    budget = int(re.search(r"WELCOME_BUDGET_MS = ([\d_]+)", welcome).group(1).replace("_", ""))
    assert budget / 1000 < first.WELCOME_GATE_TIMEOUT_S


@pytest.mark.skipif(not (HERMES_REF / "gateway" / "run_turn.py").exists(), reason="no Hermes checkout")
def test_hermes_still_has_the_shapes_this_uses(first):
    turn = (HERMES_REF / "gateway" / "run_turn.py").read_text(encoding="utf-8")
    onboarding = (HERMES_REF / "agent" / "onboarding.py").read_text(encoding="utf-8")
    assert f'"{first.FIRST_CONTACT_OPENING} "' in turn and first.FIRST_CONTACT_OPENING in onboarding
    assert "    def _delivery_adapter_for(self, source" in (HERMES_REF / "gateway" / "authz_mixin.py").read_text(encoding="utf-8")
    assert "    def _thread_metadata_for_source(\n" in (HERMES_REF / "gateway" / "run.py").read_text(encoding="utf-8")
    assert "def hermes_subprocess_env(*, inherit_credentials: bool = False)" in (
        HERMES_REF / "tools" / "environments" / "local.py").read_text(encoding="utf-8")
