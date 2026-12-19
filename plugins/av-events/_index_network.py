"""The Index network this box's new intents are created in (`AV_INDEX_NETWORK_ID`).

Index shares an intent in every network its owner belongs to when a create names none (`networkIds` left out). An
intent belongs to the community it was made in, so a box of a community of its own names that community's network on
every create, or makes none. `network()` is the one Python reader; its TypeScript twin is `indexNetwork`
(skills/index-network/scripts/index-mcp.ts), which the welcome and the installer use.

- set to a UUID: that id, lower-cased;
- set to anything else: `index_network_invalid`, on any box. Never dropped;
- unset or blank: `index_network_unset` on a box given a community of its own (the name the installer recorded,
  `_box_names`), else no id and no refusal: the default community's create is what it was.

Two places use it. `_record_intention.publish_intent` adds the id to the plugin's own create. `safe_directive`, in this
plugin's `pre_tool_call`, refuses a create the agent makes itself with Index's MCP tool or Index's Hermes plugin unless
`networkIds` is exactly that id. It refuses rather than rewrites: the approval gate judges the arguments the agent sent,
so the call a person approves must already be the call that runs. The refusal gives the id, so the agent can send the
call again.

Not covered: a request the agent writes by hand with the box's own key (terminal, `execute_code`), and the page Index's
Hermes plugin adds to the box's dashboard.
"""

from __future__ import annotations

from typing import Any, Optional

from . import _box_names
from ._consent import own_community
from ._core import env
from ._intentions import FULL_ID_PATTERN, INDEX_PLUGIN_TOOLS, classify_tool, split_tool_name

NETWORK_ENV = "AV_INDEX_NETWORK_ID"
UNSET = "index_network_unset"
INVALID = "index_network_invalid"


def network() -> tuple[Optional[str], Optional[str]]:
    """`(id, None)`, `(None, code)` when no intent may be created, or `(None, None)`: the default community, no id."""
    try:
        raw = env(NETWORK_ENV)
    except Exception:  # noqa: BLE001 - a .env that cannot be read gives no id
        raw = ""
    if raw:
        return (raw.lower(), None) if FULL_ID_PATTERN.fullmatch(raw) else (None, INVALID)
    return None, UNSET if own_community(_box_names.community_name()) else None


def _creates_intent(tool_name: Any) -> bool:
    """Index's `create_intent`, by its MCP name, bare, or as Index's Hermes plugin registers it."""
    _, tool = split_tool_name(tool_name)
    return classify_tool(tool_name) == "index" and INDEX_PLUGIN_TOOLS.get(tool, tool) == "create_intent"


def _refusal(network_id: Optional[str], code: Optional[str]) -> dict:
    community = _box_names.community_name()
    if network_id is not None:
        message = (f"Refused, nothing was created: a new intent here goes to the Index network of {community} and no "
                   f'other. Call this again with networkIds=["{network_id}"].')
    else:
        message = (f"Refused, nothing was created (code {code}): this box has not been told which Index network "
                   f"{community} uses, so it creates no intent. Do not create it another way. If the person asks, "
                   f"the {community} team has to set it.")
    return {"action": "block", "message": message}


def safe_directive(tool_name: Any, args: Any) -> Optional[dict]:
    """The block directive for an Index create that does not name this box's network, else None. Never raises: a
    create this cannot check is refused."""
    try:
        if not _creates_intent(tool_name):
            return None
    except Exception:  # noqa: BLE001 - not a tool name
        return None
    try:
        network_id, code = network()
        if network_id is None and code is None:
            return None
        ids = args.get("networkIds") if isinstance(args, dict) else None
        if network_id is not None and isinstance(ids, list) and [str(i).lower() for i in ids] == [network_id]:
            return None
        return _refusal(network_id, code)
    except Exception:  # noqa: BLE001 - never into Hermes
        return {"action": "block", "message": "Refused, nothing was created: this box's Index network could not be checked."}


__all__ = ["INVALID", "NETWORK_ENV", "UNSET", "network", "safe_directive"]
