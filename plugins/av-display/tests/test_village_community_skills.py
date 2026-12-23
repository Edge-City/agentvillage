"""/village on a box of a community of its own whose install left shared skills out (`skills_left_out` in
`$HERMES_HOME/av-events/install-status.json`, install/community_skills.ts): only what is there, and the Context page."""

from __future__ import annotations

import json

import pytest

SERVICES = ["edgeos", "rolodex", "gold-stars", "skylight", "agent-plaza", "agent-commons", "simocracy", "record-intention"]
CONTEXT = "• Context: see and change what I know about you: https://app.example.org/context"
DECISIONS = "• Decisions: vote on the village's questions when a vote is open."
ENGLISH = (
    "Harbor Commons, from here:\n"
    f"{CONTEXT}\n"
    "• Approvals: I check with you before I act for you.\n"
    "More in the web app: https://app.example.org"
)
JAPANESE = (
    "Harbor Commonsでできること:\n"
    "• コンテキスト: 私があなたについて知っていることを、見たり変えたりできます: https://app.example.org/context\n"
    "• 許可: あなたの代わりに何かをする前に、あなたに確認します。\n"
    "くわしくはWebアプリで: https://app.example.org"
)


@pytest.fixture
def box(todays_box, monkeypatch):
    """A box with no EdgeOS features and no Telegram; the call records what its install left out."""
    monkeypatch.setenv("AV_COMMUNITY_FEATURES_OFF", "1")
    monkeypatch.delenv("TELEGRAM_BOT_TOKEN")
    for name in ("AV_VILLAGE_VOTE", "AV_GODCONST_BALLOT"):
        monkeypatch.delenv(name, raising=False)
    (todays_box / "av-events").mkdir()

    def record(left_out, community="Harbor Commons"):
        fields = {"version": 1, "skills_left_out": left_out, **({"community_name": community} if community else {})}
        (todays_box / "av-events" / "install-status.json").write_text(json.dumps(fields), encoding="utf-8")

    record.home = todays_box
    return record


def test_the_reply_word_for_word_in_both_languages(app_plugin, box):
    box(SERVICES)
    assert app_plugin.village_command() == ENGLISH
    (box.home / "av-profile.json").write_text(json.dumps({"version": 1, "preferences": {"language": "ja"}}), encoding="utf-8")
    assert app_plugin.village_command() == JAPANESE


def test_each_skill_that_is_there_keeps_its_line(app_plugin, box):
    box(["edgeos"])  # the Gold Stars mini-app is installed
    text = app_plugin.village_command()
    assert "• Rolodex:" in text and "• Gold Stars:" in text and CONTEXT in text and DECISIONS not in text
    box(["simocracy", "agent-commons"])
    text = app_plugin.village_command()
    assert "• Rolodex:" in text and "• Gold Stars:" in text and DECISIONS in text and CONTEXT not in text


def test_a_box_that_can_vote_keeps_decisions(app_plugin, box, monkeypatch):
    box(SERVICES)
    for name in ("AV_VILLAGE_VOTE", "AV_GODCONST_BALLOT"):
        monkeypatch.setenv(name, "1")
        assert DECISIONS in app_plugin.village_command(), name
        monkeypatch.setenv(name, "0")
        assert app_plugin.village_command() == ENGLISH, name


def test_the_default_community_and_a_broken_record_keep_every_line(app_plugin, box):
    for community in (None, "Agent Village"):
        box(SERVICES, community)
        text = app_plugin.village_command()
        assert "• Rolodex:" in text and "• Gold Stars:" in text and DECISIONS in text and CONTEXT not in text
    for broken in ("rolodex", ["rolodex", 1], None, {"rolodex": 1}):
        box(broken)
        assert app_plugin.skills_left_out() == frozenset(), broken
        assert "• Rolodex:" in app_plugin.village_command() and CONTEXT not in app_plugin.village_command()


def test_a_reader_that_fails_keeps_every_line(app_plugin, box, monkeypatch):
    box(SERVICES)

    class Broken:
        community_name = staticmethod(lambda: "Harbor Commons")

        @staticmethod
        def skills_left_out():
            raise RuntimeError("x")

    monkeypatch.setattr(app_plugin, "_BOX_NAMES", Broken)
    assert "• Rolodex:" in app_plugin.village_command()
    monkeypatch.setattr(app_plugin, "_AV_EVENTS", {"_core": None})
    assert app_plugin.votes_offered() is True


def test_no_app_address_no_link_to_edge_citys_app(plugin, app_plugin, box):
    """`AV_APP_URL` unset at install: the plugin still names Edge City's app, which is not this community's."""
    box(SERVICES)
    assert plugin.village_command() == "Harbor Commons, from here:\n• Approvals: I check with you before I act for you."
    (box.home / "av-profile.json").write_text(json.dumps({"version": 1, "preferences": {"language": "ja"}}), encoding="utf-8")
    assert plugin.village_command() == "Harbor Commonsでできること:\n• 許可: あなたの代わりに何かをする前に、あなたに確認します。"
    assert app_plugin.village_command() == JAPANESE
    # The default community keeps its own app, and the check itself is not rewritten when the address is.
    box([], None)
    assert "https://agents.edgecity.live" in plugin.village_command()
    assert plugin.EDGE_CITY_APP_HOST == app_plugin.EDGE_CITY_APP_HOST == "agents." + "edgecity.live"
