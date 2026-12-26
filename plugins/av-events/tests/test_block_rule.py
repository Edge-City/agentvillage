"""`tool.call` `block_rule` / `block_class`: which approval rule refused a blocked call, ids only.

The forms below are approval.md's own (approval-md `src/cli/hook.ts` and
`src/core/policy-match.ts` at v0.4.8, unchanged at v0.4.9, v0.4.10 and v0.4.12), with made-up
commands. v0.4.10 adds no deny code and no deny site; the one new refusal it
writes to a Hermes agent is a new detail under `hook-unclassified` (an
environment assignment in front of a reader, `src/core/command-class.ts`
`readerAssignmentRefusal`), held below too. `test_the_gate_refusal_format_has_not_moved` holds the gate's source
lines themselves and fails loudly when the parser stops reading them.
With `AV_APPROVAL_MD_CORE_DIR` naming an approval-md checkout (local runs; CI
has none and skips), the same lines are looked up in that checkout's source,
and, when `bun` and the checkout's dependencies are there, the gate's own
formatter builds the messages the parser reads.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

SESSION = "sess-block"


def _repo_root() -> Path:
    """The overlay checkout this file sits in: the nearest folder up holding pytest.ini and this plugin."""
    here = Path(__file__).resolve()
    for folder in here.parents:
        if (folder / "pytest.ini").is_file() and (folder / "plugins" / "av-events" / "__init__.py").is_file():
            return folder
    raise AssertionError(f"no overlay checkout above {here}")


REPO = _repo_root()

#: The ingest schema's patterns for the two fields (copied; the parser must never return anything else).
RULE_PATTERN = re.compile(r"^[a-z][a-z0-9_.-]{0,63}$")
CLASS_PATTERN = re.compile(r"^(?:[a-z][a-z0-9_.-]{0,63}|hook-gate-refused:[a-z0-9][a-z0-9_.-]{0,63})$")

#: approval.md `HOOK_DENY_CODES` at v0.4.8 (22), `hook-deadline` from v0.4.9, and `hook-interrupted`
#: (the hook's signal refusal) and v0.4.9's `hook-window-guarded-write`, both written outside that list.
#: The same 23 list members and the same two outside it at v0.4.10 and v0.4.12.
HOOK_CODES = (
    "hook-unclassified",
    "hook-class-human-only",
    "hook-harness-launch-unruled",
    "hook-opaque",
    "hook-unparseable",
    "hook-rejected",
    "hook-revoked",
    "hook-expired",
    "hook-withdrawn",
    "hook-timeout",
    "hook-harness-cap-too-short",
    "hook-grant-unverified",
    "hook-sandbox-required",
    "hook-policy-unavailable",
    "hook-log-unreachable",
    "hook-unsupported-execution-context",
    "hook-muse-contributor-model",
    "hook-hermes-execute-code-unbound",
    "hook-exec-code-custody-unattested",
    "hook-exec-code-unreadable",
    "hook-io",
    "hook-deadline",
    "hook-interrupted",
    "hook-window-guarded-write",
)

# ---------------------------------------------------------------------------
# The gate's source, verbatim (approval-md, the public approval.md project, at tag v0.4.8; the same
# bytes at v0.4.9, v0.4.10 and v0.4.12, except `SRC_ASSIGNMENT`, new at v0.4.10). CI reads only this
# copy, never a gate checkout, so it cannot see a new gate's
# wording by itself: `test_the_repos_gate_pins_are_versions_these_lines_were_checked_at` goes red when
# a pin moves to a version not in `CHECKED_AT`, and stays red until these lines are re-checked against
# that version's source.
# ---------------------------------------------------------------------------

#: The approval-md versions whose source these lines were checked against (with the two
#: AV_APPROVAL_MD_CORE_DIR tests below, run on a checkout at each tag). When a pin moves, re-check the
#: refusal forms against that version's source (run this file with AV_APPROVAL_MD_CORE_DIR naming a
#: checkout at the new tag, with its dependencies and bun), then add the version here.
CHECKED_AT = ("0.4.8", "0.4.9", "0.4.10", "0.4.12")

#: src/cli/hook.ts, `deny()`: every Hermes refusal is `{action: "block", message: "<code>: <detail>"}`.
SRC_DENY = 'streams.out(decision("deny", `${code}: ${detail}`, harness));'
#: src/cli/hook.ts, `REQUIRE_SANDBOX_ENV`.
SRC_SANDBOX_ENV = 'export const REQUIRE_SANDBOX_ENV = "APPROVAL_HOOK_REQUIRE_SANDBOX";'
#: src/cli/hook.ts, `sandboxRequirement()`'s return: the `hook-sandbox-required` detail.
SRC_SANDBOX = (
    "return `${REQUIRE_SANDBOX_ENV}=1, and this command runs code the runtime did not author: ${named} "
    "(rule ${first.rule}), ${external ? \"under a profile this runtime did not write, which is a permission "
    "you granted yourself\" : \"with the session's own network\"}. A command like this executes whatever is "
    "in the files it names, so its class describes what was typed rather than what will happen. Re-run it as "
    "\\`approval sandbox -- <command>\\`: it classifies the same, it is allowed the same, and it runs with no "
    "way out to the network (docs/sandboxed-exec.md). Nothing was appended.`;"
)
#: src/core/policy-match.ts, `humanOnlyRefusal()`'s four lines.
SRC_HUMAN_ONLY = (
    "`class ${actionClass} resolves to human-only (amended SPEC.md §5.2, APRV-185), so ${whatWasRefused}. ` +",
    "`A human performs this action outside agent execution: the policy reserves the class to human hands rather "
    "than routing it through the gate, so there is no approval to seek, no approver to ask, and no token that "
    "could exist for it. ` +",
    "`This is not a rejection — nobody decided anything, and asking again with a better summary will get "
    "the same answer. ` +",
    "`Nothing was appended. If the class should be gated rather than reserved, amend APPROVAL.md and re-attest it.`",
)
#: src/cli/hook.ts, the two `hook-class-human-only` details that end in `fetchOutputRemedy(...)`.
SRC_HUMAN_ONLY_SITES = (
    'detail: `${humanOnlyRefusal(reserved, "this command may not run under an agent")} The gate\'s own code for '
    "this fact is \\`class-human-only\\`.${fetchOutputRemedy(described.segments, reserved)}`,",
    '`${humanOnlyRefusal(reserved, "this command may not run under an agent")} An open window does not reach '
    "it: the window suspends what the policy DECIDES, and a human-only class is one the policy reserves to human "
    "hands, which a window opened by a human does not lend to an agent (SPEC.md §11.1 invariant 9)."
    "${fetchOutputRemedy(described.segments, reserved)}`,",
)
#: src/cli/hook.ts, `fetchOutputRemedy()`: the remedy is appended, after a space, only for rule
#: `fetch-output-unknown` on a `$`-first word.
SRC_REMEDY_JOIN = 'return fired ? ` ${FETCH_DOLLAR_WORD_REMEDY}` : "";'
#: src/cli/hook.ts, `FETCH_DOLLAR_WORD_REMEDY`.
SRC_REMEDY = (
    "'Remedy: a word that starts with `$` stands where curl and wget read options, so its value could turn it "
    "into `-o <path>` and the download\\'s output cannot be known. If that word is the URL, pass it as the value "
    'of `--url` (`curl --url "$VAR/..."`), which keeps the output known; wget has no `--url`, so use '
    "`curl --url` instead.';"
)
#: src/cli/hook.ts, the deny of a line the classifier refused (`hook-${classified.code}`, the code
#: `hook-unclassified`, `hook-opaque` or `hook-unparseable`): the classifier's detail, then this.
SRC_UNCLASSIFIED = (
    "detail: `${classified.detail} (segment: ${classified.segment}). Rewrite it as a command the classifier "
    "can read, or run the effect through \\`approval run\\` with a granted token.`,"
)
#: src/core/command-class.ts, `readerAssignmentRefusal()`'s return, from v0.4.10 (#722, APRV-540): an
#: environment assignment in front of a reader leaves the segment `unclassified` (`FOO=1 cat f`), so the
#: hook refuses it as `hook-unclassified` with this detail. It names no rule.
SRC_ASSIGNMENT = (
    "return `no rule for ${assignmentHead(word.text)}… in front of ${program}: an environment assignment in "
    "front of a command can change which program runs or what it loads, and ${why}. "
    "${assignmentRemedy(name, program)}`;"
)
#: src/core/command-class.ts, `assignmentRemedy()`'s return (v0.4.10).
SRC_ASSIGNMENT_REMEDY = (
    "return `Run ${program} without the assignment; if it needs ${name}, a person sets ${name} in the "
    "environment the session starts from.`;"
)
#: The approval-md version a src/core/command-class.ts line is first in the gate's source from; the
#: lookup below holds it only at a checkout of that version or later (every other line: every version
#: in CHECKED_AT).
SRC_SINCE = {SRC_ASSIGNMENT: (0, 4, 10), SRC_ASSIGNMENT_REMEDY: (0, 4, 10)}
#: Hermes Agent v2026.9.24 hermes_cli/plugins_dispatch.py `_policy_error_block_directive`: a raising
#: fail-closed `pre_tool_call` callback (av-approval's backstop) becomes this block message.
HERMES_RAISED = '{hook_name} plugin callback {callback_name} raised {exc_type}: {exc_text}'


def _template_text(js: str) -> str:
    """A JS template literal's body with its escaped backticks unescaped."""
    return js.replace("\\`", "`")


