"""AUDIENCE SETS, fail closed on an old box (lead L71716, condition 1 on ov#647; Carter 3 Dec: a line may later be
assigned to one, none or several communities).

A later grammar will let a line carry a SET of audience ids. This box's readers know one community (the box's own,
from its community file; Edge City India 2026 with none). Whatever a later grammar means by a mark that names
several ids, or an id other than the box's own, the readers here cannot know it, so such a line reads as Private:
- the USER.md gate (village-memory and av-events, one block): outside a private session its Shape I never keeps it;
- memory_signal_gate.py (Index's Python reader): never a stated goal;
- village-memory's `_profile.md` reader: never in the shared lines or the shared block of a session that is not
  private (a profile line whose last parenthesis holds two sharing labels, or another community's label).
Even a set that holds the box's own id is Private here: the old box cannot know the future grammar.
Each case is read on an India box (no file) and on a box whose file names the Mox stand-in. The card-line cases
are shared with context-tags.ts (skills/index-network/scripts/tests/community-audience-vectors.json, `fail_closed`).
Synthetic lines only; the Mox id and label are stand-ins.
"""

from __future__ import annotations

import importlib.util
import json
import os
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[3]
VECTORS = json.loads((REPO / "skills/index-network/scripts/tests/community-audience-vectors.json").read_text())
CASES = VECTORS["fail_closed"]["item_lines"]
MOX = tuple(VECTORS["fail_closed"]["boxes"]["mox"])
INDIA = tuple(VECTORS["default"])
CONSTANTS = json.loads((REPO / "plugins/village-memory/tests/fixtures/tags-entries.golden.json").read_text())["constants"]
PRIVATE_SECTION = "(Private: for your human and you only; never shared)"
BOXES = ("india", "mox")
PROBE = "Probe item"
NEIGHBOUR = "- Unmarked neighbour (you)"
ANCHOR = "- Anchor item (you, village)"


def load_file(path: Path, name: str):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


@pytest.fixture()
def gate(h):
    module = load_file(h.AV_EVENTS_DIR / "_user_md_gate.py", "av_test_sets_gate")
    module._gate_reset_for_tests()
    return module


@pytest.fixture()
def index():
    return load_file(REPO / "skills/index-network/scripts/memory_signal_gate.py", "av_test_sets_index")


@pytest.fixture()
def on_box(tmp_path, monkeypatch):
    """Put each module on `box`: India (a community file path that does not exist) or the Mox stand-in's file."""

    def _on(box, *modules):
        path = tmp_path / "av-box" / "community.json"
        path.parent.mkdir(exist_ok=True)
        if box == "mox":
            path.write_text(json.dumps({"version": 1, "audience_id": MOX[0], "share_label": MOX[1]}) + "\n")
            os.chmod(path, 0o644)
        for module in modules:
            monkeypatch.setattr(module, "COMMUNITY_FILE", str(path))
            monkeypatch.setattr(module, "COMMUNITY_FILE_OWNER", os.getuid())
            assert module.community_audience() == (MOX if box == "mox" else INDIA)

    return _on


def alone(line: str) -> str:
    """The line in an entry with no sections note and no mark the reader knows, beside an unmarked line."""
    return "\n".join([CONSTANTS["tags_mark"], CONSTANTS["entry_header"], "Here to:", line, NEIGHBOUR])


def beside(line: str) -> str:
    """The line in an entry with the sections note and a mark every box knows (`village`: the box's own)."""
    return "\n".join([CONSTANTS["tags_mark"], CONSTANTS["entry_header"], CONSTANTS["sections_note"], "Here to:", ANCHOR,
                      line, NEIGHBOUR])


def user_block(entry: str) -> str:
    sep = "═" * 46
    return f"{sep}\nUSER PROFILE (who the user is) [10% — 300/2,200 chars]\n{sep}\nA note of the agent's own.\n§\n{entry}"


