"""AV_INDEX_NETWORK_ID: the Index network a box's new intents are created in (`_index_network.py`).

Index shares an intent in every network its owner belongs to when a create names none. So on a box of a community of
its own no create goes out without that community's network id: unset, blank and malformed are refused with a code, and
a create the agent makes with Index's own tools is refused unless it names exactly that id. A box of the default
community (no id set) sends what it sent before, byte for byte.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import types
import urllib.parse
from pathlib import Path
from typing import Any

import pytest

KEY = "index-key-for-network-tests-0123456789"
TEXT = "Looking for a climbing partner on weekends"
INTENT = "9b2f0c1e-0000-4000-8000-00000000abcd"
NETWORK = "3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f"
OTHER = "7b8c9d0e-1f2a-4b3c-9d4e-5f6a7b8c9d0e"
COMMUNITY = "Harbor Commons"
DIRECT = ["mcp__index__create_intent", "index_create_intent", "create_intent"]
JOIN = ["index_join_network", "mcp__index__create_network_membership"]
#: Index's MCP join, which takes an invite link.
INVITE_JOIN = ["join_network", "mcp__index__join_network"]
START = ["index_create_network", "create_network", "mcp__index__create_network"]
SHARE = ["index_add_intent_to_network", "add_intent_to_network", "mcp__index__add_intent_to_network",
         "mcp__index__create_intent_index"]
#: A status file that is there and does not say whose box this is.
BROKEN = [b"", b"{", b"[]", b"null", b'{"community_name": null}', b'{"community_name": ""}', b'{"community_name": "a<b"}', b'{"community_name": 7}']
MALFORMED = ["harbor", NETWORK[:-1], NETWORK + "0", f"{NETWORK},{OTHER}", f'["{NETWORK}"]', NETWORK.replace("-", ""), f"{NETWORK}\n{OTHER}"]


class Recorder:
    def __init__(self) -> None:
        self.requests: list[tuple[str, str, Any, dict]] = []

    def open(self, request, timeout=None):  # noqa: ANN001 - urllib's opener API
        self.requests.append((request.get_method(), urllib.parse.urlsplit(request.full_url).path, request.data,
                              {k.lower(): v for k, v in request.header_items()}))

        class Answer:
            status = 200

            def read(self, _n=-1):
                return json.dumps({"intentId": INTENT, "networkIds": []}).encode()

            def __enter__(self):
                return self

            def __exit__(self, *_exc):
                return None

        return Answer()


def own_box(home, name: str = COMMUNITY) -> None:
    (home / "av-events").mkdir(exist_ok=True)
    (home / "av-events" / "install-status.json").write_text(json.dumps({"version": 1, "community_name": name}), encoding="utf-8")


@pytest.fixture()
def mod(plugin, av):
    return lambda name: sys.modules[f"{av.MODULE_NAME}.{name}"]


@pytest.fixture()
def index(mod, monkeypatch, home):
    fake = Recorder()
    monkeypatch.setattr(mod("_record_intention"), "_OPENER", fake)
    monkeypatch.setenv("INDEX_API_KEY", KEY)
    monkeypatch.setenv("AV_RECORD_INTENTION", "1")
    monkeypatch.delenv("AV_INDEX_NETWORK_ID", raising=False)
    return fake


def pre_tool_call(plugin, tool: str, args: Any) -> Any:
    return plugin.build_hooks()["pre_tool_call"](tool_name=tool, args=args, session_id="s")


# ---- The create the plugin makes ------------------------------------------------------------------------------------


def test_default_community_sends_the_same_bytes_as_before(home, index, mod):
    """No id set: these are the exact bytes the create had before this setting existed."""
    ri = mod("_record_intention")
    assert ri.publish_intent(TEXT) == (INTENT, None)
    assert ri.publish_intent(TEXT, source_id="0190a5b2-aaaa-7222-8333-444455556666") == (INTENT, None)
    own_box(home, "Agent Village")  # the default's own name is the default community
    assert ri.publish_intent(TEXT) == (INTENT, None)
    plain = b'{"description": "Looking for a climbing partner on weekends", "sourceType": "agentvillage"}'
    tagged = plain[:-1] + b', "sourceId": "0190a5b2-aaaa-7222-8333-444455556666"}'
    assert [r[:3] for r in index.requests] == [("POST", "/api/intents", b) for b in (plain, tagged, plain)]


@pytest.mark.parametrize("value", [NETWORK, NETWORK.upper(), f"  {NETWORK} "])
def test_own_community_names_its_network_on_every_create(home, index, mod, monkeypatch, value):
    own_box(home)
    monkeypatch.setenv("AV_INDEX_NETWORK_ID", value)
    ri = mod("_record_intention")
    assert ri.publish_intent(TEXT) == (INTENT, None)
    assert ri.publish_intent(TEXT, source_id="0190a5b2-aaaa-7222-8333-444455556666") == (INTENT, None)
    assert [json.loads(r[2]) for r in index.requests] == [
        {"description": TEXT, "sourceType": "agentvillage", "networkIds": [NETWORK]},
        {"description": TEXT, "sourceType": "agentvillage", "networkIds": [NETWORK], "sourceId": "0190a5b2-aaaa-7222-8333-444455556666"},
    ]


def test_the_id_is_read_from_the_boxs_env_file(home, index, mod):
    own_box(home)
    (home / ".env").write_text(f"AV_INDEX_NETWORK_ID={NETWORK}\n", encoding="utf-8")
    assert mod("_record_intention").publish_intent(TEXT) == (INTENT, None)
    assert json.loads(index.requests[0][2])["networkIds"] == [NETWORK]


@pytest.mark.parametrize("value,code", [(None, "index_network_unset"), ("", "index_network_unset"), ("   ", "index_network_unset"),
                                        *[(bad, "index_network_invalid") for bad in MALFORMED]])
def test_own_community_without_a_usable_id_creates_nothing(home, index, mod, monkeypatch, value, code):
    own_box(home)
    if value is not None:
        monkeypatch.setenv("AV_INDEX_NETWORK_ID", value)
    ri = mod("_record_intention")
    assert ri.publish_intent(TEXT) == (None, code)
    assert ri._publish_precheck() == code  # before an attempt is counted, or a card is asked for
    out = ri._capture({"text": TEXT, "source": "message"}, None)
    assert (out["published"], out["publish_refused"], out["index_intent_id"]) == (False, code, None)
    assert code in out["message"]
    assert index.requests == []


def test_a_malformed_id_is_refused_on_any_box(home, index, mod, monkeypatch):
    monkeypatch.setenv("AV_INDEX_NETWORK_ID", "harbor")
    assert mod("_record_intention").publish_intent(TEXT) == (None, "index_network_invalid")
    assert index.requests == []


def test_an_env_file_that_cannot_be_read_is_no_id(home, index, mod):
    (home / ".env").write_bytes(b"AV_INDEX_NETWORK_ID=\xff\xfe\n")
    net = mod("_index_network")
    # Nor does it say whose box this is: the signs it could hold cannot be read.
    assert net.network() == (None, "index_network_community_unknown")
    own_box(home)
    assert net.network() == (None, "index_network_unset")


# ---- A box told its community by another sign than its name -----------------------------------------------------------


ENV_LINES = {
    "zone in .env": "AV_COMMUNITY_TIMEZONE=Asia/Tokyo",
    "id in .env": "AV_COMMUNITY_ID=harbor",
    "id exported in .env": 'export  AV_COMMUNITY_ID="harbor"',
    "id set and then blanked in .env": "AV_COMMUNITY_ID=harbor\nAV_COMMUNITY_ID=",
    "id with a comment in .env": "AV_COMMUNITY_ID=harbor # ours",
}
SIGNS = [*ENV_LINES, "zone", "a zone it does not know", "id", "image record", "an image record it cannot use"]


@pytest.mark.parametrize("named", [False, True])  # a later install without the name records the default's, or none
@pytest.mark.parametrize("sign", SIGNS)
def test_any_sign_of_another_community_is_enough(home, index, plugin, mod, monkeypatch, tmp_path, sign, named):
    for name in ("AV_COMMUNITY_TIMEZONE", "AV_COMMUNITY_ID"):
        monkeypatch.delenv(name, raising=False)
    if named:
        own_box(home, "Agent Village")
    net, ri = mod("_index_network"), mod("_record_intention")
    assert net.network() == (None, None)
    gate = mod("_user_md_gate")
    if sign in ENV_LINES:
        (home / ".env").write_text(ENV_LINES[sign] + "\n", encoding="utf-8")
    elif sign == "id":
        monkeypatch.setenv("AV_COMMUNITY_ID", "harbor")
    elif "image" in sign:
        record = tmp_path / "community.json"
        record.write_text("{" if "cannot" in sign else json.dumps({"version": 1, "audience_id": "agentvillage/harbor", "share_label": "Harbor"}), encoding="utf-8")
        record.chmod(0o644)
        monkeypatch.setattr(gate, "COMMUNITY_FILE", str(record))
        monkeypatch.setattr(gate, "COMMUNITY_FILE_OWNER", os.getuid())
    else:
        monkeypatch.setenv("AV_COMMUNITY_TIMEZONE", "Asia/Tokyo" if sign == "zone" else "Tokyo")
    assert ri.publish_intent(TEXT) == (None, "index_network_unset")
    for tool in DIRECT + SHARE + JOIN + INVITE_JOIN + START:
        got = pre_tool_call(plugin, tool, {"description": TEXT, "networkId": OTHER, "networkIds": [OTHER]})
        assert got["action"] == "block" and "index_network_unset" in got["message"], tool
        assert "the community's team has to set it" in got["message"] and "Agent Village" not in got["message"]
    assert index.requests == []
    monkeypatch.setenv("AV_INDEX_NETWORK_ID", NETWORK)
    assert ri.publish_intent(TEXT) == (INTENT, None)
    assert json.loads(index.requests[0][2])["networkIds"] == [NETWORK]
    assert "Agent Village" not in pre_tool_call(plugin, DIRECT[0], {"description": TEXT})["message"]


def test_an_env_file_that_is_there_and_cannot_be_opened_is_not_the_default_community(home, index, plugin, mod, monkeypatch):
    (home / ".env").unlink(missing_ok=True)
    net = mod("_index_network")
    assert net.network() == (None, None)
    (home / ".env").mkdir()  # there, and no reader can open it, root included
    assert net.network() == (None, "index_network_community_unknown")
    assert pre_tool_call(plugin, DIRECT[0], {"description": TEXT})["action"] == "block"
    monkeypatch.setenv("AV_INDEX_NETWORK_ID", NETWORK)
    assert net.network() == (NETWORK, None)


#: Lines of `.env` that are not UTF-8 and name none of the settings `network()` asks for.
OTHER_LINES = [b"# caf\xe9", b"  #AV_COMMUNITY_ID=caf\xe9", b"MY_NOTE=caf\xe9", b"export MY_NOTE=caf\xe9", b"MY_AV_COMMUNITY_ID=caf\xe9",
               b"MY_NOTE=AV_INDEX_NETWORK_ID=caf\xe9"]
#: Lines that may be one of them: its own name before the `=`, or a name that cannot be read.
DOUBTFUL_LINES = [*[prefix + name + b" =caf\xe9" for name in (b"AV_INDEX_NETWORK_ID", b"AV_COMMUNITY_TIMEZONE", b"AV_COMMUNITY_ID")
                    for prefix in (b"", b"export ")], b"AV_INDEX_NETWORK\xe9_ID=x", b"\xff\xfeA=1", b"caf\xe9"]


@pytest.mark.parametrize("ending", [b"\n", b"\r\n", b"\r"])
@pytest.mark.parametrize("line", OTHER_LINES)
def test_a_line_that_is_not_utf8_and_names_another_setting_is_passed_over(home, index, mod, line, ending):
    net, env = mod("_index_network"), home / ".env"
    env.write_bytes(ending.join([b"\xef\xbb\xbfAV_COMMUNITY_TIMEZONE=Asia/Kolkata", line, b""]))
    assert net.network() == (None, None)
    env.write_bytes(ending.join([line, b"AV_COMMUNITY_ID=harbor", b""]))
    assert net.network() == (None, "index_network_unset")
    env.write_bytes(ending.join([line, b"AV_COMMUNITY_ID=harbor", b"AV_INDEX_NETWORK_ID=" + NETWORK.encode(), b""]))
    assert net.network() == (NETWORK, None)


@pytest.mark.parametrize("line", DOUBTFUL_LINES)
def test_a_line_that_is_not_utf8_and_may_be_the_setting_asked_for_is_never_read_as_no_network(home, index, plugin, mod, line):
    for before in (b"", b"AV_INDEX_NETWORK_ID=\n"):
        (home / ".env").write_bytes(before + line + b"\nAV_COMMUNITY_TIMEZONE=Asia/Kolkata\n")
        assert mod("_index_network").network() == (None, "index_network_community_unknown")
        assert pre_tool_call(plugin, DIRECT[0], {"description": TEXT})["action"] == "block"
    assert mod("_record_intention").publish_intent(TEXT) == (None, "index_network_community_unknown")
    assert index.requests == []


def test_the_default_communitys_own_zone_is_no_sign(home, index, mod, monkeypatch):
    (home / ".env").write_text("AV_COMMUNITY_TIMEZONE='Asia/Kolkata' # India\nAV_COMMUNITY_ID= # none\n#AV_COMMUNITY_ID=harbor\nMY_AV_COMMUNITY_ID=harbor\n", encoding="utf-8")
    monkeypatch.setenv("AV_COMMUNITY_TIMEZONE", "Asia/Kolkata")
    monkeypatch.setenv("AV_COMMUNITY_ID", " ")
    assert mod("_index_network").network() == (None, None)


@pytest.mark.parametrize("value", [None, "harbor"])
def test_what_the_agent_is_told_when_the_box_has_no_network(home, index, mod, monkeypatch, value):
    """Index was not asked, and the state lasts: never "just now"."""
    own_box(home)
    if value is not None:
        monkeypatch.setenv("AV_INDEX_NETWORK_ID", value)
    ri = mod("_record_intention")
    monkeypatch.setattr(ri, "_approval_on", lambda: False)
    code = "index_network_unset" if value is None else "index_network_invalid"
    got = ri._capture({"text": TEXT, "source": "message"}, None)
    assert got["published"] is False and got["publish_refused"] == code
    for text in (got["message"], ri._index_tail(code)):
        assert "Nothing was sent to Index" in text and "just now" not in text and code in text and "It is recorded" in text
    assert index.requests == []


@pytest.mark.parametrize("tool", START)
def test_starting_a_network_is_refused_whatever_it_names(home, index, plugin, monkeypatch, tool):
    """Whoever starts a network is in it, as whoever joins one is."""
    args = {"title": "Climbers", "networkId": NETWORK, "networkIds": [NETWORK]}
    assert pre_tool_call(plugin, tool, args) is None  # the default community: as before
    own_box(home)
    assert "index_network_unset" in pre_tool_call(plugin, tool, args)["message"]
    monkeypatch.setenv("AV_INDEX_NETWORK_ID", NETWORK)
    got = pre_tool_call(plugin, tool, args)
    assert got["action"] == "block" and "nothing was started" in got["message"] and "themselves on Index" in got["message"]


@pytest.mark.parametrize("tool", INVITE_JOIN)
def test_a_join_by_invite_is_always_refused(home, index, plugin, monkeypatch, tool):
    """An invite link does not say which network it is for."""
    calls = [{"inviteLink": "https://index.network/l/abc", **named} for named in
             ({}, {"networkId": NETWORK}, {"networkId": OTHER}, {"networkIds": [NETWORK]})] + [{"networkId": NETWORK}, None]
    for args in calls:
        assert pre_tool_call(plugin, tool, args) is None  # the default community: as before
    own_box(home)
    for value, code in ((None, "index_network_unset"), ("harbor", "index_network_invalid")):
        if value is not None:
            monkeypatch.setenv("AV_INDEX_NETWORK_ID", value)
        for args in calls:
            assert code in pre_tool_call(plugin, tool, args)["message"]
    monkeypatch.setenv("AV_INDEX_NETWORK_ID", NETWORK)
    for args in calls:
        got = pre_tool_call(plugin, tool, args)
        assert got is not None and got["action"] == "block", args
        assert "nothing was joined" in got["message"] and "themselves on Index" in got["message"]


# ---- A create the agent makes with Index's own tools ----------------------------------------------------------------


@pytest.mark.parametrize("tool", DIRECT)
def test_direct_create_is_refused_unless_it_names_the_network(home, index, plugin, monkeypatch, tool):
    own_box(home)
    monkeypatch.setenv("AV_INDEX_NETWORK_ID", NETWORK)
    assert pre_tool_call(plugin, tool, {"description": TEXT, "networkIds": [NETWORK]}) is None
    refused = [{}, {"networkIds": [NETWORK.upper()]}, {"networkIds": [f" {NETWORK}"]}, {"networkIds": None}, {"networkIds": []}, {"networkIds": [OTHER]}, {"networkIds": [NETWORK, OTHER]},
               {"networkIds": [OTHER, NETWORK]}, {"networkIds": NETWORK}, {"networkIds": f'["{NETWORK}"]'}, {"networkIds": [None]}]
    for extra in refused:
        got = pre_tool_call(plugin, tool, {"description": TEXT, **extra})
        assert got["action"] == "block", extra
        assert f'networkIds=["{NETWORK}"]' in got["message"] and COMMUNITY in got["message"]
        assert OTHER not in got["message"] and TEXT not in got["message"]
    for odd in (None, "x", [NETWORK]):
        assert pre_tool_call(plugin, tool, odd)["action"] == "block"


@pytest.mark.parametrize("tool", DIRECT)
@pytest.mark.parametrize("value,code", [(None, "index_network_unset"), (" ", "index_network_unset"), ("harbor", "index_network_invalid")])
def test_direct_create_is_refused_when_the_box_has_no_usable_id(home, index, plugin, monkeypatch, tool, value, code):
    own_box(home)
    if value is not None:
        monkeypatch.setenv("AV_INDEX_NETWORK_ID", value)
    for args in ({"description": TEXT}, {"description": TEXT, "networkIds": [OTHER]}):
        got = pre_tool_call(plugin, tool, args)
        assert got["action"] == "block" and code in got["message"] and OTHER not in got["message"]


def test_default_community_and_other_tools_are_not_touched(home, index, plugin, monkeypatch):
    for tool in DIRECT:
        for args in ({"description": TEXT}, {"description": TEXT, "networkIds": [OTHER]}, None):
            assert pre_tool_call(plugin, tool, args) is None
    own_box(home)
    for tool in ("mcp__index__update_intent", "mcp__index__list_intents", "index_update_intent", "mcp__other__create_intent",
                 "record_intention", "mcp__index__index_create_intent", "mcp__other__add_intent_to_network", "index_list_intent_networks", "mcp__other__join_network"):
        assert pre_tool_call(plugin, tool, {"description": TEXT}) is None


def test_the_refusal_stands_with_telemetry_off_and_when_the_check_fails(home, index, plugin, mod, monkeypatch):
    own_box(home)
    monkeypatch.setenv("AV_INDEX_NETWORK_ID", NETWORK)
    monkeypatch.setenv("AV_EVENTS_ENABLED", "0")
    monkeypatch.setenv("AV_HOOKS_DISABLED", "pre_tool_call")
    assert pre_tool_call(plugin, "mcp__index__create_intent", {"description": TEXT})["action"] == "block"

    def broken(*_a):
        raise RuntimeError("x")

    monkeypatch.setattr(mod("_index_network"), "network", broken)
    assert pre_tool_call(plugin, "mcp__index__create_intent", {"description": TEXT, "networkIds": [NETWORK]})["action"] == "block"
    assert pre_tool_call(plugin, "terminal", {"command": "ls"}) is None


# ---- An existing intent shared into another network -------------------------------------------------------------------


@pytest.mark.parametrize("tool", SHARE + JOIN)
def test_sharing_into_or_joining_another_network_is_refused(home, index, plugin, monkeypatch, tool):
    args = {"intentId": INTENT, "networkId": OTHER}
    assert pre_tool_call(plugin, tool, args) is None  # the default community: as before
    own_box(home)
    for value, code in ((None, "index_network_unset"), ("harbor", "index_network_invalid")):
        if value is not None:
            monkeypatch.setenv("AV_INDEX_NETWORK_ID", value)
        for network in (OTHER, NETWORK):
            got = pre_tool_call(plugin, tool, {**args, "networkId": network})
            assert got["action"] == "block" and code in got["message"]
    monkeypatch.setenv("AV_INDEX_NETWORK_ID", NETWORK)
    assert pre_tool_call(plugin, tool, {**args, "networkId": NETWORK}) is None
    for bad in (args, {"intentId": INTENT}, {"invite": "https://index.network/l/abc"}, {**args, "networkId": NETWORK.upper()}, {**args, "networkId": [NETWORK]}, {**args, "networkId": None}, None, "x"):
        got = pre_tool_call(plugin, tool, bad)
        assert got["action"] == "block" and COMMUNITY in got["message"] and OTHER not in got["message"]


@pytest.mark.parametrize("tool", ["mcp__index__update_intent", "update_intent", "index_update_intent"])
def test_an_update_that_names_networks_must_name_only_this_one(home, index, plugin, monkeypatch, tool):
    """Index's update takes none today; one that did would be a way to share."""
    plain = {"intentId": INTENT, "description": TEXT}
    assert pre_tool_call(plugin, tool, {**plain, "networkIds": [OTHER]}) is None
    own_box(home)
    assert pre_tool_call(plugin, tool, plain) is None
    assert pre_tool_call(plugin, tool, {**plain, "networkIds": [NETWORK]})["action"] == "block"
    monkeypatch.setenv("AV_INDEX_NETWORK_ID", NETWORK)
    assert pre_tool_call(plugin, tool, plain) is None
    assert pre_tool_call(plugin, tool, {**plain, "networkIds": [NETWORK]}) is None
    for extra in ({"networkIds": [OTHER]}, {"networkIds": [NETWORK, OTHER]}, {"networkIds": []}):
        assert pre_tool_call(plugin, tool, {**plain, **extra})["action"] == "block"