def _render(js: str, values: dict[str, str]) -> str:
    out = _template_text(js)
    for name, value in values.items():
        out = out.replace("${" + name + "}", value)
    assert "${" not in out, f"unfilled placeholder in {out!r}"
    return out


def _deny(code: str, detail: str) -> str:
    body = re.search(r"`(.*)`", SRC_DENY).group(1)
    return _render(body, {"code": code, "detail": detail})


def _sandbox(named: str, rule: str, external: bool) -> str:
    body = re.search(r"return `(.*)`;$", SRC_SANDBOX).group(1)
    choice = re.search(r"\$\{external \? \"([^\"]*)\" : \"([^\"]*)\"\}", body)
    body = body[: choice.start()] + choice.group(1 if external else 2) + body[choice.end() :]
    env = re.search(r'"([A-Z_]+)"', SRC_SANDBOX_ENV).group(1)
    return _deny("hook-sandbox-required", _render(body, {"REQUIRE_SANDBOX_ENV": env, "named": named, "first.rule": rule}))


def _remedy() -> str:
    return re.search(r"^'(.*)';$", SRC_REMEDY).group(1).replace("\\'", "'")


def _human_only(action_class: str, site: int, remedy: bool) -> str:
    refusal = "".join(re.search(r"`(.*)`", line).group(1) for line in SRC_HUMAN_ONLY)
    refusal = _render(refusal, {"actionClass": action_class, "whatWasRefused": "this command may not run under an agent"})
    body = re.search(r"`(.*)`", SRC_HUMAN_ONLY_SITES[site]).group(1)
    joined = re.search(r"\? `(.*)` :", SRC_REMEDY_JOIN).group(1)
    tail = _render(joined, {"FETCH_DOLLAR_WORD_REMEDY": _remedy()}) if remedy else ""
    body = body.replace('${humanOnlyRefusal(reserved, "this command may not run under an agent")}', refusal)
    body = body.replace("${fetchOutputRemedy(described.segments, reserved)}", tail)
    return _deny("hook-class-human-only", _template_text(body))


