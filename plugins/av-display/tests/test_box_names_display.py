"""av-display names the box's community: the /village reply, its /help line and the first-contact note.

The name is the one the installer recorded (`--community-name`) in `$HERMES_HOME/av-events/install-status.json`,
read through av-events' reader (`plugins/av-events/_box_names.py`); absent or refused, today's words.
"""

from __future__ import annotations

import json

import pytest

COMMUNITY = "Harbor Commons"


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    return tmp_path


def write_status(home, **fields):
    (home / "av-events").mkdir(exist_ok=True)
    (home / "av-events" / "install-status.json").write_text(json.dumps({"version": 1, **fields}), encoding="utf-8")


class CommandCtx:
    def __init__(self):
        self.commands = {}

    def register_command(self, name, handler, description=""):
        self.commands[name] = {"handler": handler, "description": description}


def test_no_name_is_todays_text(plugin, home):
    assert plugin.village_command() == plugin.VILLAGE_TEXT
    assert plugin.VILLAGE_TEXT.startswith("Agent Village, from here:\n")
    ctx = CommandCtx()
    assert plugin.register_village_command(ctx)
    assert ctx.commands["village"]["description"] == plugin.VILLAGE_DESCRIPTION == "What Agent Village can do"
    note = "Greet them and mention that /help shows available commands."
    assert plugin.point_at_village(note) == "Greet them and mention that /village shows what Agent Village can do."


def test_a_recorded_name_is_named(plugin, home):
    write_status(home, community_name=COMMUNITY)
    text = plugin.village_command("anything")
    assert text == plugin.village_text(COMMUNITY)
    assert text.startswith("Harbor Commons, from here:\n")
    # Every line but the last: Edge City's app is not this community's (test_village_community_skills.py).
    assert text.split("\n")[1:] == plugin.VILLAGE_TEXT.split("\n")[1:-1]
    assert "Agent Village" not in text
    ctx = CommandCtx()
    assert plugin.register_village_command(ctx)
    assert ctx.commands["village"]["description"] == "What Harbor Commons can do"
    assert plugin.point_at_village("(mention /help shows commands)") == "(mention /village shows what Harbor Commons can do)"
    assert plugin.point_at_village("mention that /help shows available commands") == (
        "mention that /village shows what Harbor Commons can do")


def test_names_in_other_scripts_and_with_marks(plugin, home):
    for name in ("海辺工業大学", "O'Neil & Co."):
        write_status(home, community_name=name)
        assert plugin.village_command().startswith(f"{name}, from here:\n")
        assert plugin.point_at_village("(mention /help shows commands)") == f"(mention /village shows what {name} can do)"


def test_a_refused_or_broken_record_is_todays_text(plugin, home):
    write_status(home, community_name="a/b")
    assert plugin.village_command() == plugin.VILLAGE_TEXT
    (home / "av-events" / "install-status.json").write_text("{", encoding="utf-8")
    assert plugin.village_command() == plugin.VILLAGE_TEXT
    write_status(home, agent_name="Kai")
    assert plugin.village_command() == plugin.VILLAGE_TEXT


def test_no_reader_is_todays_text(plugin, home, monkeypatch):
    write_status(home, community_name=COMMUNITY)
    monkeypatch.setattr(plugin, "_BOX_NAMES", False)
    assert plugin.community_name() == "Agent Village"
    assert plugin.village_command() == plugin.VILLAGE_TEXT
