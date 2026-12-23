"""The /village reply leaves out what the box does not have, and adds nothing.

- Community features off (read only through av-events' `_pray.box_credential`: no EdgeOS key and
  `AV_COMMUNITY_FEATURES_OFF` exactly "1"): no Intents, Ask the village or Calendar line (each answers "Not available
  in this community." there).
- No Telegram (no `TELEGRAM_BOT_TOKEN`, read only by av-events' `_core.telegram_offered`): the Approvals line without
  the approval bot and its link.
- Every box today (features on, Telegram present), or any failure to read either: today's reply, byte for byte.

The conftest's `todays_box` fixture starts each test on today's box with `$HERMES_HOME` a temporary directory.
"""

from __future__ import annotations

import ast
import json
import sys
import types
from pathlib import Path

PLUGIN_DIR = Path(__file__).resolve().parents[1]

TODAY = (
    "Agent Village, from here:\n"
    "• Intents: tell me what you want to do or who you want to meet; I find matches and introduce you.\n"
    "• Rolodex: ask me who someone is, or mark someone as met.\n"
    "• Ask the village: ask what people in the group have said about a topic.\n"
    "• Calendar: what's on, and your RSVPs.\n"
    "• Decisions: vote on the village's questions when a vote is open.\n"
    "• Gold Stars: thank someone (you approve each one first).\n"
    "• Approvals: I check with you in the approval bot before I act for you. "
    "Open approvals chat: https://t.me/AgentVillageApprovalsBot\n"
    "More in the web app: https://agents.edgecity.live"
)
INTENTS = "• Intents: tell me what you want to do or who you want to meet; I find matches and introduce you."
ASK = "• Ask the village: ask what people in the group have said about a topic."
CALENDAR = "• Calendar: what's on, and your RSVPs."
FEATURES_OFF = (INTENTS, ASK, CALENDAR)
APPROVALS = ("• Approvals: I check with you in the approval bot before I act for you. "
             "Open approvals chat: https://t.me/AgentVillageApprovalsBot")
APPROVALS_NO_TELEGRAM = "• Approvals: I check with you before I act for you."


def features_off(monkeypatch):
    monkeypatch.setenv("AV_COMMUNITY_FEATURES_OFF", "1")


def no_telegram(monkeypatch):
    monkeypatch.delenv("TELEGRAM_BOT_TOKEN", raising=False)


def without(text, *lines):
    return "\n".join(part for part in text.split("\n") if part not in lines)


class CommandCtx:
    def __init__(self):
        self.commands = {}

    def register_command(self, name, handler, description=""):
        self.commands[name] = {"handler": handler, "description": description}


def test_todays_box_gets_todays_reply_byte_for_byte(plugin):
    assert plugin.VILLAGE_TEXT == TODAY
    assert plugin.village_command() == TODAY
    assert plugin.village_command("anything") == TODAY
    assert plugin.village_text("Agent Village") == TODAY
    assert plugin.community_features_off() is False and plugin.telegram_offered() is True


def test_features_off_has_no_intents_ask_or_calendar_line_and_the_rest_in_order(plugin, monkeypatch):
    features_off(monkeypatch)
    text = plugin.village_command()
    assert text == without(TODAY, *FEATURES_OFF)
    assert text == (
        "Agent Village, from here:\n"
        "• Rolodex: ask me who someone is, or mark someone as met.\n"
        "• Decisions: vote on the village's questions when a vote is open.\n"
        "• Gold Stars: thank someone (you approve each one first).\n"
        "• Approvals: I check with you in the approval bot before I act for you. "
        "Open approvals chat: https://t.me/AgentVillageApprovalsBot\n"
        "More in the web app: https://agents.edgecity.live"
    )
    assert "Intents" not in text and "intents" not in text.lower()
    assert "Ask the village" not in text and "Calendar" not in text and "RSVP" not in text
    assert text.split("\n") == [line for line in TODAY.split("\n") if line not in FEATURES_OFF]
    assert APPROVALS in text


def test_the_marker_in_the_box_env_file_alone_is_read_as_box_credential_reads_it(plugin, todays_box):
    (todays_box / ".env").write_text("AV_COMMUNITY_FEATURES_OFF=1\n", encoding="utf-8")
    assert plugin.village_command() == without(TODAY, *FEATURES_OFF)


def test_a_marker_other_than_exactly_1_is_features_on(plugin, monkeypatch):
    for value in ("0", "true", "yes", "on", "11", ""):
        monkeypatch.setenv("AV_COMMUNITY_FEATURES_OFF", value)
        assert plugin.village_command() == TODAY, value