def _unclassified(detail: str, segment: str) -> str:
    body = re.search(r"^detail: `(.*)`,$", SRC_UNCLASSIFIED).group(1)
    return _deny("hook-unclassified", _render(body, {"classified.detail": detail, "classified.segment": segment}))


def _assignment(name: str, program: str, why: str, segment: str) -> str:
    """The v0.4.10 refusal of `<name>=… <program> …` (#722), as the hook writes it to Hermes."""
    remedy = _render(re.search(r"^return `(.*)`;$", SRC_ASSIGNMENT_REMEDY).group(1), {"program": program, "name": name})
    body = re.search(r"^return `(.*)`;$", SRC_ASSIGNMENT).group(1)
    detail = _render(
        body,
        {"assignmentRemedy(name, program)": remedy, "assignmentHead(word.text)": f"{name}=", "program": program, "why": why},
    )
    return _unclassified(detail, segment)


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture()
def br(plugin):
    return __import__(f"{plugin.__name__}._block_rule", fromlist=["_block_rule"])


@pytest.fixture()
def live(plugin, ctx, monkeypatch):
    monkeypatch.setenv("AV_EVENTS_TOKEN", "test-token")
    plugin.register(ctx)
    ctx.fire("on_session_start", session_id=SESSION, model="m", platform="telegram")
    return plugin


def fire(ctx, *, status="blocked", error_type="plugin_block", error_message=None, call_id="call-1", tool_name="terminal"):
    ctx.fire(
        "post_tool_call",
        session_id=SESSION,
        task_id="task-1",
        turn_id="turn-1",
        tool_name=tool_name,
        args={"command": "make deploy-everything"},
        result=json.dumps({"error": error_message}) if status == "blocked" else '{"ok": true}',
        tool_call_id=call_id,
        api_request_id="req-1",
        duration_ms=0 if status == "blocked" else 120,
        status=status,
        error_type=error_type,
        error_message=error_message,
    )


def tool_calls(av, plugin):
    return [e for e in av.read_buffer(plugin._COLLECTOR) if e["event_type"] == "tool.call"]


def both(br, message):
    fields = br.block_fields("blocked", "plugin_block", message)
    return fields["block_class"], fields["block_rule"]


# ---------------------------------------------------------------------------
# Every refusal form the gate writes
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("code", HOOK_CODES)
def test_every_hook_code_is_the_class_and_names_no_rule(br, code):
    message = f"{code}: something about `frobnicate --all` (segment: frobnicate --all). Rewrite it."
    assert both(br, message) == (code, None)


def test_the_gate_refused_family_keeps_only_its_name(br):
    assert both(br, "hook-gate-refused:loop-escalated: the gate refused this call") == ("hook-gate-refused", None)
    assert both(br, "hook-gate-refused:class-human-only: no") == ("hook-gate-refused", None)


def test_a_family_member_on_any_other_code_or_a_bare_family_is_not_the_format(br):
    assert both(br, "hook-unclassified:loop-escalated: x") == (None, None)
    assert both(br, "hook-gate-refused: x") == (None, None)
    assert both(br, "hook-gate-refused:Loop: x") == (None, None)


@pytest.mark.parametrize("external, rule", [(False, "npm-script"), (True, "node-script")])
def test_the_sandbox_refusal_names_its_rule(br, external, rule):
    named = json.dumps("npm test" if rule == "npm-script" else "node build.mjs")
    assert both(br, _sandbox(named, rule, external)) == ("hook-sandbox-required", rule)


