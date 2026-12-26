"""A scheduled job made from a relayed LINE chat delivers to the web chat.

Hermes v2026.9.24 stamps a job made by `cronjob_manage` with the chat it was made from
(`tools/cronjob_job_args.py` `_origin_from_env`: `HERMES_SESSION_PLATFORM` and
`HERMES_SESSION_CHAT_ID`), and `deliver` defaults to `origin` when there is one (`cron/jobs.py`
`create_job`). A relayed LINE chat's session platform is `line` (gateway/config.py
`Platform._missing_`), so its jobs would post their output back to the LINE chat through the relay
(`cron/scheduler_delivery.py` `_resolve_single_delivery_target`), where scheduled output is not
sent. On a box whose relay fronts LINE (`GATEWAY_RELAY_PLATFORMS` names `line`, read at every
call), a `create` or `update` made in a LINE session gets one `modify` directive
(`hermes_cli/plugins.py` merges it into the tool input before dispatch):

- `deliver` absent or blank on `create`: `relay:1`, the web chat (the same target a job made in the
  web chat resolves to: platform `relay`, chat "1").
- each comma part of `deliver` or `failure_deliver` that names the LINE chat (`origin`, `line`,
  `line:<chat>`) becomes `relay:1`; other parts (`local`, `all`, another platform) are kept, in
  order, without repeats.

Anything else, a web chat session, or a box whose relay fronts no LINE chat: no directive, so the
call reaches Hermes as it was written. The job's stored `origin` still names the LINE chat; only
where its output goes changes.

Pure apart from reading the session platform and the relay list, and never raising
(`safe_directive`): Hermes turns a raising `pre_tool_call` callback into a block.
"""

from __future__ import annotations

import os
from typing import Any, Optional

from ._record_intention import relay_fronted_platforms

#: The cron tool's name and its legacy alias (model_tools.py `_LEGACY_TOOL_ALIASES`).
TOOL_NAMES = frozenset({"cronjob_manage", "cronjob"})
#: The actions that write `deliver` or `failure_deliver` (tools/cronjob_tools.py `_action_create`, `_action_update`).
ACTIONS = frozenset({"create", "update"})
LINE_PLATFORM = "line"
#: The web chat as a cron delivery target: the relay's chat "1" (the web chat's only chat id).
WEB_CHAT_TARGET = "relay:1"
SESSION_PLATFORM = "HERMES_SESSION_PLATFORM"


def session_platform() -> str:
    """The current session's platform, read where Hermes reads it for a job's origin."""
    try:
        from gateway.session_context import get_session_env  # type: ignore[import-not-found]

        value = get_session_env(SESSION_PLATFORM, "")
    except Exception:  # noqa: BLE001 - not in a gateway: the process environment
        value = os.environ.get(SESSION_PLATFORM, "")
    return str(value or "").strip().lower()


def in_relayed_line_chat() -> bool:
    """True in a LINE session on a box whose relay fronts LINE."""
    return session_platform() == LINE_PLATFORM and LINE_PLATFORM in relay_fronted_platforms()


def _parts(value: Any) -> list:
    items = value if isinstance(value, (list, tuple)) else str(value).split(",")
    return [str(item).strip() for item in items if str(item).strip()]


def _names_line_chat(part: str) -> bool:
    lowered = part.lower()
    return lowered in ("origin", LINE_PLATFORM) or lowered.startswith(LINE_PLATFORM + ":")


def rerouted(value: Any) -> Optional[str]:
    """`value` with every part that names the LINE chat replaced by the web chat, or None when no part does."""
    parts = _parts(value)
    if not any(_names_line_chat(part) for part in parts):
        return None
    return ",".join(dict.fromkeys(WEB_CHAT_TARGET if _names_line_chat(part) else part for part in parts))


def directive(tool_name: Any, args: Any) -> Optional[dict]:
    """The `modify` directive for a cron tool call made in a relayed LINE chat, else None."""
    if tool_name not in TOOL_NAMES or not isinstance(args, dict):
        return None
    if str(args.get("action") or "").strip().lower() not in ACTIONS:
        return None
    if not in_relayed_line_chat():
        return None
    changed = {}
    deliver = args.get("deliver")
    if str(args.get("action")).strip().lower() == "create" and (deliver is None or not _parts(deliver)):
        changed["deliver"] = WEB_CHAT_TARGET
    elif deliver is not None:
        new = rerouted(deliver)
        if new is not None:
            changed["deliver"] = new
    failure_deliver = args.get("failure_deliver")
    if failure_deliver is not None:
        new = rerouted(failure_deliver)
        if new is not None:
            changed["failure_deliver"] = new
    return {"action": "modify", "args": changed} if changed else None


def safe_directive(tool_name: Any, args: Any) -> Optional[dict]:
    """`directive`, never raising: an internal error leaves the call as it was written."""
    try:
        return directive(tool_name, args)
    except BaseException:  # noqa: BLE001 - a raise here would block the tool call
        return None


__all__ = ["TOOL_NAMES", "ACTIONS", "LINE_PLATFORM", "WEB_CHAT_TARGET", "session_platform",
           "in_relayed_line_chat", "rerouted", "directive", "safe_directive"]
