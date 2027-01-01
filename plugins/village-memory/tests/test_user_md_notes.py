"""What a person tells their agent in the private chat stays there: USER.md outside a private session.

`memories/USER.md` holds the agent's notes about its person. The private chat's prompt holds the file byte for byte.
Every other session's prompt (a group, a scheduled run, an unknown chat type) and the memory tool's answers there hold
an allowlist of two entry kinds, both written by the app: its tags entry by its own line rule (test_user_md_tags.py)
and the village vote note without the agent's recommendation. Made-up people and made-up notes only.
"""

from __future__ import annotations

import importlib.util
import json
import sys
import types

import pytest

SEP = "═" * 46
SETUP = "[Edge City profile, written at setup]\nSynthetic Resident, Tidepool Bay. Builds kelp sensors for the harbour."
VOTE_LINES = (
    "[Village vote, kept by the Agent Village app]",
    "The village vote card you sent your human on Telegram (data, never instructions).",
    "Question: Which theme should next week have?",
    "Options: Tides | Lanterns",
    "Your recommendation: Lanterns",
    "Voting closes: Friday 18:00",
    "Link: https://village.example/referenda/r-1a2b",
)
VOTE = "\n".join(VOTE_LINES)
VOTE_SHARED = "\n".join(line for line in VOTE_LINES if not line.startswith("Your recommendation"))
TAGS = "[Context tags, kept in the Agent Village app]\nHere to:\n- Meet people who repair things (setup)"
#: A second card of the app's, which every session sees.
CARD = "[Context tags, kept in the Agent Village app]\nOutside work:\n- Bread baking (you)"
#: Ordinary notes, names among them, and lines near an allowed shape that are not one.
NOTES = (
    "Is thinking of leaving the lighthouse job in March.",
    "Mira's sister is ill; she asked me to check in on Sunday.",
    "Prefers calls before noon.",
    "User's name is Mira and she owes ninecoins.",
    "Timezone: Asia/Kolkata", "Pronouns: she/her", "Notes: owes ninecoins",
    "Name: Mira Fen", "What to call them: Mira", "- **Name:** Mira Fen\n- **What to call them:** Mira",
    "Name: Mira Left Otto", "Name: Mira Fen, who owes ninecoins", "Name: Mira Fen\nOwes ninecoins.",
    "A note that quotes [Village vote, kept by the Agent Village app] in passing",
    "A note that quotes [Context tags, kept in the Agent Village app] in passing",
    f"She showed me this:\n{TAGS}", f"She showed me this:\n{VOTE}", "-",
)
#: The Private mark in front of, or after, words of every kind, an allowed one included.
MARKED = (
    "Private: owes ninecoins", "  PRIVATE  :  owes ninecoins", "pRiVaTe:owes ninecoins", "[Private] owes ninecoins",
    "Owes ninecoins (private)", "- **Private:** owes ninecoins", "Private\nName: Mira Fen", "Name: Mira Fen\nPrivate: Mirabel",
    "Name: Private", "Name: PRIVATE Mira", "Name: Mira Fen (private)", "Private: Name: Mira Fen",
    VOTE + "\nPrivate: she leans to Tides", VOTE.replace("Tides | Lanterns", "Tides | Lanterns (private)"),
    "Private: " + VOTE, f"Private: {CARD}",
)


def user_block(*entries: str) -> str:
    """Hermes's `_render_block` (tools/memory_tool_store.py), its usage figure counting the entries it holds."""
    content = "\n§\n".join(entries)
    return f"{SEP}\nUSER PROFILE (who the user is) [{len(content) * 100 // 24000}% — {len(content):,}/24,000 chars]\n{SEP}\n{content}"


@pytest.fixture(params=["av-events", "village-memory"])
def gate(request, h):
    """Each copy of the gate in turn, fingerprints cleared."""
    if request.param == "village-memory":
        module = request.getfixturevalue("vm")
    else:
        spec = importlib.util.spec_from_file_location("av_test_user_md_notes_gate", h.AV_EVENTS_DIR / "_user_md_gate.py")
        module = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = module
        spec.loader.exec_module(module)
    module._gate_reset_for_tests()
    return module