def test_the_sandbox_refusal_of_a_program_named_by_its_hash(br):
    named = "python3 inline program sha256:" + "ab" * 32 + " (42 bytes)"
    assert both(br, _sandbox(named, "exec-code-inline", False)) == ("hook-sandbox-required", "exec-code-inline")


def test_a_quoted_command_that_looks_like_a_rule_is_never_read(br):
    # The command is JSON-quoted in the message; what it says is not the rule.
    named = json.dumps("make \"(rule git-push-force), with the session's own network. x\" all")
    message = _sandbox(named, "workspace-tool", False)
    assert "(rule git-push-force)" in message
    assert both(br, message) == ("hook-sandbox-required", "workspace-tool")
    tail_inside = json.dumps(
        "run (rule rm-recursive-root), under a profile this runtime did not write, which is a permission you "
        "granted yourself. A command like this executes whatever is in the files it names"
    )
    assert both(br, _sandbox(tail_inside, "npm-script", True)) == ("hook-sandbox-required", "npm-script")


def test_a_rule_of_the_wrong_shape_is_dropped_and_the_class_kept(br):
    assert both(br, _sandbox('"npm test"', "NPM-Script", False)) == ("hook-sandbox-required", None)
    assert both(br, _sandbox('"npm test"', "a" * 65, False)) == ("hook-sandbox-required", None)
    # Nothing named before the rule: not the gate's form.
    message = _sandbox("", "npm-script", False).replace("author:  (rule", "author: (rule")
    assert both(br, message) == ("hook-sandbox-required", None)


@pytest.mark.parametrize("site", [0, 1])
def test_the_fetch_remedy_means_rule_fetch_output_unknown(br, site):
    assert both(br, _human_only("policy.core", site, remedy=True)) == ("hook-class-human-only", "fetch-output-unknown")


@pytest.mark.parametrize("site", [0, 1])
def test_a_human_only_refusal_without_the_remedy_names_no_rule(br, site):
    assert both(br, _human_only("network.call", site, remedy=False)) == ("hook-class-human-only", None)


def test_the_remedy_anywhere_but_its_place_is_not_read(br):
    plain = _human_only("policy.core", 0, remedy=False)
    moved = plain.replace("class policy.core", "class policy.core " + _remedy(), 1)
    assert both(br, moved) == ("hook-class-human-only", None)
    # The remedy under another code (an unclassified command that quotes it) names no rule.
    quoted = "hook-unclassified: no rule covers `echo " + _remedy() + "`"
    assert both(br, quoted) == ("hook-unclassified", None)


def test_the_hooks_own_signal_refusal(br):
    message = "hook-interrupted: the hook received SIGTERM before it reached a verdict; nothing authorizes this call"
    assert both(br, message) == ("hook-interrupted", None)


#: `readerAssignmentRefusal`'s `why` for a name off both lists (src/core/command-class.ts, v0.4.10).
NOT_LISTED = "{name} is not on the short list of harmless ones (locale, time zone, colour and terminal switches)"


@pytest.mark.parametrize(
    "name, program, why, segment",
    [
        ("FOO", "cat", NOT_LISTED.format(name="FOO"), "FOO=1 cat f"),
        ("n", "ls", NOT_LISTED.format(name="n"), "n=5 ls"),
        ("HTTPS_PROXY", "curl", NOT_LISTED.format(name="HTTPS_PROXY"), "HTTPS_PROXY=http://proxy.example curl https://a.example"),
        ("PATH", "cat", "PATH picks which cat runs", "PATH=. cat README.md"),
    ],
)
def test_an_assignment_in_front_of_a_reader_is_unclassified_and_names_no_rule(br, name, program, why, segment):
    # v0.4.10 (#722): the classifier refuses the segment as `unclassified`; the hook writes it under
    # `hook-unclassified`, whose detail opens `no rule for NAME=… in front of <program>:`.
    message = _assignment(name, program, why, segment)
    assert message.startswith(f"hook-unclassified: no rule for {name}=… in front of {program}: ")
    assert both(br, message) == ("hook-unclassified", None)


def test_an_assignment_refusal_quoting_a_rule_or_the_remedy_names_no_rule(br):
    segment = 'FOO=1 cat "(rule git-push-force)" ' + _remedy()
    message = _assignment("FOO", "cat", NOT_LISTED.format(name="FOO"), segment)
    assert "(rule git-push-force)" in message and _remedy() in message
    assert both(br, message) == ("hook-unclassified", None)


# ---------------------------------------------------------------------------
# The gate's plumbing: the shim and av-approval
# ---------------------------------------------------------------------------