# ---- What the plugin Index ships does with the fields this guard reads ------------------------------------------------


@pytest.fixture()
def index_plugin_tools(av, monkeypatch):
    """Index's own `tools.py` at the commit a box installs, with its two package imports stood in for: every request a
    handler makes is recorded, none is sent. The commit is read from expected_plugins.json, so a new one is checked too."""
    root = os.environ.get("AV_INDEX_PLUGIN_TEST_DIR", "").strip()
    if not root or not (Path(root) / "tools.py").is_file():
        pytest.skip("AV_INDEX_PLUGIN_TEST_DIR names no Index plugin checkout (CI sets it)")
    ref = json.loads((av.PLUGIN_DIR.parent / "av-approval" / "expected_plugins.json").read_text(encoding="utf-8"))["index"]["ref"]
    head = subprocess.run(["git", "-C", root, "rev-parse", "HEAD"], capture_output=True, text=True, check=False).stdout.strip()
    assert head == ref, f"the Index plugin checkout is at {head}, not the {ref} a box installs"
    sent: list[tuple[str, str, Any]] = []
    transport = types.SimpleNamespace(request_rest=lambda method, path, body=None: sent.append((method, path, body)) or {"intentId": INTENT})
    package = "index_plugin_under_test"
    for name, values in {
        package: {"__path__": []},
        f"{package}.env_transport": {"TransportError": type("TransportError", (Exception,), {}), "upsert_index_env": None},
        f"{package}.transport": {"get_transport": lambda: transport, "reset_transport": None, "set_transport_for_tests": None},
    }.items():
        module = types.ModuleType(name)
        module.__dict__.update(values)
        monkeypatch.setitem(sys.modules, name, module)
    tools = types.ModuleType(f"{package}.tools")
    tools.__package__ = package
    exec(compile((Path(root) / "tools.py").read_text(encoding="utf-8"), "index tools.py", "exec"), tools.__dict__)
    return tools, sent


