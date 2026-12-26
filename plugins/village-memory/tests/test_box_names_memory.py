"""village-memory names the box's community where the model reads where its human shared things: the profile block's
note and both tools' descriptions. The name is the one the installer recorded (`--community-name`), read through
av-events' reader (`plugins/av-events/_box_names.py`); absent or refused, today's words. "the Agent Village control
plane" names the operator that keeps the profile and stays.
"""

from __future__ import annotations

import json

COMMUNITY = "Harbor Commons"


def write_status(home, **fields):
    (home / "av-events").mkdir(exist_ok=True)
    (home / "av-events" / "install-status.json").write_text(json.dumps({"version": 1, **fields}), encoding="utf-8")


def test_no_name_is_todays_words(vm, provider, write_profile):
    write_profile()
    block = provider.system_prompt_block()
    assert vm.BLOCK_NOTE in block
    assert vm.BLOCK_NOTE.startswith("What your human shared in Agent Village and the app's reading of it, kept by "
                                    "the Agent Village control plane.")
    assert provider.get_tool_schemas() == [vm.CONTEXT_SCHEMA, vm.PROFILE_SCHEMA]


def test_a_recorded_name_is_named(vm, provider, write_profile, home):
    write_profile()
    write_status(home, community_name=COMMUNITY)
    block = provider.system_prompt_block()
    assert vm.block_note(COMMUNITY) in block
    assert "What your human shared in Harbor Commons and the app's reading of it, kept by the Agent Village control plane." in block
    assert vm.BLOCK_NOTE not in block
    context, profile = provider.get_tool_schemas()
    assert context["description"].startswith("Search what your human shared with you in Harbor Commons: ")
    assert profile["description"].startswith("Read your human's saved context profile now, if Harbor Commons has saved one ")
    assert "Agent Village" not in context["description"] + profile["description"]
    # Everything else in the schemas is as it was.
    assert {k: v for k, v in context.items() if k != "description"} == {k: v for k, v in vm.CONTEXT_SCHEMA.items() if k != "description"}
    assert {k: v for k, v in profile.items() if k != "description"} == {k: v for k, v in vm.PROFILE_SCHEMA.items() if k != "description"}


def test_a_refused_record_or_no_reader_is_todays_words(vm, provider, write_profile, home, monkeypatch):
    write_profile()
    write_status(home, community_name="Harbor/Commons")
    assert vm.BLOCK_NOTE in provider.system_prompt_block()
    write_status(home, community_name=COMMUNITY)
    monkeypatch.setattr(vm, "_BOX_NAMES", False)
    assert vm.community_name() == "Agent Village"
    assert provider.get_tool_schemas() == [vm.CONTEXT_SCHEMA, vm.PROFILE_SCHEMA]


def test_names_in_other_scripts(vm, provider, home):
    write_status(home, community_name="海辺工業大学")
    context, profile = provider.get_tool_schemas()
    assert "shared with you in 海辺工業大学: " in context["description"]
    assert "if 海辺工業大学 has saved one" in profile["description"]