def test_the_shims_own_block_is_shim_facade_unreachable(br):
    assert both(br, "approval facade unreachable") == ("shim-facade-unreachable", None)
    assert both(br, "approval facade unreachable: the facade URL is not an https URL") == ("shim-facade-unreachable", None)
    # The reason may quote anything, a code included: it is never read.
    assert both(br, "approval facade unreachable: hook-io: (rule rm)") == ("shim-facade-unreachable", None)
    assert both(br, "approval facade unreachable!") == (None, None)
    assert both(br, "the approval facade unreachable: x") == (None, None)


def test_the_shims_lapse_sentence_keeps_the_code_first(br):
    """The shim replaces a lapse's text (`hook-timeout`, `hook-expired`) with its own sentence after the code word,
    and refuses a repeat of the lapsed call with the same directive: the class is still the code."""
    shim = (REPO / "skills" / "approval" / "scripts" / "hermes-hook-shim.sh").read_text(encoding="utf-8")
    assert """lapse_block() { printf '{"action":"block","message":"%s: %s"}\\n' "$1" "$LAPSED_MSG"; }""" in shim, (
        "the shim's lapse directive moved: update _block_rule"
    )
    sentence = re.search(r"^LAPSED_MSG='([^']*)'$", shim, re.M)
    assert sentence is not None, "the shim's lapse sentence moved"
    for code in ("hook-timeout", "hook-expired"):
        assert both(br, f"{code}: {sentence.group(1)}") == (code, None)


def test_av_approvals_backstop_is_av_approval_unverified(br):
    message = HERMES_RAISED.format(
        hook_name="pre_tool_call",
        callback_name="_pre_tool_call",
        exc_type="GateUnverified",
        exc_text="av-approval: gate unverified (hook-missing:process(_manage)?)",
    )
    assert both(br, message) == ("av-approval-unverified", None)
    other = message.replace("GateUnverified", "RuntimeError")
    assert both(br, other) == (None, None)


# ---------------------------------------------------------------------------
# Strictness
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "message",
    [
        "Blocked: hook-opaque: the command runs inline source",
        " hook-opaque: leading space",
        "hook-opaque:no space after the colon",
        "hook-opaque",
        "HOOK-OPAQUE: shouting",
        "hook-: empty code",
        "hook-opaque-: trailing hyphen",
        "hook /home/agent/.hermes/agent-hooks/hermes-hook-shim.sh failed closed: timed out after 300s",
        "Blocked by shell hook.",
        "pre_tool_call plugin callback timed out or is still running",
        "BLOCKED: plugin approval required for terminal",
        "Tool 'terminal' denied",
        "",
    ],
)
def test_a_message_not_in_the_gates_form_gives_nothing(br, message):
    assert both(br, message) == (None, None)


def test_the_overlays_other_guards_give_nothing(plugin, br):
    guard = __import__(f"{plugin.__name__}._edgeos_guard", fromlist=["_edgeos_guard"])
    assert both(br, guard.REFUSAL) == (None, None)


def test_a_code_quoted_inside_another_refusal_is_not_read(br):
    message = "hook-unclassified: no rule covers `echo hook-sandbox-required: x (rule git-push-force)` (segment: echo)"
    assert both(br, message) == ("hook-unclassified", None)


def test_an_unknown_code_of_the_right_shape_is_sent_and_any_other_dropped(br):
    # Ingest pools a token-shaped value it does not list to `other`; a value of any other shape it refuses,
    # so the parser never sends one.
    assert both(br, "hook-brand-new-refusal: x") == ("hook-brand-new-refusal", None)
    assert both(br, "hook-" + "x" * 60 + ": too long") == (None, None)
    assert both(br, "hook-Brand-new: x") == (None, None)


@pytest.mark.parametrize("message", [None, 42, b"hook-opaque: x", ["hook-opaque: x"], {"m": 1}])
def test_a_message_that_is_not_text_gives_nothing(br, message):
    assert both(br, message) == (None, None)


def test_only_a_plugin_block_gets_the_keys(br):
    message = "hook-opaque: x"
    assert br.block_fields("blocked", "plugin_block", message) == {"block_rule": None, "block_class": "hook-opaque"}
    for status, error_type in [
        ("ok", None),
        ("error", "tool_error"),
        ("error", "plugin_block"),
        ("blocked", "tool_scope_block"),
        ("blocked", "guardrail_block"),
        ("blocked", "edit_approval_denied"),
        ("blocked", None),
        (None, "plugin_block"),
    ]:
        assert br.block_fields(status, error_type, message) is None, (status, error_type)


def test_every_value_the_parser_returns_matches_the_ingest_patterns(br):
    messages = [f"{code}: x" for code in HOOK_CODES] + [
        "hook-gate-refused:loop-escalated: x",
        _sandbox('"npm test"', "npm-script", False),
        _human_only("policy.core", 0, remedy=True),
        "approval facade unreachable",
    ]
    for message in messages:
        cls, rule = both(br, message)
        assert cls is not None and CLASS_PATTERN.match(cls), message
        assert rule is None or RULE_PATTERN.match(rule), message


# ---------------------------------------------------------------------------
# Format drift: the gate's own lines
# ---------------------------------------------------------------------------