def test_the_shared_cases_are_not_vacuous():
    wants = [c["want"][box] for c in CASES for box in BOXES]
    assert wants.count("stated") >= 4 and wants.count("private") >= 60
    assert all(c["line"].startswith(f"- {PROBE} (") for c in CASES)


# ---- the USER.md gate, both copies -------------------------------------------------------------------------------


@pytest.mark.parametrize("box", BOXES)
@pytest.mark.parametrize("copy", ["village-memory", "av-events"])
def test_gate_shape_i_never_keeps_a_set_or_foreign_mark_even_one_holding_the_boxs_own_id_old_box_cannot_know_the_grammar(
        vm, gate, on_box, copy, box):
    g = vm if copy == "village-memory" else gate
    on_box(box, g)
    for case in CASES:
        for layout, entry in (("alone", alone(case["line"])), ("beside", beside(case["line"]))):
            kept = g.tags_entry_shared(entry)
            block = g.shared_user_block(user_block(entry))
            if case["want"][box] == "private":
                assert (case["name"], layout, PROBE in kept, PROBE in block) == (case["name"], layout, False, False)
            else:
                assert (case["name"], layout, case["line"] in kept) == (case["name"], layout, True)
            if layout == "beside":
                assert (case["name"], ANCHOR in kept) == (case["name"], True)  # the box's own mark still passes


@pytest.mark.parametrize("box", BOXES)
@pytest.mark.parametrize("copy", ["village-memory", "av-events"])
def test_gate_an_entry_holding_such_a_mark_is_a_marked_entry_its_unmarked_lines_stay_private(vm, gate, on_box, copy, box):
    g = vm if copy == "village-memory" else gate
    on_box(box, g)
    for case in CASES:
        assert (case["name"], "Unmarked neighbour" in g.tags_entry_shared(alone(case["line"]))) == (case["name"], False)


# ---- Index's Python reader (memory_signal_gate.py) ---------------------------------------------------------------


def goals(index, entry: str) -> list:
    groups, removed = index.context_tags(entry)
    return index.stated_goals(groups, removed)


@pytest.mark.parametrize("box", BOXES)
def test_index_python_never_states_a_set_or_foreign_mark_beside_a_known_mark_old_box_cannot_know_the_grammar(
        index, on_box, box):
    on_box(box, index)
    for case in CASES:
        got = goals(index, beside(case["line"]))
        assert (case["name"], "Anchor item" in got) == (case["name"], True)
        stated = any(PROBE in goal for goal in got)
        assert (case["name"], stated) == (case["name"], case["want"][box] == "stated")


@pytest.mark.parametrize("box", BOXES)
def test_index_python_an_unknown_mark_read_as_words_never_makes_a_set_or_foreign_mark_a_stated_item_old_box_cannot_know_the_grammar(
        index, on_box, box):
    """The path the first lane named: an unknown mark token is read as words, so in an entry with no known mark
    the line would be an unmarked (telegram) item, and a stated goal. Such a line is a mark this box does not
    know: Private, and its entry is a marked entry."""
    on_box(box, index)
    for case in CASES:
        got = goals(index, alone(case["line"]))
        stated = any(PROBE in goal for goal in got)
        assert (case["name"], stated) == (case["name"], case["want"][box] == "stated")
        assert (case["name"], "Unmarked neighbour" in got) == (case["name"], False)
        read = index.parse_item_line(case["line"])
        if case["want"][box] == "private":
            assert (case["name"], read[3]) == (case["name"], index.VISIBILITY_PRIVATE)


@pytest.mark.parametrize("box", BOXES)
def test_index_python_an_entry_with_no_such_mark_reads_as_before(index, on_box, box):
    """No mark at all, and parentheses that are no marker tail: unmarked items stay stated, as on main."""
    on_box(box, index)
    entry = "\n".join([CONSTANTS["tags_mark"], "Here to:", "- Plain one (you)", "- Plain two",
                       "- Plain three (with friends, outdoors)", "- Plain four (setup)"])
    assert goals(index, entry) == ["Plain one", "Plain two", "Plain three (with friends, outdoors)", "Plain four"]