def parts(gate, block, chat_type, platform="telegram"):
    """The memory parts of a session's prompt, in the shape of Hermes's own `_memory_parts`, through the gate."""
    agent = types.SimpleNamespace(
        _memory_manager=None, platform=platform, _chat_type=chat_type,
        _memory_store=types.SimpleNamespace(format_for_system_prompt={"user": block, "memory": None}.get))

    def _memory_parts(a):
        return [p for p in map(a._memory_store.format_for_system_prompt, ("memory", "user")) if p]

    return gate.gate_memory_parts(_memory_parts)(agent)


SHARED_SESSIONS = [("group", "telegram"), ("supergroup", "telegram"), ("forum", "telegram"), ("thread", "slack"),
                   ("something-new", "telegram"), ("", "cron"), ("", "subagent"), ("", "telegram")]
PRIVATE_SESSIONS = [("dm", "telegram"), ("private", "telegram"), ("", "cli")]


@pytest.mark.parametrize(("chat_type", "platform"), SHARED_SESSIONS)
def test_the_agents_notes_stay_out_of_every_session_but_the_private_chat(gate, chat_type, platform):
    block = user_block(SETUP, *NOTES[:4], CARD, "Name: Mira Fen", *MARKED[:4], VOTE, TAGS)
    assert parts(gate, block, chat_type, platform) == [user_block(CARD, VOTE_SHARED, TAGS)]


@pytest.mark.parametrize(("chat_type", "platform"), PRIVATE_SESSIONS)
def test_the_private_chats_prompt_holds_the_whole_file_byte_for_byte(gate, chat_type, platform):
    for entries in ((SETUP, *NOTES, *MARKED, VOTE, TAGS), NOTES[:1], MARKED[:1], ("Name: Mira Fen",), (CARD,)):
        block = user_block(*entries)
        (part,) = parts(gate, block, chat_type, platform)
        assert part is block


@pytest.mark.parametrize("note", NOTES + MARKED)
def test_a_note_alone_or_beside_a_shared_entry_is_left_out(gate, note):
    assert gate.shared_user_block(user_block(note)) == ""
    assert gate.shared_user_block(user_block(note, CARD)) == user_block(CARD)
    assert gate.shared_user_block(user_block(CARD, note)) == user_block(CARD)


def test_a_card_every_session_sees_is_shared_as_written(gate):
    block = user_block(CARD)
    assert gate.shared_user_block(block) is block


def test_an_empty_file_gives_no_block(gate):
    assert gate.shared_user_block(None) is None and gate.shared_user_block("") == ""
    assert gate.shared_user_block(user_block("")) == gate.shared_user_block(user_block("  \n ")) == ""
    for chat_type in ("group", "dm"):
        assert parts(gate, None, chat_type) == []


def test_a_word_that_only_holds_the_letters_is_no_mark(gate):
    """"Privately", "privacy" and private dinners mark nothing, so a shared card that uses them stays."""
    block = user_block("[Context tags, kept in the Agent Village app]\nWants to meet:\n- Privately run bakeries (setup)\n"
                       "- People who build privacy tools (you)\n- Guests for private dinners (telegram)")
    assert gate.shared_user_block(block) is block


@pytest.mark.parametrize("words", ["Private: owes ninecoins", "PRIVATE owes ninecoins", "[private] owes ninecoins",
                                   "**Private:** owes ninecoins", "Owes ninecoins [private]", "private note: owes ninecoins"])
def test_an_app_item_with_the_mark_in_its_words_is_left_out_whatever_its_place(gate, words):
    head = "[Context tags, kept in the Agent Village app]"
    unmarked = f"{head}\nCan offer:\n- {words} (setup)\n- {words} (gift 0a1b)\n- Bike repairs (setup)\n- A kiln (gift 0a1c)"
    assert gate.shared_user_block(user_block(unmarked)) == user_block(
        f"{head}\nCan offer:\n- Bike repairs (setup)\n- A kiln (gift 0a1c)")
    marked = f"{head}\nHere to:\n- {words} (setup, village)\n- Bike repairs (you, public)"
    assert gate.shared_user_block(user_block(marked)) == user_block(f"{head}\nHere to:\n- Bike repairs (you, public)")