def test_the_gate_refusal_format_has_not_moved(br):
    """Messages rendered from the gate's source lines above must parse. When this fails, approval.md's
    refusal format moved (or the parser did): re-read src/cli/hook.ts and src/core/policy-match.ts at the
    new pin, update the SRC_* lines and `_block_rule`, or every blocked call ships null ids."""
    cases = [
        (_deny("hook-opaque", "python3 runs inline source (segment: python3 -c 'print(1)')."), ("hook-opaque", None)),
        (_deny("hook-gate-refused:loop-escalated", "the gate refused"), ("hook-gate-refused", None)),
        (_sandbox('"npm test"', "npm-script", False), ("hook-sandbox-required", "npm-script")),
        (_sandbox('"node x.mjs"', "node-script", True), ("hook-sandbox-required", "node-script")),
        (_human_only("policy.core", 0, remedy=True), ("hook-class-human-only", "fetch-output-unknown")),
        (_human_only("policy.core", 1, remedy=True), ("hook-class-human-only", "fetch-output-unknown")),
        (_human_only("policy.core", 0, remedy=False), ("hook-class-human-only", None)),
        (_unclassified("no rule covers frobnicate", "frobnicate --all"), ("hook-unclassified", None)),
        (_assignment("FOO", "cat", NOT_LISTED.format(name="FOO"), "FOO=1 cat f"), ("hook-unclassified", None)),
    ]
    for message, expected in cases:
        got = both(br, message)
        assert got == expected, (
            "approval.md's refusal format no longer parses: the tool.call block ids would ship as nulls.\n"
            f"message: {message!r}\nexpected (class, rule): {expected}\ngot: {got}"
        )


def test_the_shim_and_av_approval_still_write_what_the_parser_reads():
    shim = (REPO / "skills" / "approval" / "scripts" / "hermes-hook-shim.sh").read_text(encoding="utf-8")
    assert 'reason="approval facade unreachable: $1"' in shim, "the shim's block reason moved: update _block_rule"
    assert '{"action":"block","message":"approval facade unreachable"}' in shim, "the shim's fixed block moved"
    backstop = (REPO / "plugins" / "av-approval" / "__init__.py").read_text(encoding="utf-8")
    assert 'UNVERIFIED_FMT = "av-approval: gate unverified ({code})"' in backstop, "av-approval's message moved"
    assert "class GateUnverified(" in backstop, "av-approval's exception was renamed: update _block_rule"


#: Every file in this repo that pins the approval-md version a box runs or the overlay is checked
#: against, with the one line that holds it. (box-image/approval-md/README.md's record and the
#: package-lock root are held equal to pins.env by box-image/tests; scripts/approval-class-diff.sh
#: reads APPROVAL_MD_PINNED; av-approval's CORE_VERSION is a label for one commit read for receipts.)
GATE_PINS = (
    ("box-image/pins.env", re.compile(r"^APPROVAL_MD_VERSION=(.*)$", re.M)),
    ("scripts/tests/fetch-url-shape.test.ts", re.compile(r'^export const APPROVAL_MD_PINNED = "([^"]*)";$', re.M)),
)


def test_the_repos_gate_pins_are_versions_these_lines_were_checked_at():
    for relative, line in GATE_PINS:
        path = REPO / relative
        assert path.is_file(), f"{relative} is gone: find where the approval-md pin moved and read it here"
        found = line.findall(path.read_text(encoding="utf-8"))
        assert len(found) == 1, f"{relative}: expected one approval-md pin line, found {len(found)}"
        version = found[0]
        assert version in CHECKED_AT, (
            f"{relative} pins approval-md {version}, but the refusal forms in this file were checked only at "
            f"{', '.join(CHECKED_AT)}. Re-check the refusal forms against {version}'s source (run this file "
            f"with AV_APPROVAL_MD_CORE_DIR naming an approval-md checkout at v{version}, with its "
            f"dependencies and bun, and fix the SRC_* lines and _block_rule until it passes), then add "
            f"{version} to CHECKED_AT."
        )


CORE = os.environ.get("AV_APPROVAL_MD_CORE_DIR", "")
HAVE_CORE = CORE != "" and (Path(CORE) / "src" / "cli" / "hook.ts").is_file()


def _core_version() -> tuple[int, ...]:
    """The checkout's approval-md version, from its package.json (`0.4.10` -> (0, 4, 10))."""
    version = json.loads((Path(CORE) / "package.json").read_text(encoding="utf-8"))["version"]
    return tuple(int(part) for part in re.match(r"^(\d+)\.(\d+)\.(\d+)", version).groups())