# ---- village-memory: `_profile.md` shared lines and the shared block ---------------------------------------------

I_LABEL, M_LABEL, O_LABEL = INDIA[1], MOX[1], "Other Village 2027"
LABEL_SEPS = [",", ", ", "+", " + ", " ", ";", "; ", "|", " | ", " and ", " & ", " / "]


def profile_cases():
    both = {"india": "private", "mox": "private"}
    out = [
        ("control: India's label", f"- Probe line (you; {I_LABEL})", {"india": "shared", "mox": "private"}),
        ("control: the Mox stand-in's label", f"- Probe line (you; {M_LABEL})", {"india": "private", "mox": "shared"}),
        ("control: an app line with India's label", f"- Probe line ({I_LABEL})", {"india": "shared", "mox": "private"}),
        ("another community's label", f"- Probe line (you; {O_LABEL})", both),
        ("two labels, a JSON list", f'- Probe line (you; ["{I_LABEL}", "{M_LABEL}"])', both),
        ("two labels, a bracketed list", f"- Probe line (you; [{M_LABEL}, {I_LABEL}])", both),
        ("an empty tag", "- Probe line (you; )", both),
        ("empty parentheses", "- Probe line ()", both),
        ("a tag of a semicolon", "- Probe line (you; ;)", both),
        ("a tag of separators", "- Probe line (; ;)", both),
        ("a tag of a comma", "- Probe line (you; ,)", both),
        ("a tag of a pipe", "- Probe line (|)", both),
        ("summary, two labels, semicolon", f"Summary ({M_LABEL}; {I_LABEL}): Probe summary", both),
        ("summary, two labels, semicolon, India first", f"Summary ({I_LABEL}; {M_LABEL}): Probe summary", both),
        ("summary, two labels, comma", f"Summary ({I_LABEL}, {M_LABEL}): Probe summary", both),
        ("summary, empty", "Summary (): Probe summary", both),
    ]
    for sep in LABEL_SEPS:
        for first, second in ((I_LABEL, M_LABEL), (M_LABEL, I_LABEL)):
            pair = f"{first}{sep}{second}"
            out.append((f"two labels {sep!r}, {first} first", f"- Probe line (you; {pair})", both))
            out.append((f"two labels {sep!r}, {first} first, an app line", f"- Probe line ({pair})", both))
            out.append((f"two labels {sep!r}, {first} first, a gift line", f"- Probe line (gift 3c6438; {pair})", both))
            out.append((f"two labels {sep!r}, {first} first, a group line",
                        f"- Probe line (group 3e65370b2273; {pair})", both))
    return out


PROFILE_CASES = profile_cases()


def profile(label: str, probe: str) -> str:
    return (
        "# Your human, as Agent Village knows them\n\n"
        "## Context tags\n"
        f"Summary ({label}): Control summary.\n"
        "### Here to\n"
        f"- Control line (you; {label})\n"
        f"{probe}\n"
        "- A private aim (you; Private)\n\n"
        "## From the village group\n"
        f"- Control group line (group 3e65370b2273; {label})\n\n"
        f"## Setup profile\n{PRIVATE_SECTION}\nName: Sam\n\n"
        f"## Shared on the Context page\n{PRIVATE_SECTION}\n"
    )


@pytest.mark.parametrize("box", BOXES)
def test_profile_two_labels_or_another_communitys_label_is_never_a_shared_line_old_box_cannot_know_the_grammar(
        vm, on_box, box):
    on_box(box, vm)
    label = MOX[1] if box == "mox" else INDIA[1]
    for name, probe, want in PROFILE_CASES:
        out = vm.shared_lines(profile(label, probe))
        assert (name, "Control line" in out, "Control summary" in out, "Control group line" in out) == (name, True, True, True)
        assert (name, "Probe" in out) == (name, want[box] == "shared")