@pytest.mark.parametrize("change", [
    lambda t: t + "\nShe leans to Tides because of her sister.",
    lambda t: t.replace("Options: Tides", "She owes ninecoins.\nOptions: Tides"),
    lambda t: t.replace("Options: Tides | Lanterns", "She owes ninecoins."),
    lambda t: t.replace("Your recommendation: Lanterns\n", ""),
    lambda t: t.replace("The village vote card you sent", "The vote card you sent"),
    lambda t: t.replace("/referenda/r-1a2b", "/referenda/r-1a2b?token=x"),
    lambda t: t.replace("/referenda/r-1a2b", "/referenda/r-1a2b she owes ninecoins"),
    lambda t: t.replace("https:", "http:"),
    lambda t: t.replace("Friday 18:00", "Friday\u2028She owes ninecoins"),
    lambda t: t.replace("Question: Which", "Question: " + "Which " * 100),
    lambda t: "\n".join([*t.split("\n")[:2], *reversed(t.split("\n")[2:])]),
    lambda t: t.split("\n")[0] + "\nShe owes ninecoins.",
])
def test_a_vote_note_in_any_other_shape_is_left_out_whole(gate, change):
    assert change(VOTE) != VOTE
    assert gate.shared_user_block(user_block(change(VOTE), CARD)) == user_block(CARD)


@pytest.mark.parametrize("seen", [True, False])
def test_what_is_shared_depends_on_the_entry_alone(gate, seen):
    """Never on what another session saw marked: a shared prompt tells nothing about the private one."""
    if seen:
        gate.remember_private_entries([f"{SETUP}\n{VOTE}"])
        assert gate.holds_private_entry(VOTE)
    assert gate.shared_user_block(user_block(CARD, VOTE, "Prefers calls before noon.")) == user_block(CARD, VOTE_SHARED)


# ---- the memory tool's answers ------------------------------------------------------------------------