@pytest.mark.skipif(not HAVE_CORE, reason="AV_APPROVAL_MD_CORE_DIR names no approval-md checkout (as in CI)")
def test_the_gate_source_still_holds_these_lines():
    # Presence only: a new site that writes a variant of these forms (a third human-only site, say) is
    # not found here; the real-formatter test below and a read of the new tag's deny sites cover that.
    hook = (Path(CORE) / "src" / "cli" / "hook.ts").read_text(encoding="utf-8")
    policy = (Path(CORE) / "src" / "core" / "policy-match.ts").read_text(encoding="utf-8")
    classifier = (Path(CORE) / "src" / "core" / "command-class.ts").read_text(encoding="utf-8")
    for line in (SRC_DENY, SRC_SANDBOX_ENV, SRC_SANDBOX, SRC_REMEDY_JOIN, SRC_REMEDY, *SRC_HUMAN_ONLY_SITES, SRC_UNCLASSIFIED):
        assert line in hook, f"approval.md src/cli/hook.ts no longer holds: {line[:120]}..."
    for line in SRC_HUMAN_ONLY:
        assert line in policy, f"approval.md src/core/policy-match.ts no longer holds: {line[:120]}..."
    version = _core_version()
    for line, since in SRC_SINCE.items():
        if version >= since:
            assert line in classifier, f"approval.md src/core/command-class.ts no longer holds: {line[:120]}..."


#: Builds the messages with the gate's own functions; argv[2] is the checkout.
REAL_FORMATTER = r"""
const root = process.argv[2];
const hook = await import(`${root}/src/cli/hook.ts`);
const pm = await import(`${root}/src/core/policy-match.ts`);
const msg = (code, detail) => JSON.parse(hook.harnessBlockDirective(code, detail, "hermes").stdout.trim()).message;
const env = { APPROVAL_HOOK_REQUIRE_SANDBOX: "1" };
const seg = (rule, text, sandbox) => ({ text, class: "exec.local", rule, sandbox });
const quoted = 'make "(rule git-push-force), with the session\'s own network. x" all';
const fetch = [{ text: 'curl "$X/y"', class: "policy.core", rule: "fetch-output-unknown", path: "$X/y" }];
const refusal = pm.humanOnlyRefusal("policy.core", "this command may not run under an agent");
// The classifier's own answer for an assignment in front of a reader: refused from v0.4.10 (#722),
// a read before it (null here). The words after the detail are the hook's site (SRC_UNCLASSIFIED).
const cc = await import(`${root}/src/core/command-class.ts`);
const assigned = cc.classifyCommand("FOO=1 cat f");
const out = {
  assignment: assigned.ok ? null : msg(`hook-${assigned.code}`, `${assigned.detail} (segment: ${assigned.segment}). Rewrite it as a command the classifier can read, or run the effect through \`approval run\` with a granted token.`),
  codes: [...hook.HOOK_DENY_CODES],
  opaque: msg("hook-opaque", "python3 runs inline source (segment: python3 -c 1)"),
  family: msg("hook-gate-refused:loop-escalated", "the gate refused"),
  interrupted: JSON.parse(hook.hermesInterruptedDirective("SIGTERM").trim()).message,
  sandbox: msg("hook-sandbox-required", hook.sandboxRequirement([seg("workspace-tool", quoted)], ["autonomous"], env)),
  sandbox_external: msg("hook-sandbox-required", hook.sandboxRequirement([seg("node-script", "node x.mjs", "external")], ["autonomous"], env)),
  human_only_fetch: msg("hook-class-human-only", `${refusal} The gate's own code for this fact is \`class-human-only\`.${hook.fetchOutputRemedy(fetch, "policy.core")}`),
  human_only: msg("hook-class-human-only", `${refusal} The gate's own code for this fact is \`class-human-only\`.${hook.fetchOutputRemedy([], "policy.core")}`),
};
process.stdout.write(JSON.stringify(out));
"""


@pytest.mark.skipif(
    not (HAVE_CORE and shutil.which("bun") and (Path(CORE) / "node_modules").is_dir()),
    reason="needs AV_APPROVAL_MD_CORE_DIR (an approval-md checkout with its dependencies) and bun",
)
def test_the_gates_own_formatter_parses(br, tmp_path):
    script = tmp_path / "real_formatter.mjs"
    script.write_text(REAL_FORMATTER, encoding="utf-8")
    done = subprocess.run(["bun", str(script), str(Path(CORE).resolve())], capture_output=True, text=True, timeout=120)
    assert done.returncode == 0, done.stderr[-2000:]
    real = json.loads(done.stdout)
    for code in real["codes"]:
        if code == "hook-gate-refused":
            continue
        assert both(br, f"{code}: x") == (code, None), code
    assert both(br, real["opaque"]) == ("hook-opaque", None)
    assert both(br, real["family"]) == ("hook-gate-refused", None)
    assert both(br, real["interrupted"]) == ("hook-interrupted", None)
    assert both(br, real["sandbox"]) == ("hook-sandbox-required", "workspace-tool")
    assert both(br, real["sandbox_external"]) == ("hook-sandbox-required", "node-script")
    assert both(br, real["human_only_fetch"]) == ("hook-class-human-only", "fetch-output-unknown")
    assert both(br, real["human_only"]) == ("hook-class-human-only", None)
    if _core_version() >= (0, 4, 10):
        expected = _assignment("FOO", "cat", NOT_LISTED.format(name="FOO"), "FOO=1 cat f")
        assert real["assignment"] == expected, "the #722 refusal moved: update SRC_ASSIGNMENT and its test"
        assert both(br, real["assignment"]) == ("hook-unclassified", None)
    else:
        assert real["assignment"] is None, "this core refuses `FOO=1 cat f` before v0.4.10"


