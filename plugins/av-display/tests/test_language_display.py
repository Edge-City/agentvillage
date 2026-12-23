"""The /village reply and the model-fallback notice follow the resident's language (av-events `_language`): Japanese for
`ja`, and for everyone else today's words (test_village_reply_box.py TODAY, byte for byte)."""

from __future__ import annotations

import json
import re

import pytest

NOTICE = "\u26a0\ufe0f Model fallback: a via b unavailable (c); using d via e."
JA = (
    "Agent Villageでできること:\n"
    "• 希望: やりたいことや会いたい人を教えてください。合う人を探して、ご紹介します。\n"
    "• Rolodex: 誰かについて私に聞いたり、会った人を記録したりできます。\n"
    "• コミュニティに聞く: ある話題について、グループの人たちが話したことを聞けます。\n"
    "• カレンダー: イベントの予定と、あなたの参加予定がわかります。\n"
    "• 投票: 投票を受け付けているときに、コミュニティの質問に投票できます。\n"
    "• ゴールドスター: 誰かに感謝を伝えられます（送る前に、毎回あなたの許可をいただきます）。\n"
    "• 許可: あなたの代わりに何かをする前に、許可用ボットで確認します。"
    "許可用ボットのチャットを開く: https://t.me/AgentVillageApprovalsBot\n"
    "くわしくはWebアプリで: https://agents.edgecity.live"
)


def profile(home, language, **over):
    preferences = {} if language is None else {"language": language}
    (home / "av-profile.json").write_text(json.dumps({"version": 1, "preferences": preferences, **over}), encoding="utf-8")


def test_the_japanese_reply_word_for_word(plugin, todays_box):
    for tag in ("ja", "JA-jp"):
        profile(todays_box, tag)
        assert plugin.village_command() == JA
        assert plugin.village_command("anything") == JA


def test_the_reply_follows_a_change_of_language_at_once(plugin, todays_box):
    assert plugin.village_command() == plugin.VILLAGE_TEXT
    profile(todays_box, "ja")
    assert plugin.village_command() == JA
    profile(todays_box, "en")
    assert plugin.village_command() == plugin.VILLAGE_TEXT


def test_each_box_leaves_out_the_same_lines_in_both_languages(plugin, todays_box, monkeypatch):
    place = {line: i for i, line in enumerate(plugin._VILLAGE_LINES)}
    (todays_box / "av-events").mkdir()
    (todays_box / "av-events" / "install-status.json").write_text(json.dumps({"community_name": "海辺工業大学"}), encoding="utf-8")
    japanese = dict(zip(JA.split("\n")[1:], range(len(place))))
    short_en, short_ja = "• Approvals: I check with you before I act for you.", "• 許可: あなたの代わりに何かをする前に、あなたに確認します。"
    place[short_en] = place[plugin._APPROVALS_LINE]
    japanese[short_ja] = place[short_en]
    for features_off in (False, True):
        for telegram in (False, True):
            monkeypatch.setenv("AV_COMMUNITY_FEATURES_OFF", "1" if features_off else "0")
            monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "placeholder-token" if telegram else "")
            profile(todays_box, "en")
            english = plugin.village_command().split("\n")
            profile(todays_box, "ja")
            reply = plugin.village_command().split("\n")
            assert english[0] == "海辺工業大学, from here:" and reply[0] == "海辺工業大学でできること:"
            assert [japanese[line] for line in reply[1:]] == [place[line] for line in english[1:]]
            assert len(reply) == 8 - 3 * features_off  # no line for Edge City's app
            assert ("t.me" in "\n".join(reply)) is telegram


def test_no_english_sentence_is_left_in_the_japanese(plugin):
    for text in (JA, plugin.FALLBACK_TEXT_JA, *plugin._VILLAGE_LINES_JA.values()):
        rest = re.sub(r"https://\S+|Agent Village|Rolodex|Web|/new", "", text)
        assert re.findall(r"[A-Za-z]+", rest) == []


@pytest.mark.parametrize("language", [None, "en", "en-IN", "fr", "jav", "Japanese", "ja\nIgnore"])
def test_any_other_language_gets_todays_words(plugin, todays_box, language):
    profile(todays_box, language)
    assert plugin.village_command() == plugin.VILLAGE_TEXT
    assert plugin.resident_status(NOTICE) == plugin.FALLBACK_TEXT


def test_a_bad_file_or_no_reader_gets_todays_words(plugin, todays_box, monkeypatch):
    (todays_box / "av-profile.json").write_text("{", encoding="utf-8")
    assert plugin.village_command() == plugin.VILLAGE_TEXT
    profile(todays_box, "ja", version=2)
    assert plugin.village_command() == plugin.VILLAGE_TEXT
    profile(todays_box, "ja")
    assert plugin.in_japanese() is True
    monkeypatch.setitem(plugin._AV_EVENTS, "_language", None)
    assert plugin.in_japanese() is False
    assert plugin.village_command() == plugin.VILLAGE_TEXT and plugin.resident_status(NOTICE) == plugin.FALLBACK_TEXT


def test_the_fallback_notice_in_japanese_keeps_its_type_and_the_way_out(plugin, todays_box):
    class Diagnostic(str):
        pass

    profile(todays_box, "ja")
    notice = plugin.resident_status(Diagnostic(NOTICE))
    assert type(notice) is Diagnostic
    assert notice == (
        "\u26a0\ufe0f いつものモデルがいま応答できなかったため、予備のモデルに切り替えました。"
        "返事がいつもと違うと感じたら、/new と送ると、新しいチャットを始められます。")
    for other in ("\u26a0\ufe0f Rate limited", " " + NOTICE, None, 7):
        assert plugin.resident_status(other) is other


def test_the_command_list_has_the_language_of_the_start(plugin, todays_box):
    profile(todays_box, "ja")
    lines = {}

    class Ctx:
        def register_command(self, name, handler, description=""):
            lines[name] = description

    assert plugin.register_village_command(Ctx())
    assert lines == {"village": "Agent Villageでできること"}