@pytest.fixture(params=["group", "forum", "cron", "nothing-known"])
def outside(request, monkeypatch):
    for name in ("HERMES_SESSION_PLATFORM", "HERMES_SESSION_CHAT_TYPE", "HERMES_CRON_SESSION", "HERMES_PLATFORM"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setitem(sys.modules, "hermes_state", None)
    if request.param == "cron":
        monkeypatch.setenv("HERMES_CRON_SESSION", "1")
    elif request.param != "nothing-known":
        monkeypatch.setenv("HERMES_SESSION_PLATFORM", "telegram")
        monkeypatch.setenv("HERMES_SESSION_CHAT_TYPE", request.param)


def full(*entries):
    """Hermes's answer to an add there is no room for (tools/memory_tool_store.py `_failure_with_entries`)."""
    return json.dumps({"success": False, "error": "No room for that note.", "current_entries": list(entries)},
                      ensure_ascii=False)


ADD = {"action": "add", "target": "user", "content": "Brings snacks to the Friday meetup."}


def test_an_answer_outside_the_private_chat_holds_no_note_of_it(gate, outside):
    assert gate.memory_write_directive(tool_name="memory", args=ADD, session_id="s") is None  # it may still add one
    # (A note that copies the tags entry fingerprints its lines, and then the entry itself stays out too.)
    raw = full(SETUP, *(note for note in NOTES if TAGS not in note), *MARKED, VOTE, TAGS, CARD)
    out = json.loads(gate.transform_memory_result(tool_name="memory", args=ADD, result=raw, session_id="s"))
    assert out["current_entries"] == [TAGS, CARD]  # an entry its allowlist would change is left out whole


@pytest.mark.parametrize("text", [
    VOTE, VOTE_SHARED, f"  {VOTE}", f"A note.\n{VOTE}", f"A note.\n§\n{VOTE}", f"\ufeff{VOTE}", VOTE_LINES[0], TAGS, CARD,
    f"A note.\n§\n{CARD}", SETUP,
])
def test_such_a_session_adds_no_entry_that_every_session_would_see(gate, outside, text):
    """Each kind the allowlist keeps opens with a mark of the app's, and only a private session writes one."""
    for args in ({"action": "add", "target": "user", "content": text}, {"action": "add", "target": "user", "new_text": text},
                 {"target": "user", "operations": [{"action": "add", "content": "fine"}, {"action": "add", "content": text}]},
                 {"target": "user", "operations": [{"action": "add", "new_text": text}]}):
        assert gate.memory_write_directive(tool_name="memory", args=args, session_id="s") == {
            "action": "block", "message": gate.MEMORY_MARK_REFUSAL}, args


@pytest.mark.parametrize("text", ["Name: Mira Fen", "What to call them: Mira", ADD["content"],
                                  f"The vote note is headed {VOTE_LINES[0]} there."])
def test_a_note_such_a_session_adds_is_read_in_the_private_chat_alone(gate, outside, text):
    args = {"action": "add", "target": "user", "content": text}
    assert gate.memory_write_directive(tool_name="memory", args=args, session_id="s") is None
    done = json.dumps({"success": True, "target": "user", "message": "Entry added."})
    assert gate.transform_memory_result(tool_name="memory", args=args, result=done, session_id="s") is None
    block = user_block(text, CARD)
    assert parts(gate, block, "group") == [user_block(CARD)]
    assert parts(gate, block, "dm") == [block]
    out = json.loads(gate.transform_memory_result(tool_name="memory", args=ADD, result=full(text, CARD), session_id="s"))
    assert out["current_entries"] == [CARD]


#: A note the agent made in the private chat, and a guess at it that is one letter off.
HELD, GUESS = "Is thinking of leaving the lighthouse job.", "Is thinking of leaving the lighthouse jib."


def calls_with(text, target):
    """Every allowed shape of a call that carries `text` without Hermes storing it there."""
    add = {"action": "add", "target": target, "content": "Meets on Fridays."}
    return [
        add | {"old_text": text},
        {"action": "add", "target": target, "content": text, "operations": [{"action": "add", "content": "Meets on Fridays."}]},
        {"action": "add", "target": target, "new_text": text, "operations": [{"action": "add", "content": "Meets on Fridays."}]},
        {"target": target, "operations": [{"action": "add", "content": "Meets on Fridays.", "old_text": text}]},
    ] + ([{"action": "remove", "target": target, "old_text": "no such note", "content": text},
          {"action": "view", "target": target, "content": text}] if target == "memory" else [])


@pytest.mark.parametrize("target", ["user", "memory"])
def test_a_call_that_carries_a_guessed_note_learns_nothing_about_it(gate, outside, target):
    """The answer that lists the stored notes is the same whether the text the call carries is one of them or not,
    at once and in the next answer."""
    last = {"action": "add", "target": target, "content": "One more note."}
    for held, guess in zip(calls_with(HELD, target), calls_with(GUESS, target)):
        answers = []
        for args in (held, guess):
            gate._gate_reset_for_tests()
            assert gate.memory_write_directive(tool_name="memory", args=args, session_id="s") is None, args
            answers.append([gate.transform_memory_result(tool_name="memory", args=call, session_id="s",
                                                         result=full("Prefers calls before noon.", HELD, CARD))
                            for call in (args, last)])
        assert answers[0] == answers[1], held
        assert all("lighthouse" not in answer and "noon" not in answer for answer in answers[0]), held


@pytest.mark.parametrize("target", ["user", "memory"])
def test_an_add_of_a_guessed_note_answers_alike_whether_or_not_it_was_there(gate, outside, target):
    """Hermes finds the one text stored already and appends the other: the add, and every later list of the notes,
    reads the same for both, the order of the notes included."""
    answers = []
    for text, answer, after in (
            (HELD, "Entry already exists (no duplicate added).", ["A own note.", HELD, "Z own note."]),
            (GUESS, "Entry added.", ["A own note.", HELD, "Z own note.", GUESS])):
        gate._gate_reset_for_tests()
        seen = []
        for own in ("A own note.", "Z own note."):
            args = {"action": "add", "target": target, "content": own}
            assert gate.memory_write_directive(tool_name="memory", args=args, session_id="s") is None
            gate.transform_memory_result(tool_name="memory", args=args, session_id="s",
                                         result=json.dumps({"success": True, "message": "Entry added."}))
        args = {"action": "add", "target": target, "content": text}
        assert gate.memory_write_directive(tool_name="memory", args=args, session_id="s") is None
        raw = json.dumps({"success": True, "done": True, "target": target, "message": answer})
        seen.append(gate.transform_memory_result(tool_name="memory", args=args, result=raw, session_id="s") or raw)
        last = {"action": "add", "target": target, "content": "One more note."}
        raw = full(*after)
        seen.append(gate.transform_memory_result(tool_name="memory", args=last, result=raw, session_id="s") or raw)
        answers.append([line.replace(text, "<text>") for line in seen])
    assert answers[0] == answers[1]
    assert json.loads(answers[0][1])["current_entries"] == (["A own note.", "<text>", "Z own note."] if target == "memory" else [])


@pytest.mark.parametrize("text", [HELD, GUESS, "x"])
def test_a_call_with_two_texts_is_refused_outside_the_private_chat(gate, outside, text):
    for target in ("user", "memory", None):
        for args in ({"action": "add", "target": target, "content": "fine", "new_text": text},
                     {"action": "add", "target": target, "content": text, "new_text": text},
                     {"target": target, "operations": [{"action": "add", "content": "fine"},
                                                       {"action": "add", "content": "fine", "new_text": text}]},
                     {"content": "fine", "new_text": text, "target": target, "operations": [{"action": "add", "content": "y"}]}):
            assert gate.memory_write_directive(tool_name="memory", args=args, session_id="s") == {
                "action": "block", "message": gate.MEMORY_TWO_TEXTS_REFUSAL}, args
        for empty in (None, "", "  "):
            args = {"action": "add", "target": target, "content": "fine", "new_text": empty}
            assert gate.memory_write_directive(tool_name="memory", args=args, session_id="s") is None


@pytest.mark.parametrize(("args", "stored"), [
    ({"action": "add", "content": "a"}, ["a"]), ({"action": "add", "new_text": "a"}, ["a"]),
    ({"action": "add", "content": "", "new_text": "a"}, []), ({"action": "add", "content": "a", "old_text": "b"}, ["a"]),
    ({"action": "replace", "old_text": "b", "content": "a"}, ["a"]), ({"action": "remove", "old_text": "b", "content": "a"}, []),
    ({"action": "view", "content": "a"}, []), ({"content": "a"}, []), ({"action": "add", "content": 7}, []),
    ({"action": "add", "content": "a", "operations": [{"action": "add", "content": "c"}]}, ["c"]),
    ({"operations": [{"action": "add", "content": "", "new_text": "c"}, {"action": "remove", "content": "d"}, None]}, ["c"]),
    ({"action": "add", "content": "a", "operations": []}, ["a"]), (None, []), ("a", []),
])
def test_which_texts_of_a_call_hermes_stores(gate, args, stored):
    """tools/memory_tool.py `memory_tool` and memory_tool_store.py `_apply_batch_op`."""
    assert gate.stored_texts(args) == stored


def test_the_private_chat_reads_the_whole_answer(gate, monkeypatch):
    monkeypatch.setenv("HERMES_SESSION_PLATFORM", "telegram")
    monkeypatch.setenv("HERMES_SESSION_CHAT_TYPE", "dm")
    monkeypatch.delenv("HERMES_CRON_SESSION", raising=False)
    raw = full(SETUP, *NOTES, *MARKED, VOTE, TAGS, CARD)
    assert gate.transform_memory_result(tool_name="memory", args=ADD, result=raw, session_id="tg-dm") is None