# ---------------------------------------------------------------------------
# Through the plugin: the tool.call event
# ---------------------------------------------------------------------------

#: The `tool.call` keys before this change, in order (a non-blocked call must still carry exactly these).
KEYS_BEFORE = [
    "tool_name",
    "tool_category",
    "args_hash",
    "result_hash",
    "ok",
    "status",
    "latency_ms",
    "receipt",
    "error_type",
    "operation",
    "target_system",
    "category_version",
    "args_length",
    "result_length",
]


def test_a_blocked_call_carries_the_ids_and_nothing_of_the_message(live, ctx, av):
    named = json.dumps("make \"(rule git-push-force)\" deploy-to-secret-host.example")
    fire(ctx, error_message=_sandbox(named, "workspace-tool", False))
    events = tool_calls(av, live)
    assert len(events) == 1
    payload = events[0]["payload"]
    assert payload["block_class"] == "hook-sandbox-required"
    assert payload["block_rule"] == "workspace-tool"
    assert payload["status"] == "blocked" and payload["error_type"] == "plugin_block"
    blob = json.dumps(events)
    for leaked in ("secret-host", "git-push-force", "APPROVAL_HOOK_REQUIRE_SANDBOX", "Nothing was appended"):
        assert leaked not in blob, leaked


def test_a_blocked_call_the_parser_cannot_read_carries_two_nulls(live, ctx, av):
    fire(ctx, error_message="Blocked by shell hook.")
    payload = tool_calls(av, live)[0]["payload"]
    assert payload["block_rule"] is None and payload["block_class"] is None
    assert list(payload) == KEYS_BEFORE[:12] + ["block_rule", "block_class"] + KEYS_BEFORE[12:]


@pytest.mark.parametrize("mode", ["metadata", "sanitized", "full"])
def test_the_ids_leave_in_every_capture_mode(plugin, ctx, monkeypatch, av, mode):
    monkeypatch.setenv("AV_EVENTS_TOKEN", "test-token")
    monkeypatch.setenv("AV_CAPTURE", mode)
    plugin.register(ctx)
    ctx.fire("on_session_start", session_id=SESSION, model="m", platform="telegram")
    fire(ctx, error_message="hook-unclassified: no rule covers `frobnicate` (segment: frobnicate).")
    payload = tool_calls(av, plugin)[0]["payload"]
    assert payload["block_class"] == "hook-unclassified"
    assert payload["block_rule"] is None


@pytest.mark.parametrize(
    "status, error_type, error_message",
    [
        ("ok", None, None),
        ("error", "tool_error", "hook-opaque: an error that reads like a refusal"),
        ("blocked", "tool_scope_block", "hook-opaque: not the approval hook"),
        ("blocked", "guardrail_block", "approval facade unreachable"),
        ("timeout", None, None),
    ],
)
def test_any_other_call_is_unchanged(live, ctx, av, status, error_type, error_message):
    fire(ctx, status=status, error_type=error_type, error_message=error_message)
    payload = tool_calls(av, live)[0]["payload"]
    assert list(payload) == KEYS_BEFORE
    assert "block_rule" not in payload and "block_class" not in payload


def test_a_non_blocked_payload_is_byte_identical_with_or_without_a_message(plugin):
    tools = __import__(f"{plugin.__name__}._tools", fromlist=["_tools"])
    args = ("terminal", {"command": "ls"}, "{}", "ok", 12, None, "sanitized", lambda text: "h")
    before = tools.tool_call_payload(*args)
    after = tools.tool_call_payload(*args, error_message="hook-opaque: x")
    assert json.dumps(before) == json.dumps(after)
    assert list(before) == KEYS_BEFORE


def _raises(*_args, **_kwargs):
    raise RuntimeError("a parser surprise")


@pytest.mark.parametrize(
    "broken, message",
    [
        ("block_class", "hook-opaque: x"),
        # A sandbox refusal is the class whose rule is read, so `block_rule` is reached.
        ("block_rule", _sandbox('"npm test"', "npm-script", False)),
    ],
)
def test_a_parser_that_raises_costs_the_event_nothing(live, ctx, av, br, monkeypatch, broken, message):
    monkeypatch.setattr(br, broken, _raises)
    assert br.block_fields("blocked", "plugin_block", message) == {"block_rule": None, "block_class": None}
    fire(ctx, error_message=message)
    events = tool_calls(av, live)
    assert len(events) == 1
    payload = events[0]["payload"]
    assert payload["block_rule"] is None and payload["block_class"] is None
    assert list(payload) == KEYS_BEFORE[:12] + ["block_rule", "block_class"] + KEYS_BEFORE[12:]
    assert payload["status"] == "blocked" and payload["error_type"] == "plugin_block"
