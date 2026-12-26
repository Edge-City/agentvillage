"""COMMUNITY AUDIENCE (v3 O2a; hosting spec v8 8.0 item 10): which community a box's shared lines go to.

The control plane's community record names an audience id and its sharing label. A v3 box image's root supervisor
writes them to a root-owned file before Hermes starts (box-image/supervisor.py `write_community`), so the agent
cannot change them the way it can change `.env`. The readers here are `community_audience()` in the USER.md gate
block (both copies) and in memory_signal_gate.py.
- No file (every Railway box): Edge City India 2026, byte for byte as before. The constants are the very objects
  the readers use.
- A Mox file: the profile's `(...; Mox 2026)` lines and the tags entry's `agentvillage/mox2026` marks are shared,
  India's are not, and the prompt names Mox.
- A file that is there but unusable (wrong owner, writable by others, a link, misshapen): nothing is shared.
Synthetic fixtures only.
"""

from __future__ import annotations

import ast
import importlib.util
import json
import os
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[3]
VECTORS = json.loads((REPO / "skills/index-network/scripts/tests/community-audience-vectors.json").read_text())
INDIA = ("agentvillage/edgecityindia2026", "Edge City India 2026")
MOX = ("agentvillage/mox2026", "Mox 2026")
COPIES = ("plugins/village-memory/__init__.py", "plugins/av-events/_user_md_gate.py",
          "skills/index-network/scripts/memory_signal_gate.py")
PRIVATE_SECTION = "(Private: for your human and you only; never shared)"


def profile(label: str, other: str) -> str:
    """A tagged `_profile.md` body: lines for `label`, one for `other`, Private lines."""
    return (
        "# Your human, as Agent Village knows them\n\n"
        "## Context tags\n"
        f"Summary ({label}): Builds kelp sensors.\n"
        "### Here to\n"
        f"- Meet harbour engineers (you; {label})\n"
        f"- A line for another community (you; {other})\n"
        "- A private aim (you; Private)\n"
        "### Can offer\n"
        f"- Soldering help (gift 3c6438; {label})\n\n"
        "## From the village group\n"
        f"- I can lend a kayak (group 3e65370b2273; {label})\n\n"
        f"## Setup profile\n{PRIVATE_SECTION}\nName: Sam\n\n"
        f"## Shared on the Context page\n{PRIVATE_SECTION}\n- Source line (you; {label})\n"
    )


def tags_entry(constants: dict, *items: str) -> str:
    return "\n".join([constants["tags_mark"], constants["entry_header"], constants["sections_note"], "Here to:", *items])


def load_file(path: Path, name: str):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


@pytest.fixture()
def gate(h):
    module = load_file(h.AV_EVENTS_DIR / "_user_md_gate.py", "av_test_community_gate")
    module._gate_reset_for_tests()
    return module


@pytest.fixture()
def index():
    return load_file(REPO / "skills/index-network/scripts/memory_signal_gate.py", "av_test_community_index")


@pytest.fixture()
def place(tmp_path, monkeypatch):
    """Point each module's reader at a file of the test's own (owned by this user, as root owns the real one)."""

    def _place(modules, body=None, *, mode=0o644):
        path = tmp_path / "av-box" / "community.json"
        path.parent.mkdir(exist_ok=True)
        if body is not None:
            path.write_bytes(body.encode("utf-8") if isinstance(body, str) else body)
            os.chmod(path, mode)
        for module in modules:
            monkeypatch.setattr(module, "COMMUNITY_FILE", str(path))
            monkeypatch.setattr(module, "COMMUNITY_FILE_OWNER", os.getuid())
        return path

    return _place


def record(audience=MOX):
    return json.dumps({"version": 1, "audience_id": audience[0], "share_label": audience[1]}) + "\n"


# ---- unset: Edge City India 2026, unchanged -------------------------------------------------------------


def test_the_real_path_is_fixed_and_root_owned_and_absent_here(vm, gate, index):
    for module in (vm, gate, index):
        assert module.COMMUNITY_FILE == "/opt/av-box/community.json"
        assert module.COMMUNITY_FILE_OWNER == 0
        assert module.DEFAULT_AUDIENCE == INDIA
    assert not Path("/opt/av-box/community.json").exists()
    assert vm.community_audience() == gate.community_audience() == index.community_audience() == INDIA


def test_unset_gives_the_very_constants_of_today(vm, gate):
    assert vm.SHARED_LABEL == INDIA[1]
    assert vm.shared_patterns(INDIA) == (vm.SHARED_LINE_RE, vm.SHARED_SUMMARY_RE)
    assert vm.shared_patterns(INDIA)[0] is vm.SHARED_LINE_RE
    assert vm.for_audience(vm.SHARED_NOTE, INDIA) is vm.SHARED_NOTE
    assert vm.for_audience(vm.SHARE_RULE, INDIA) is vm.SHARE_RULE
    for g in (vm, gate):
        assert g.tags_shared_item(INDIA) is g.TAGS_SHARED_ITEM


