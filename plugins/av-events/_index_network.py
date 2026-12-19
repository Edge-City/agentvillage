"""The Index network this box's new intents are created in (`AV_INDEX_NETWORK_ID`).

Index shares an intent in every network its owner belongs to when a create names none (`networkIds` left out). An
intent belongs to the community it was made in, so a box of a community of its own names that community's network on
every create, or makes none. `network()` is the one Python reader; its TypeScript twin is `indexNetwork`
(skills/index-network/scripts/index-mcp.ts), which the welcome and the installer use.

- set to a UUID: that id, lower-cased;
- set to anything else: `index_network_invalid`, on any box. Never dropped;
- unset or blank: `index_network_unset` on a box given a community of its own (the name the installer recorded,
  `_box_names`); `index_network_community_unknown` when the file that records it is there and cannot be read for it;
  else no id and no refusal: the default community's create is what it was.

Two places use it. `_record_intention.publish_intent` adds the id to the plugin's own create. `safe_directive`, in this
plugin's `pre_tool_call`, refuses the agent's own calls of Index's tools, by MCP or by Index's Hermes plugin, that would
put an intent in another network: a create unless `networkIds` is exactly that id; sharing an intent that exists
(`index_add_intent_to_network`), or joining a network (`index_join_network`, `join_network`), unless `networkId` is it,
since no approval stands in the way: the gate runs those without asking unless the resident changed the setting, and is
not sent an MCP join; and an update that names networks unless they are exactly it (Index's takes none today). Index's
MCP join takes an invite link, which does not say which network it is for, so it is always refused here.

It refuses rather than rewrites: the approval gate judges the arguments the agent sent, so the call a person approves
must already be the call that runs. The refusal of a create gives the id, so the agent can send the call again. The
fields it reads are the ones Index's plugin sends on (`tools.py` at the commit a box installs;
tests/test_index_network.py runs its handlers), and Hermes passes an MCP call's arguments through unchanged.

Not covered: a request the agent writes by hand with the box's own key (terminal, `execute_code`), and the page Index's
Hermes plugin adds to the box's dashboard.
"""

from __future__ import annotations

from typing import Any, Optional

from . import _box_names
from ._consent import own_community
from ._core import env
from ._intentions import FULL_ID_PATTERN, INDEX_PLUGIN_TOOLS, INDEX_SERVER, classify_tool, split_tool_name

NETWORK_ENV = "AV_INDEX_NETWORK_ID"
UNSET = "index_network_unset"
INVALID = "index_network_invalid"
COMMUNITY_UNKNOWN = "index_network_community_unknown"
#: Calls that name one network in `networkId`, and what each does: Index's Hermes plugin's, then by MCP or bare.
_NETWORK_TOOLS = {"index_add_intent_to_network": "shared", "index_join_network": "joined"}
_MCP_NETWORK_TOOLS = {"add_intent_to_network": "shared", "join_network": "joined"}


def network() -> tuple[Optional[str], Optional[str]]:
    """`(id, None)`, `(None, code)` when no intent may be created, or `(None, None)`: the default community, no id."""
    try:
        raw = env(NETWORK_ENV)
    except Exception:  # noqa: BLE001 - a .env that cannot be read gives no id
        raw = ""
    if raw:
        return (raw.lower(), None) if FULL_ID_PATTERN.fullmatch(raw) else (None, INVALID)
    if _box_names.community_unknown():
        return None, COMMUNITY_UNKNOWN
    return None, UNSET if own_community(_box_names.community_name()) else None


def _named_networks(tool_name: Any, args: Any) -> Optional[tuple[str, Any]]:
    """`("created" | "shared" | "joined" | "changed", the networks the call names)` for a call that can put an intent in
    a network, else None."""
    values = args if isinstance(args, dict) else {}
    server, tool = split_tool_name(tool_name)
    single = (_NETWORK_TOOLS.get(tool) if server is None else None) or (
        _MCP_NETWORK_TOOLS.get(tool) if server in (None, INDEX_SERVER) else None)
    if single is not None:
        return single, [values.get("networkId")]
    if classify_tool(tool_name) != "index":
        return None
    act = INDEX_PLUGIN_TOOLS.get(tool, tool)
    if act == "create_intent":
        return "created", values.get("networkIds")
    if act == "update_intent" and "networkIds" in values:
        return "changed", values["networkIds"]
    return None


def _refusal(act: str, network_id: Optional[str], code: Optional[str]) -> dict:
    community = _box_names.community_name()
    if network_id is None:
        message = (f"Refused, nothing was {act} (code {code}): this box has not been told which Index network its "
                   f"community uses, so it puts no intent in any. Do not do it another way. If the person asks, "
                   f"the {community} team has to set it.")
    elif act == "created":
        message = (f"Refused, nothing was created: a new intent here goes to the Index network of {community} and no "
                   f'other. Call this again with networkIds=["{network_id}"].')
    else:
        message = (f"Refused, nothing was {act}: what the person asks for here stays in the Index network of {community}. "
                   "If they want to be in another community on Index too, or to share an intent there, they can do it "
                   "themselves on Index.")
    return {"action": "block", "message": message}


def safe_directive(tool_name: Any, args: Any) -> Optional[dict]:
    """The block directive for an Index call that would put an intent in a network that is not this box's, else None.
    Never raises: such a call this cannot check is refused."""
    try:
        call = _named_networks(tool_name, args)
    except Exception:  # noqa: BLE001 - not a tool name
        return None
    if call is None:
        return None
    act, ids = call
    try:
        network_id, code = network()
        if network_id is None and code is None:
            return None
        if network_id is not None and ids == [network_id]:
            return None
        return _refusal(act, network_id, code)
    except Exception:  # noqa: BLE001 - never into Hermes
        return {"action": "block", "message": f"Refused, nothing was {act}: this box's Index network could not be checked."}


__all__ = ["COMMUNITY_UNKNOWN", "INVALID", "NETWORK_ENV", "UNSET", "network", "safe_directive"]
