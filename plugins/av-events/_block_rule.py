"""Which approval rule refused a blocked tool call: `block_class` and `block_rule` on `tool.call`.

When the approval gate refuses a call, Hermes reports it to `post_tool_call`
as `status = "blocked"`, `error_type = "plugin_block"` and the refusal's own
text as `error_message` (`model_tools.py` `_pre_dispatch_guards` and
`agent/tool_executor.py` `_blocked_tool_result` at `v2026.9.24`; a shell
hook's `{"action": "block", "message": ...}` reaches it unchanged,
`agent/shell_hooks.py`). That text can quote the command, so it never leaves
the box. This module reads two ids out of it and nothing else:

- `block_class`: the gate's refusal code. approval.md's hook writes every
  Hermes refusal as `<code>: <detail>` (`src/cli/hook.ts` `deny()`, at
  approval-md v0.4.8 and v0.4.9), and every code it writes starts `hook-`
  (`HOOK_DENY_CODES`, plus `hook-interrupted` and, from v0.4.9,
  `hook-window-guarded-write`). `hook-gate-refused` is a
  family, written `hook-gate-refused:<gate code>`; only the family name is
  kept. Two refusals of the gate's own plumbing are named too: this
  overlay's vendored shim (`skills/approval/scripts/hermes-hook-shim.sh`,
  `block()`) writes `approval facade unreachable[: <reason>]`
  (`shim-facade-unreachable`), and av-approval's backstop raises
  `av-approval: gate unverified (<code>)`, which Hermes wraps as
  `pre_tool_call plugin callback <name> raised GateUnverified: ...`
  (`hermes_cli/plugins_dispatch.py` `_policy_error_block_directive`)
  (`av-approval-unverified`). Hermes cuts the raised text at 200
  characters, so a backstop code long enough to lose the closing `)`
  reads as None.
- `block_rule`: the classifier rule that gave the command its class. The
  gate names a rule in a Hermes refusal in two places only, both read here
  by their fixed wording:
    * `hook-sandbox-required`: `... did not author: <command, JSON-quoted>
      (rule <rule>), <one of two fixed endings>` (`sandboxRequirement`). The
      rule is read from just before the fixed ending, anchored at the end of
      the message, so a quoted command that contains `(rule x)` is never read.
      The gate writes this refusal only when APPROVAL_HOOK_REQUIRE_SANDBOX=1
      is set for the hook, which nothing in this overlay sets.
    * `hook-class-human-only` ending in the fixed fetch remedy
      (`FETCH_DOLLAR_WORD_REMEDY`): the gate appends that sentence only when
      the refused segment's rule is `fetch-output-unknown` (`fetchOutputRemedy`).
  Every other refusal names no rule, and `block_rule` is null.

Values must match the ingest schema's patterns (`^[a-z][a-z0-9_.-]{0,63}$`
for a rule, the same or the gate family for a class). Ingest pools a value of
that shape it does not list to `other`, so a code a newer gate adds still
arrives as a block; anything else is None here, never text.

Strict: a message that is not exactly one of these forms gives None for
both. `tests/test_block_rule.py` holds the forms copied from approval-md's
source, fails when this module stops reading them, and fails when the
repo's approval-md pin moves to a version those forms were not checked at.

Pure: no I/O, no environment, no clock; never raises.
"""

from __future__ import annotations

import re
from typing import Any, Optional

#: The Hermes `error_type` of a call a `pre_tool_call` hook blocked. Only these calls get the two keys.
PLUGIN_BLOCK = "plugin_block"
BLOCKED_STATUS = "blocked"

#: The ingest schema's patterns for the two fields.
RULE_PATTERN = re.compile(r"^[a-z][a-z0-9_.-]{0,63}$")
CLASS_PATTERN = re.compile(r"^(?:[a-z][a-z0-9_.-]{0,63}|hook-gate-refused:[a-z0-9][a-z0-9_.-]{0,63})$")

#: The gate's refusal family whose member is `hook-gate-refused:<gate code>`; only this prefix is sent.
GATE_FAMILY = "hook-gate-refused"

#: The class names of the gate's own plumbing failures (ingest lists both by name).
SHIM_FACADE_UNREACHABLE = "shim-facade-unreachable"
AV_APPROVAL_UNVERIFIED = "av-approval-unverified"

#: `<code>: ` or `hook-gate-refused:<gate code>: ` at the very start of the message (approval.md `deny()`).
_HOOK_HEAD = re.compile(r"(hook-[a-z0-9]+(?:-[a-z0-9]+)*)(?::([a-z0-9][a-z0-9_.-]{0,63}))?: ")

#: The shim's own block (`block()` in the vendored shim): the fixed reason, alone or followed by `: <why>`.
_SHIM_UNREACHABLE = "approval facade unreachable"

#: av-approval's `UNVERIFIED_FMT` as Hermes's fail-closed wrapper prints it; the code inside is not read.
_AV_APPROVAL_UNVERIFIED = re.compile(
    r"pre_tool_call plugin callback \S+ raised GateUnverified: av-approval: gate unverified \(.+\)", re.DOTALL
)

# --- hook-sandbox-required (approval-md src/cli/hook.ts `sandboxRequirement`, v0.4.8 and v0.4.9) ---