def test_the_marker_set_but_a_key_present_is_features_on(plugin, monkeypatch, todays_box):
    features_off(monkeypatch)
    monkeypatch.setenv("EDGEOS_API_KEY", "placeholder-key")
    assert plugin.village_command() == TODAY
    monkeypatch.delenv("EDGEOS_API_KEY")
    (todays_box / ".env").write_text("EDGEOS_API_KEY=placeholder-key\n", encoding="utf-8")
    assert plugin.village_command() == TODAY


def test_no_telegram_has_the_shorter_approvals_line(plugin, monkeypatch):
    no_telegram(monkeypatch)
    text = plugin.village_command()
    assert text == TODAY.replace(APPROVALS, APPROVALS_NO_TELEGRAM)
    assert "t.me" not in text and "approval bot" not in text and "approvals chat" not in text
    assert INTENTS in text and ASK in text and CALENDAR in text
    # Words only left out: every word of the shorter line is in today's line, in the same order.
    short = APPROVALS_NO_TELEGRAM.split()
    full = APPROVALS.split()
    assert [word for word in full if word in short] == short


def test_a_blank_token_is_no_telegram_and_a_token_in_the_box_env_file_is_telegram(plugin, monkeypatch, todays_box):
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "")
    assert plugin.village_command() == TODAY.replace(APPROVALS, APPROVALS_NO_TELEGRAM)
    no_telegram(monkeypatch)
    (todays_box / ".env").write_text("TELEGRAM_BOT_TOKEN=placeholder-token\n", encoding="utf-8")
    assert plugin.village_command() == TODAY


def test_features_off_and_no_telegram(plugin, monkeypatch):
    features_off(monkeypatch)
    no_telegram(monkeypatch)
    assert plugin.village_command() == (
        "Agent Village, from here:\n"
        "• Rolodex: ask me who someone is, or mark someone as met.\n"
        "• Decisions: vote on the village's questions when a vote is open.\n"
        "• Gold Stars: thank someone (you approve each one first).\n"
        "• Approvals: I check with you before I act for you.\n"
        "More in the web app: https://agents.edgecity.live"
    )


def test_a_named_community_with_both(app_plugin, monkeypatch, todays_box):
    plugin, app = app_plugin, lambda text: text.replace("agents.edgecity.live", "app.example.org")
    (todays_box / "av-events").mkdir()
    (todays_box / "av-events" / "install-status.json").write_text(
        json.dumps({"version": 1, "community_name": "Harbor Commons", "agent_name": "Kai"}), encoding="utf-8")
    assert plugin.village_command() == app(TODAY.replace("Agent Village, from here:", "Harbor Commons, from here:"))
    features_off(monkeypatch)
    no_telegram(monkeypatch)
    text = plugin.village_command()
    assert text == app(without(TODAY, *FEATURES_OFF).replace(APPROVALS, APPROVALS_NO_TELEGRAM).replace(
        "Agent Village, from here:", "Harbor Commons, from here:"))
    assert text == (
        "Harbor Commons, from here:\n"
        "• Rolodex: ask me who someone is, or mark someone as met.\n"
        "• Decisions: vote on the village's questions when a vote is open.\n"
        "• Gold Stars: thank someone (you approve each one first).\n"
        "• Approvals: I check with you before I act for you.\n"
        "More in the web app: https://app.example.org"
    )
    features_on = monkeypatch.delenv
    features_on("AV_COMMUNITY_FEATURES_OFF")
    assert plugin.village_command() == app(TODAY.replace(APPROVALS, APPROVALS_NO_TELEGRAM).replace(
        "Agent Village, from here:", "Harbor Commons, from here:"))
    assert "Agent Village" not in text
    # The command's description and the first-contact note keep #699's words: they hold no Intents or Telegram word.
    ctx = CommandCtx()
    assert plugin.register_village_command(ctx)
    assert ctx.commands["village"]["description"] == "What Harbor Commons can do"
    assert plugin.point_at_village("(mention /help shows commands)") == "(mention /village shows what Harbor Commons can do)"


def test_the_constants_keep_todays_values(plugin):
    assert plugin.VILLAGE_TEXT == TODAY
    assert plugin.VILLAGE_DESCRIPTION == "What Agent Village can do"
    assert plugin.APPROVALS_CHAT_URL == "https://t.me/AgentVillageApprovalsBot"
    assert plugin.FIRST_CONTACT_REWRITES == {
        "mention that /help shows available commands": "mention that /village shows what Agent Village can do",
        "(mention /help shows commands)": "(mention /village shows what Agent Village can do)",
    }
    assert "\n".join(("Agent Village, from here:",) + plugin._VILLAGE_LINES) == TODAY