def test_a_call_the_guard_lets_through_names_the_network_in_indexs_request(index_plugin_tools, home, index, plugin, monkeypatch):
    """The guard reads what the agent sent; this holds that the plugin sends it on, and that its update names none."""
    tools, sent = index_plugin_tools
    own_box(home)
    monkeypatch.setenv("AV_INDEX_NETWORK_ID", NETWORK)
    for tool, args, request in (
        ("index_create_intent", {"description": TEXT, "networkIds": [NETWORK]}, ("POST", "/intents", {"description": TEXT, "networkIds": [NETWORK]})),
        ("index_add_intent_to_network", {"intentId": INTENT, "networkId": NETWORK}, ("POST", f"/intents/{INTENT}/networks", {"networkId": NETWORK})),
        ("index_join_network", {"networkId": NETWORK}, ("POST", f"/networks/{NETWORK}/join", {})),
        ("index_update_intent", {"intentId": INTENT, "description": TEXT}, ("PATCH", f"/intents/{INTENT}", {"description": TEXT})),
    ):
        assert pre_tool_call(plugin, tool, args) is None, tool
        sent.clear()
        getattr(tools, tool)(dict(args))
        assert sent == [request], tool
    sent.clear()
    tools.index_update_intent({"intentId": INTENT, "description": TEXT, "networkIds": [OTHER]})
    assert sent == [("PATCH", f"/intents/{INTENT}", {"description": TEXT})]