def test_unset_shares_india_lines_only(vm):
    out = vm.shared_lines(profile(INDIA[1], MOX[1]))
    assert "Meet harbour engineers (you; Edge City India 2026)" in out
    assert "Summary (Edge City India 2026): Builds kelp sensors." in out
    assert "Mox" not in out and "private aim" not in out and "Source line" not in out


# ---- a Mox file ---------------------------------------------------------------------------------------


def test_a_mox_file_shares_mox_lines_and_never_indias(vm, place):
    place([vm], record())
    assert vm.community_audience() == MOX
    out = vm.shared_lines(profile(MOX[1], INDIA[1]))
    assert out == (
        "## Context tags\n"
        "Summary (Mox 2026): Builds kelp sensors.\n"
        "### Here to\n"
        "- Meet harbour engineers (you; Mox 2026)\n"
        "### Can offer\n"
        "- Soldering help (gift 3c6438; Mox 2026)\n\n"
        "## From the village group\n"
        "- I can lend a kayak (group 3e65370b2273; Mox 2026)"
    )


def test_a_mox_label_is_matched_as_words_not_as_a_pattern(vm, place):
    place([vm], record((MOX[0], "Mox S.F. 2026")))
    out = vm.shared_lines(profile("Mox S.F. 2026", "Mox SxFx 2026"))
    assert "(you; Mox S.F. 2026)" in out and "SxFx" not in out


@pytest.mark.parametrize("chat_type", ["group", "dm"])
def test_a_mox_box_prompt_names_mox_and_never_india(session, write_profile, h, place, vm, chat_type):
    body = profile(MOX[1], INDIA[1])
    write_profile(h.profile_text(body))
    place([vm], record())
    block = session(chat_type=chat_type).system_prompt_block()
    assert "Meet harbour engineers (you; Mox 2026)" in block
    assert "Edge City India 2026" not in block.replace("A line for another community (you; Edge City India 2026)", "")
    assert "agentvillage/edgecityindia2026" not in block
    assert "agentvillage/mox2026" in block
    if chat_type == "group":
        assert "only the lines they share with Mox 2026" in block and "A line for another" not in block
    else:
        assert "uses only lines tagged Mox 2026" in block


def test_the_india_prompt_is_unchanged_byte_for_byte(session, write_profile, h, vm):
    write_profile(h.profile_text(profile(INDIA[1], MOX[1])))
    block = session(chat_type="group").system_prompt_block()
    assert f" {vm.SHARED_NOTE}\n\n" in block


@pytest.mark.parametrize("which", ["av-events", "village-memory"])
def test_a_mox_box_tags_entry_keeps_mox_marks_and_drops_indias(vm, gate, place, which):
    g = gate if which == "av-events" else vm
    constants = json.loads((REPO / "plugins/village-memory/tests/fixtures/tags-entries.golden.json").read_text())["constants"]
    entry = tags_entry(constants, "- Kelp sensors (you, agentvillage/mox2026)", "- Tide tables (you, village)",
                       "- Goa beaches (you, agentvillage/edgecityindia2026)", "- Quiet aim (you, private)")
    india = g.tags_entry_shared(entry)
    assert "Goa beaches" in india and "Tide tables" in india and "Kelp sensors" not in india
    place([g], record())
    mox = g.tags_entry_shared(entry)
    assert "Kelp sensors" in mox and "Tide tables" in mox and "Goa beaches" not in mox and "Quiet aim" not in mox


# ---- unusable: nothing is shared --------------------------------------------------------------------------


def unusable(path: Path, how: str, place, modules):
    if how == "group-writable":
        return place(modules, record(), mode=0o664)
    if how == "someone else's":
        place(modules, record())
        for module in modules:
            module.COMMUNITY_FILE_OWNER = os.getuid() + 1
        return path
    if how == "a link":
        real = path.parent.parent / "elsewhere.json"
        real.write_text(record())
        place(modules, None)
        path.symlink_to(real)
        return path
    if how == "a directory":
        place(modules, None)
        path.mkdir()
        return path
    if how == "unreadable":
        return place(modules, record(), mode=0o000)
    return place(modules, how)


HOW = ["group-writable", "someone else's", "a link", "a directory", "unreadable", "{}", record(("agentvillage/private", "Mox")),
       record((MOX[0], "Private"))]