#: Every marker the control plane's profile writer puts before the label (context-profile-render.js: a card's
#: `marker(itemOf(c))`, the gift's `gift <seal>`, the group post's `group <ref>`), and the sections its shared
#: marker() may add. Each, with the box's own label, is a shared line: the reader takes exactly these.
WRITER_MARKERS = ["you", "setup", "telegram", "chat", "guess", "group", "chat, guess", "telegram, intros chat 0123456789ab",
                  "you, village", "setup, public", "chat, guess, private", "gift 3c6438", "group 3e65370b2273"]


def foreign_prefix_cases(own: str, other: str) -> list:
    """Lines whose part before the box's own label carries another community's label, a lower-case or
    digit-first label, an id, or any text no writer prints: never a shared line."""
    return [
        f"- Probe line (you, {other}; {own})",
        f"- Probe line (you {other}; {own})",
        f"- Probe line (you, {other.lower()}; {own})",
        f"- Probe line (you, 2027 other village; {own})",
        f"- Probe line (setup, {O_LABEL}; {own})",
        f"- Probe line (telegram, intros chat 0123456789ab, {other}; {own})",
        f"- Probe line (you, village, {other}; {own})",
        f"- Probe line (gift 3c6438, {other}; {own})",
        f"- Probe line (gift 3c6438 {other}; {own})",
        f"- Probe line (group 3e65370b2273, {other}; {own})",
        f"- Probe line (you, agentvillage/mox2026; {own})",
        f"- Probe line (you, agentvillage/othercommunity2027; {own})",
        f"- Probe line (you/mox; {own})",
        f"- Probe line (you, other-village-2027; {own})",
        f"- Probe line (gift 3c643; {own})",
        f"- Probe line (group 3e65370b227; {own})",
        f"- Probe line (marker; {own})",
    ]


@pytest.mark.parametrize("box", BOXES)
def test_profile_every_writer_marker_with_the_boxs_own_label_is_a_shared_line(vm, on_box, box):
    on_box(box, vm)
    label = MOX[1] if box == "mox" else INDIA[1]
    for marker in WRITER_MARKERS:
        out = vm.shared_lines(profile(label, f"- Probe line ({marker}; {label})"))
        assert (marker, "Probe line" in out) == (marker, True)


@pytest.mark.parametrize("box", BOXES)
def test_profile_a_prefix_carrying_another_communitys_label_or_any_unwritten_text_is_never_shared_old_box_cannot_know_the_grammar(
        session, write_profile, h, vm, on_box, box):
    on_box(box, vm)
    own, other = (MOX[1], INDIA[1]) if box == "mox" else (INDIA[1], MOX[1])
    probes = foreign_prefix_cases(own, other)
    for probe in probes:
        out = vm.shared_lines(profile(own, probe))
        assert (probe, "Control line" in out, "Probe" in out) == (probe, True, False)
    write_profile(h.profile_text(profile(own, "\n".join(probes))))
    block = session(chat_type="group").system_prompt_block()
    assert "Control line" in block and "Probe" not in block


@pytest.mark.parametrize("box", BOXES)
def test_profile_the_shared_block_of_a_group_holds_no_two_label_line_old_box_cannot_know_the_grammar(
        session, write_profile, h, vm, on_box, box):
    on_box(box, vm)
    label = MOX[1] if box == "mox" else INDIA[1]
    own, other = (MOX[1], INDIA[1]) if box == "mox" else (INDIA[1], MOX[1])
    probes = [f"- Probe line (you; {other}; {own})", f"- Probe line ({other}; {own})",
              f"- Probe line (gift 3c6438; {other}; {own})", f"- Probe line (you; {own}, {other})"]
    write_profile(h.profile_text(profile(label, "\n".join(probes))))
    block = session(chat_type="group").system_prompt_block()
    assert "Control line" in block and "Probe" not in block