# ---- A status file that does not say whose box this is ---------------------------------------------------------------


@pytest.mark.parametrize("raw", BROKEN)
def test_a_status_file_that_cannot_be_read_is_not_the_default_community(home, index, plugin, mod, monkeypatch, raw):
    (home / "av-events").mkdir(exist_ok=True)
    status = home / "av-events" / "install-status.json"
    status.write_bytes(raw)
    ri = mod("_record_intention")
    code = "index_network_community_unknown"
    assert ri.publish_intent(TEXT) == (None, code) and ri._publish_precheck() == code
    assert code in pre_tool_call(plugin, "mcp__index__create_intent", {"description": TEXT})["message"]
    assert pre_tool_call(plugin, SHARE[0], {"intentId": INTENT, "networkId": OTHER})["action"] == "block"
    assert index.requests == []
    monkeypatch.setenv("AV_INDEX_NETWORK_ID", NETWORK)  # told its network, the box needs no name
    assert ri.publish_intent(TEXT) == (INTENT, None)
    assert json.loads(index.requests[0][2])["networkIds"] == [NETWORK]


def test_no_status_file_or_one_with_no_name_is_the_default_community(home, index, mod):
    status = home / "av-events" / "install-status.json"
    net = mod("_index_network")
    assert not status.exists() and net.network() == (None, None)
    status.parent.mkdir(exist_ok=True)
    assert net.network() == (None, None)
    status.write_text('{"version": 1, "agent_name": 7}', encoding="utf-8")  # only the community's name is asked about
    assert net.network() == (None, None)
    status.unlink()
    status.mkdir()  # there, and not a file
    assert net.network() == (None, "index_network_community_unknown")


# ---- Through the approval card --------------------------------------------------------------------------------------


def test_an_approved_create_names_the_network_too(home, index, mod, monkeypatch):
    """`_intent_approval._publish` is the only other caller of publish_intent, so the id is added below it."""
    own_box(home)
    ri, ia = mod("_record_intention"), mod("_intent_approval")
    monkeypatch.setattr(ri, "_approval_on", lambda: True)
    assert ri.publish_intent(TEXT, _gate=ia._GATE) == (None, "index_network_unset")
    monkeypatch.setenv("AV_INDEX_NETWORK_ID", NETWORK)
    assert ri.publish_intent(TEXT, _gate=ia._GATE) == (INTENT, None)
    assert [json.loads(r[2])["networkIds"] for r in index.requests] == [[NETWORK]]


def test_no_card_is_asked_for_while_the_box_has_no_id(home, index, mod, monkeypatch):
    own_box(home)
    ri = mod("_record_intention")
    monkeypatch.setattr(ri, "_approval_on", lambda: True)
    monkeypatch.setattr(ri, "_stated_through_approval", lambda *_a: pytest.fail("asked the resident for a create that cannot go out"))
    assert ri._capture({"text": TEXT, "source": "message"}, None)["publish_refused"] == "index_network_unset"