SANDBOX_CLASS = "hook-sandbox-required"
SANDBOX_HEAD = (
    "hook-sandbox-required: APPROVAL_HOOK_REQUIRE_SANDBOX=1, "
    "and this command runs code the runtime did not author: "
)
_SANDBOX_COMMON = (
    "A command like this executes whatever is in the files it names, so its class describes what was typed "
    "rather than what will happen. Re-run it as `approval sandbox -- <command>`: it classifies the same, it is "
    "allowed the same, and it runs with no way out to the network (docs/sandboxed-exec.md). Nothing was appended."
)
SANDBOX_TAILS = (
    "), under a profile this runtime did not write, which is a permission you granted yourself. " + _SANDBOX_COMMON,
    "), with the session's own network. " + _SANDBOX_COMMON,
)
#: ` (rule <rule>` at the end of what precedes the fixed ending.
_SANDBOX_RULE = re.compile(r" \(rule ([a-z][a-z0-9_.-]{0,63})\Z")

# --- hook-class-human-only with the fetch remedy (src/cli/hook.ts and src/core/policy-match.ts) ---

HUMAN_ONLY_CLASS = "hook-class-human-only"
HUMAN_ONLY_HEAD = "hook-class-human-only: class "
#: The last sentence of `humanOnlyRefusal` (src/core/policy-match.ts).
_HUMAN_ONLY_END = "Nothing was appended. If the class should be gated rather than reserved, amend APPROVAL.md and re-attest it."
#: What the hook adds after it, on its ordinary path and on the open-window path.
HUMAN_ONLY_ENDINGS = (
    _HUMAN_ONLY_END + " The gate's own code for this fact is `class-human-only`.",
    _HUMAN_ONLY_END
    + " An open window does not reach it: the window suspends what the policy DECIDES, and a human-only class is"
    " one the policy reserves to human hands, which a window opened by a human does not lend to an agent"
    " (SPEC.md §11.1 invariant 9).",
)
#: `FETCH_DOLLAR_WORD_REMEDY`, appended after a space only when the segment's rule is `fetch-output-unknown`.
FETCH_REMEDY = (
    "Remedy: a word that starts with `$` stands where curl and wget read options, so its value could turn it "
    "into `-o <path>` and the download's output cannot be known. If that word is the URL, pass it as the value "
    'of `--url` (`curl --url "$VAR/..."`), which keeps the output known; wget has no `--url`, so use '
    "`curl --url` instead."
)
FETCH_RULE = "fetch-output-unknown"


def block_class(message: Any) -> Optional[str]:
    """The refusal code at the start of a block message, or None."""
    if not isinstance(message, str):
        return None
    head = _HOOK_HEAD.match(message)
    if head is not None:
        code, member = head.group(1), head.group(2)
        if (code == GATE_FAMILY) != (member is not None):
            return None
        return code if CLASS_PATTERN.match(code) else None
    if message == _SHIM_UNREACHABLE or message.startswith(_SHIM_UNREACHABLE + ": "):
        return SHIM_FACADE_UNREACHABLE
    if _AV_APPROVAL_UNVERIFIED.fullmatch(message):
        return AV_APPROVAL_UNVERIFIED
    return None


def block_rule(message: Any) -> Optional[str]:
    """The classifier rule a block message names in one of its two fixed forms, or None."""
    if not isinstance(message, str):
        return None
    if message.startswith(SANDBOX_HEAD):
        for tail in SANDBOX_TAILS:
            if message.endswith(tail):
                named = message[len(SANDBOX_HEAD) : len(message) - len(tail)]
                found = _SANDBOX_RULE.search(named)
                # Something must be named before ` (rule `: the head never runs into it.
                if found is not None and found.start() > 0:
                    return found.group(1)
                return None
        return None
    if message.startswith(HUMAN_ONLY_HEAD):
        for ending in HUMAN_ONLY_ENDINGS:
            if message.endswith(ending + " " + FETCH_REMEDY):
                return FETCH_RULE
    return None


def block_fields(status: Optional[str], error_type: Optional[str], message: Any) -> Optional[dict]:
    """`{"block_rule", "block_class"}` for a call a pre-call hook blocked, else None (add no keys).

    `status` is the normalised status. A class and a rule are only paired from
    one message: a rule is kept only when the class is the one its form belongs to.
    """
    if status != BLOCKED_STATUS or error_type != PLUGIN_BLOCK:
        return None
    try:
        cls = block_class(message)
        rule = block_rule(message) if cls in (SANDBOX_CLASS, HUMAN_ONLY_CLASS) else None
    except Exception:  # noqa: BLE001 - pure and total; a surprise is a null, never a lost event
        cls, rule = None, None
    if rule is not None and not RULE_PATTERN.match(rule):
        rule = None
    if cls is not None and not CLASS_PATTERN.match(cls):
        cls = None
    return {"block_rule": rule, "block_class": cls}


__all__ = [
    "AV_APPROVAL_UNVERIFIED",
    "FETCH_REMEDY",
    "FETCH_RULE",
    "GATE_FAMILY",
    "HUMAN_ONLY_CLASS",
    "HUMAN_ONLY_ENDINGS",
    "HUMAN_ONLY_HEAD",
    "PLUGIN_BLOCK",
    "SANDBOX_CLASS",
    "SANDBOX_HEAD",
    "SANDBOX_TAILS",
    "SHIM_FACADE_UNREACHABLE",
    "block_class",
    "block_fields",
    "block_rule",
]