@pytest.mark.parametrize("how", HOW)
def test_an_unusable_file_shares_nothing(vm, gate, index, place, tmp_path, session, write_profile, h, how):
    if how == "unreadable" and os.geteuid() == 0:
        pytest.skip("root reads a 0000 file")
    path = tmp_path / "av-box" / "community.json"
    unusable(path, how, place, [vm, gate, index])
    assert vm.community_audience() is None and gate.community_audience() is None and index.community_audience() is None
    assert vm.shared_lines(profile(INDIA[1], MOX[1])) == "" and vm.shared_lines(profile(MOX[1], INDIA[1])) == ""
    write_profile(h.profile_text(profile(INDIA[1], MOX[1])))
    assert session(chat_type="group").system_prompt_block() == ""
    dm = session(chat_type="dm").system_prompt_block()
    assert "Meet harbour engineers" in dm and "uses only lines tagged" not in dm  # the owner's own view; no rule
    for g in (vm, gate):
        constants = json.loads((REPO / "plugins/village-memory/tests/fixtures/tags-entries.golden.json").read_text())["constants"]
        assert "Tide" not in g.tags_entry_shared(tags_entry(constants, "- Tide tables (you, village)"))


# ---- one reader, three copies, the shared cases ---------------------------------------------------------------

NAMES = ("COMMUNITY_FILE", "COMMUNITY_FILE_OWNER", "DEFAULT_AUDIENCE", "AUDIENCE_ID_SHAPE", "SHARE_LABEL_SHAPE")


def segments(path: str) -> dict:
    text = (REPO / path).read_text()
    found = {}
    for node in ast.parse(text).body:
        if isinstance(node, ast.FunctionDef) and node.name == "community_audience":
            found["def"] = ast.get_source_segment(text, node)
        elif isinstance(node, ast.Assign) and getattr(node.targets[0], "id", None) in NAMES:
            found[node.targets[0].id] = ast.get_source_segment(text, node)
    assert set(found) == {"def", *NAMES}, path
    return found


def test_the_three_copies_are_one_code():
    first = segments(COPIES[0])
    for path in COPIES[1:]:
        assert segments(path) == first, path


@pytest.mark.parametrize("path", COPIES)
def test_each_copy_gives_the_shared_cases(path, tmp_path):
    import re

    space = {"re": re}
    seg = segments(path)
    exec("\n".join(seg[name] for name in NAMES) + "\n" + seg["def"], space)  # noqa: S102 - the repo's own source
    space["COMMUNITY_FILE_OWNER"] = os.getuid()
    for n, case in enumerate(VECTORS["cases"]):
        file = tmp_path / f"c{n}.json"
        if case["body"] is not None:
            file.write_bytes((case["body"] + " " * case.get("pad", 0)).encode("utf-8"))
            os.chmod(file, 0o644)
        space["COMMUNITY_FILE"] = str(file)
        want = tuple(VECTORS["default"]) if case["want"] == "default" else (tuple(case["want"]) if case["want"] else None)
        assert (case["name"], space["community_audience"]()) == (case["name"], want)


# ---- Index's Python reader (memory_signal_gate.py) on the same box ---------------------------------------------

ENTRY = ("[Context tags, kept in the Agent Village app]\nHere to:\n- Kelp sensors (you, agentvillage/mox2026)\n"
         "- Tide tables (you, village)\n- Goa beaches (you, agentvillage/edgecityindia2026)\n- Quiet aim (you, private)\n")


def goals(index) -> list:
    groups, removed = index.context_tags(ENTRY)
    return index.stated_goals(groups, removed)


def test_index_unset_reads_as_today(index):
    assert index.box_marks(index.box_audience_id()) is index.MARK_VISIBILITY
    assert index.box_item_line(index.box_audience_id()) is index.ITEM_LINE
    assert index.parse_item_line("- Kelp sensors (you, agentvillage/mox2026)")[2:] == (None, index.VISIBILITY_PRIVATE)
    assert goals(index) == ["Tide tables", "Goa beaches"]


def test_index_on_a_mox_box_takes_mox_marks_and_never_indias(index, place):
    place([index], record())
    assert index.parse_item_line("- Kelp sensors (you, agentvillage/mox2026)") == (
        "Kelp sensors", "you", "agentvillage/mox2026", "agentvillage/mox2026")
    assert index.parse_item_line("- Tide tables (you, public)")[3] == "agentvillage/mox2026"
    assert index.parse_item_line("- Goa beaches (you, agentvillage/edgecityindia2026)")[2:] == (None, index.VISIBILITY_PRIVATE)
    assert index.mark_visibility("village", False) == "agentvillage/mox2026"
    assert goals(index) == ["Kelp sensors", "Tide tables"]


def test_index_with_an_unusable_file_takes_no_marked_item(index, place):
    place([index], "{}")
    assert index.box_audience_id() is None
    assert index.parse_item_line("- Tide tables (you, village)")[3] == index.VISIBILITY_PRIVATE
    assert goals(index) == []