def test_a_reader_that_fails_to_load_is_todays_reply(plugin, monkeypatch, tmp_path):
    features_off(monkeypatch)
    no_telegram(monkeypatch)
    # A package with nothing in it: av-events' modules cannot be imported from it.
    empty = tmp_path / "no-av-events"
    empty.mkdir()
    package = types.ModuleType("av_display_tests_nowhere")
    package.__path__ = [str(empty)]
    monkeypatch.setitem(sys.modules, "av_display_tests_nowhere", package)
    monkeypatch.setattr(plugin, "_AV_EVENTS_PACKAGE", "av_display_tests_nowhere")
    assert plugin._av_events_module("_pray") is None and plugin._av_events_module("_core") is None
    assert plugin.community_features_off() is False and plugin.telegram_offered() is True
    assert plugin.village_command() == TODAY


def test_a_reader_that_raises_is_todays_reply(plugin, monkeypatch):
    features_off(monkeypatch)
    no_telegram(monkeypatch)

    def boom(*_args, **_kwargs):
        raise RuntimeError("boom")

    broken = types.SimpleNamespace(box_credential=boom, env=boom, telegram_offered=boom,
                                   COMMUNITY_UNAVAILABLE_CODE="community_unavailable")
    monkeypatch.setattr(plugin, "_AV_EVENTS", {"_pray": broken, "_core": broken})
    assert plugin.village_command() == TODAY


def test_the_reply_reads_av_events_own_functions(plugin):
    pray = plugin._av_events_module("_pray")
    core = plugin._av_events_module("_core")
    assert pray is not None and core is not None
    assert pray.__file__ == str(PLUGIN_DIR.parent / "av-events" / "_pray.py")
    assert core.__file__ == str(PLUGIN_DIR.parent / "av-events" / "_core.py")
    assert pray.env is core.env
    assert callable(core.telegram_offered) and core.telegram_offered() is True
    assert callable(pray.box_credential) and pray.COMMUNITY_UNAVAILABLE_CODE == "community_unavailable"


def test_av_display_never_reads_the_marker_or_the_key_itself(plugin):
    """Features off is read only through `box_credential`: av-display's code (docstrings aside) names neither the
    marker nor the EdgeOS key, nor av-events' constants for them, and calls `box_credential`."""
    tree = ast.parse((PLUGIN_DIR / "__init__.py").read_text(encoding="utf-8"))
    docstrings = {id(node.value) for node in ast.walk(tree) if isinstance(node, ast.Expr)
                  and isinstance(node.value, ast.Constant) and isinstance(node.value.value, str)}
    strings = [node.value for node in ast.walk(tree)
               if isinstance(node, ast.Constant) and isinstance(node.value, str) and id(node) not in docstrings]
    for name in ("AV_COMMUNITY_FEATURES_OFF", "EDGEOS_API_KEY"):
        assert not [s for s in strings if name in s], name
    attributes = {node.attr for node in ast.walk(tree) if isinstance(node, ast.Attribute)}
    names = {node.id for node in ast.walk(tree) if isinstance(node, ast.Name)}
    for name in ("COMMUNITY_FEATURES_OFF_ENV", "CREDENTIAL_ENV", "environ", "getenv"):
        assert name not in attributes and name not in names, name
    assert "box_credential" in attributes


def test_features_off_alone_keeps_the_approvals_line_and_telegram_alone_keeps_the_three(plugin, monkeypatch):
    features_off(monkeypatch)
    off = plugin.village_command()
    assert APPROVALS in off and not any(line in off for line in FEATURES_OFF)
    monkeypatch.delenv("AV_COMMUNITY_FEATURES_OFF")
    no_telegram(monkeypatch)
    short = plugin.village_command()
    assert all(line in short for line in FEATURES_OFF) and APPROVALS_NO_TELEGRAM in short


def test_the_telegram_read_is_av_events_one_function(plugin, monkeypatch):
    """av-display calls av-events' `_core.telegram_offered` and nothing else decides it."""
    core = plugin._av_events_module("_core")
    monkeypatch.setattr(core, "telegram_offered", lambda: False)
    assert plugin.telegram_offered() is False
    assert plugin.village_command() == TODAY.replace(APPROVALS, APPROVALS_NO_TELEGRAM)
    monkeypatch.setattr(core, "telegram_offered", lambda: True)
    no_telegram(monkeypatch)
    assert plugin.village_command() == TODAY