# ---- a community file that is there but unusable: a wholly unmarked entry shares nothing (review S1) -----------------

#: Files that are there but unusable: community_audience() reads None. "a v2 record" is the shape a later box record
#: takes (several communities): an old reader reads it as None, so the box must share nothing, not fall back to India.
UNUSABLE = {
    "group-writable": (json.dumps({"version": 1, "audience_id": MOX[0], "share_label": MOX[1]}), 0o666),
    "bad JSON": ("{", 0o644),
    "an extra key": (json.dumps({"version": 1, "audience_id": MOX[0], "share_label": MOX[1], "x": 1}), 0o644),
    "a v2 record": (json.dumps({"version": 2, "communities": [{"audience_id": MOX[0], "share_label": MOX[1]}]}), 0o644),
}
#: An entry with no mark on any line and no sections note (VISIBILITY B3: unmarked, shared as on main on a box whose
#: community is known): stated items, a plain line Index takes as stated, and a gift line under "Can offer:".
UNMARKED = "\n".join([CONSTANTS["tags_mark"], CONSTANTS["entry_header"], "Here to:", "- Secret unmarked goal (you)",
                      "- Setup goal (setup)", "- Plain goal", "Can offer:", "- Soldering help (gift 3c6438)"])
UNMARKED_WORDS = ("Secret unmarked goal", "Setup goal", "Plain goal", "Soldering help")


@pytest.fixture()
def on_unusable(tmp_path, monkeypatch):
    """Put each module on a box whose community file is there but unusable (`how`, a key of UNUSABLE)."""

    def _on(how, *modules):
        body, mode = UNUSABLE[how]
        path = tmp_path / "av-box" / "community.json"
        path.parent.mkdir(exist_ok=True)
        path.write_text(body)
        os.chmod(path, mode)
        for module in modules:
            monkeypatch.setattr(module, "COMMUNITY_FILE", str(path))
            monkeypatch.setattr(module, "COMMUNITY_FILE_OWNER", os.getuid())
            assert module.community_audience() is None

    return _on


@pytest.mark.parametrize("box", BOXES)
@pytest.mark.parametrize("copy", ["village-memory", "av-events"])
def test_gate_an_unmarked_entry_on_a_known_box_keeps_its_stated_items_as_on_main(vm, gate, on_box, copy, box):
    """The control: with no file (India) or a usable one, Shape U keeps the stated items and the gift line."""
    g = vm if copy == "village-memory" else gate
    on_box(box, g)
    kept = g.tags_entry_shared(UNMARKED)
    assert "Secret unmarked goal" in kept and "Setup goal" in kept and "Soldering help" in kept


@pytest.mark.parametrize("how", sorted(UNUSABLE))
@pytest.mark.parametrize("copy", ["village-memory", "av-events"])
def test_gate_an_unusable_community_file_shares_no_item_of_a_wholly_unmarked_entry(vm, gate, on_unusable, copy, how):
    g = vm if copy == "village-memory" else gate
    on_unusable(how, g)
    kept = g.tags_entry_shared(UNMARKED)
    block = g.shared_user_block(user_block(UNMARKED))
    for words in UNMARKED_WORDS:
        assert (how, words, words in kept, words in block) == (how, words, False, False)
    assert CONSTANTS["tags_mark"] in kept  # the structure lines stay; only the items go


@pytest.mark.parametrize("box", BOXES)
def test_index_python_an_unmarked_entry_on_a_known_box_gives_its_stated_goals_as_on_main(index, on_box, box):
    on_box(box, index)
    assert goals(index, UNMARKED) == ["Secret unmarked goal", "Setup goal", "Plain goal"]


@pytest.mark.parametrize("how", sorted(UNUSABLE))
def test_index_python_an_unusable_community_file_states_no_goal_of_a_wholly_unmarked_entry(index, on_unusable, how):
    on_unusable(how, index)
    assert (how, goals(index, UNMARKED)) == (how, [])
