"""Telegram tool-progress lines name the tool, never the command (RC28); Hermes's
turn-hold and aux-fallback compaction notices stay out of the chat (rc42); its
model-fallback notice reads in plain words (HOT-RASOOL); a reply line that is only an
ask_odin frame tag is dropped.

Hermes v2026.9.24 composes each "new"/"all" progress line in
``gateway/run_turn_runner.py`` (``_progress_build_message``, 292-300) from
``agent.display``: ``get_tool_verb(name)`` reads ``_TOOL_VERBS`` and
``verb_drops_preview(name)`` reads ``_TOOL_VERBS_NO_PREVIEW``, both at call time
(``agent/display.py`` 503-516, 551-564; the runner imports them lazily). A tool
with a verb in the no-preview set renders as ``<emoji> <verb>``; with a verb
only, ``<emoji> <verb> <40-char preview>``; with no verb,
``<emoji> <name>: "<preview>"``. No config key reaches those tables, so this
plugin extends them once, at ``register()``:

* ``_TOOL_VERBS_NO_PREVIEW`` gains the built-ins whose preview is a shell
  command, code, a path, memory text or a task (``NO_PREVIEW_BUILTINS``), but
  only those that have a verb in ``_TOOL_VERBS`` (a name without one would
  still print its preview), plus the Village's own tools below.
* ``_TOOL_VERBS`` gains a verb for the Village's own tools (``VILLAGE_VERBS``):
  the Index tools under each of the three prefixes (reads "Checking Index",
  changes "Working on Index"), ``recall`` ("Looking back"), av-events'
  ``record_intention``, ``share_digest`` and ``village_vote``, and av-elicit's
  ``elicitation_record`` ("Noting that"; GC-ELICIT contract §10: the resident
  never sees that tool's name). A verb Hermes already has for a name is never
  replaced.
* ``_PREVIEW_BUILDERS`` gains one builder, for ``elicitation_record`` only
  (``PREVIEW_BUILDER_TOOLS``), that returns its verb. The line builder checks
  for a preview before it reads the verbs: a call whose arguments hold none of
  Hermes's preview keys (``build_tool_preview``, agent/display.py:451-469, keys
  :361; an ``elicitation_record`` stop carries no ``text``) has no preview and
  renders as ``<emoji> <name>...`` (run_turn_runner.py:290-291), the raw name.
  With the builder the line is ``<emoji> Noting that`` in the "new" (default)
  and "all" progress modes; ``/verbose`` shows the raw tool call by design and
  is left alone. ``elicitation_record`` always has ``kind`` and
  ``question_no``, so it never hits the no-arguments early return (:458-459).
  Other Village tools keep Hermes's preview: it also feeds tool events, Slack,
  the API progress label, ACP titles and the CLI. A builder Hermes already has
  is never replaced.
* The ``terminal`` code block, on Telegram only. Before the tables are read,
  ``_progress_build_message`` asks ``TurnRunner._progress_terminal_blocks``
  (run_turn_runner.py:238-258, called at :270, returned at :276) for a fenced
  block holding the command, built whenever the adapter's
  ``supports_code_blocks`` is true, and ``TelegramAdapter`` sets it true
  (plugins/platforms/telegram/adapter.py:483). run_turn_runner.py:246 is the
  only reader of that flag at the tag, so the flag itself could be turned off,
  but the live Telegram class cannot be reached at ``register()``: Hermes loads
  the bundled platform lazily, on first use, as ``hermes_plugins.<slug>.adapter``
  (hermes_cli/plugins_loader.py:236-281, 624-660), a different class object from
  ``plugins.platforms.telegram.adapter.TelegramAdapter``. So this plugin wraps
  that one method instead: for an adapter whose ``platform`` is ``telegram`` it
  returns ``(None, None)`` (no block), and the line falls through to the verb
  path ("Running"); every other adapter gets Hermes's own result.

* Two of Hermes's session-hygiene compaction notices, on every platform (rc42).
  Before a turn, the gateway may summarise a long session ("hygiene"); four
  outcomes post a notice to the resident's chat, each through ``GatewayTurnMixin
  ._hmwa_hygiene_notify(source, meta, message, what)`` (gateway/run_turn.py:902-910),
  which calls ``adapter.emit_warning``. This plugin drops two of them, which give
  the resident nothing to do: the turn-hold expiry, "ℹ️ Context compression
  deferred — summary still streaming. Continuing without compression this turn."
  (``what`` "compression-turnhold notice", :999-1001, text locales/en.yaml:127;
  the conversation is kept and the summary is adopted later or retried), and the
  auxiliary-model fallback ("aux-model-fallback notice", :1221-1227; its remedy,
  ``auxiliary.compression.model`` in config.yaml, is the operator's). The other
  two stay visible because their remedy is the resident's: the no-progress
  timeout ("compression-timeout warning", :1054-1061, text gateway/run.py:195-206)
  and the aborted summary ("compression-failure warning", :1210-1215) both say
  "Run /compress to try again or /new to start fresh", Hermes writes that copy
  for chat users (run.py:197-199), and both commands are in the resident command
  list (install/config.ts ``RESIDENT_SLASH_COMMANDS``). The one config key that
  reaches any of them, ``display.suppress_warning_notifications`` (default false:
  gateway/display_config.py:24, hermes_cli/config_defaults.py:897, read in
  gateway/warning_notifications.py:90-101), also hides failures a resident must
  act on (a turn-error's detail, a failed upload, a stuck-turn or aborted-turn
  notice, background-task and cron failures), so rc28 refused it (install/config.ts
  ``setCompactionSettings``) and this plugin never sets it. Instead it wraps that
  one method, fail-open: only when Hermes's method is a coroutine function, and
  a call is dropped only when its ``what`` (4th argument, or ``what=``) is a str
  that is exactly one of ``HYGIENE_NOTICES``; every other call, a near-miss label,
  a renamed or missing argument, or any error in that check, is awaited through
  Hermes's own method. Compaction itself, its cooldowns and its gateway log lines
  are untouched.

* A ``/village`` command (rc44, RESIDENT-UX): ``register()`` calls
  ``ctx.register_command("village", village_command, description=...)``
  (hermes_cli/plugins.py:658-685). The gateway runs a plugin command's handler
  before any agent turn and sends what it returns as the reply
  (gateway/run_inbound.py:1056-1080): a fixed text (``VILLAGE_TEXT``), no LLM
  call, no network. No ``args_hint``, so Hermes lists it with the plugin
  commands for Telegram's menu (hermes_cli/commands_platforms.py:89-96,
  281-297); the 67 core commands fill the 60-slot menu first, so the installer
  names ``village`` in ``platforms.telegram.extra.command_menu.priority``
  (install/av_display.ts ``configureVillageMenu``). Residents may run it:
  ``village`` is in install/config.ts ``RESIDENT_SLASH_COMMANDS``. The reply
  leaves words out for a box that lacks a feature: no Intents, Ask the
  village or Calendar line when the community's features are off (av-events
  ``_pray.box_credential``, the one Python read of the EdgeOS key and of
  ``AV_COMMUNITY_FEATURES_OFF``), and no approval bot or its Telegram link when
  the box has no Telegram (no ``TELEGRAM_BOT_TOKEN``, read only by av-events
  ``_core.telegram_offered``). A box with both, or any failure to read either,
  gets ``VILLAGE_TEXT`` as it is. On a box of a community of its own whose install left shared skills out (av-events
  ``_box_names.skills_left_out``) the reply leaves out Rolodex, Gold Stars and Decisions as well when they are not
  there, and one line is added: the Context page. A community of its own with no app address (``AV_APP_URL`` unset at
  install) is given no line that links to Edge City's app. A resident whose language is Japanese (av-events
  ``_language.fixed_words_language``) gets the same lines in Japanese.

* The first-contact note points at ``/village``, not ``/help`` (rc44). On the
  box's very first message ever (no session yet), Hermes adds a system note to
  that turn telling the agent to introduce itself and "mention that /help shows
  available commands" (gateway/run_turn.py:1418-1422), or, with
  ``onboarding.profile_build`` at its default ``ask``, the profile-build
  directive, "(mention /help shows commands)" (agent/onboarding.py:131), both
  through ``GatewayTurnMixin._hmwa_first_contact_notes(source, history,
  turn_sidecar_notes)`` (run_turn.py:1410, called at :2107). This plugin wraps
  that one method, fail-open: after Hermes's own method has run, each note it
  appended to ``turn_sidecar_notes`` has the exact phrases in
  ``FIRST_CONTACT_REWRITES`` replaced; any other text, a list it cannot find,
  or any error leaves the notes as Hermes wrote them.

* The first message ever in a private chat gets its welcome before the model is asked.
  That note asks for an introduction in the agent's own words and an offer to build a
  profile; workspace/AGENTS.md asks for the welcome script's text and nothing else; and
  both of the gates' scripts were tool calls the member had to approve. So the same wrap,
  on a box whose agent has the gates and only when Hermes has just added its note, runs
  the two scripts itself (``bun``, in ``$HERMES_HOME``, with the environment Hermes gives
  its own children), sends the welcome through the adapter the reply will use, and puts
  one note in place of Hermes's: the gates are done, this is the agent's name, this is
  the welcome they were sent, answer their message. The welcome script claims the welcome
  before it prints it, so one that the control plane already sent is not sent again. A
  send that fails hands the agent the text to begin its reply with; a script that fails
  leaves the gates to the agent, with a note that no longer contradicts them.

* The model-fallback notice reads plainly (HOT-RASOOL, 28 Oct). When the primary model fails and Hermes
  switches provider, it posts "⚠️ Model fallback: <model> via <provider> unavailable (<reason>); using
  <model> via <provider>." (agent/chat_completion_helpers.py:2103-2107) to the chat as a diagnostic status.
  A resident cannot act on model ids or an error class, and a resident left on the backup model with a
  poisoned history needs to know /new is the way out. ``display.suppress_warning_notifications`` would hide
  it, with the failures above, so instead this plugin wraps ``StatusOutputMixin._emit_status``
  (agent/status_output.py:99), the one method both delivery paths use (``_emit_pending_fallback_notice``
  :193-207, ``_flush_status_buffer`` :209-229): a str message that starts with ``FALLBACK_NOTICE_PREFIX``
  becomes ``FALLBACK_TEXT`` (or ``FALLBACK_TEXT_JA``; same str subclass, so it stays a DiagnosticText); every
  other message, and any error in that check, goes through as given. The box log keeps the model, provider and reason.

* Hermes's own fixed words follow the resident's language. Hermes v2026.9.24 has its slash commands' answers and a few
  gateway lines in several languages (``locales/*.yaml``, ``agent/i18n.py``), chosen by ``display.language``, which no
  box sets. ``apply_language`` wraps ``agent.i18n._config_language``: "ja" for a resident whose language is Japanese,
  Hermes's own answer for everyone else. Lines Hermes has in no catalogue stay English.

* A reply line that is only an ask_odin frame tag is dropped (lead L28908). ``ask_odin`` frames ODIN's answer
  in ``<odin_answer>`` ... ``</odin_answer>`` and tells the agent to copy what is between them; some models
  copied the tags into the chat too. The one hook this plugin registers, ``transform_llm_output``
  (agent/turn_finalizer.py ``apply_llm_output_transform``: the first string a hook returns wins), drops
  each line that is exactly ``<odin_answer>`` or ``</odin_answer>`` after trimming whitespace
  (``ODIN_TAG_LINES``) and returns None for every other reply, so the text goes out as written.

``web_search`` and ``web_extract`` keep their preview (the query or URL is the
useful part). Verbose mode, which a resident can pick with ``/verbose``, still
shows the full arguments (on Telegram as Hermes's JSON line rather than a code
block). Only the three tables, those four methods and that one function are touched, one command and one
hook registered; tool execution and compaction are not. A Hermes without either
verb table, or with a table of an unexpected type, or without
``_PREVIEW_BUILDERS`` (the verbs are still added; only the stop line keeps the
raw name), or without
``TurnRunner._progress_terminal_blocks``,
``GatewayTurnMixin._hmwa_hygiene_notify`` or
``GatewayTurnMixin._hmwa_first_contact_notes`` or
``StatusOutputMixin._emit_status``, or a context without
``register_command`` or ``register_hook``, has that part left alone with one log line, and a missing
module never raises. Idempotent.
"""

from __future__ import annotations

import importlib
import importlib.util
import inspect
import logging
import sys
import types
from pathlib import Path
from typing import Any, Dict, FrozenSet

logger = logging.getLogger(__name__)

#: Built-ins whose argument preview is a command, code, a path or private text.
NO_PREVIEW_BUILTINS: FrozenSet[str] = frozenset({
    "terminal", "execute_code", "read_file", "write_file", "patch", "search_files",
    "memory", "todo_list", "delegate_task", "cronjob_manage",
})

#: Index tool-name prefixes, as plugins/index-links (MCP server ``index`` in two
#: Hermes spellings, and Index's own Hermes plugin under bare names).
INDEX_TOOL_PREFIXES = ("mcp__index__", "mcp_index_", "index_")
#: The Index tools (skills/index-network/tools.md, "Tool families").
INDEX_READ_TOOLS = ("get_my_profile", "list_intents", "get_intent", "list_opportunities", "get_opportunity")
INDEX_CHANGE_TOOLS = (
    "update_my_profile", "enrich_my_profile", "create_intent", "update_intent", "pause_intent",
    "resume_intent", "archive_intent", "accept_opportunity", "reject_opportunity",
)
CHECKING_INDEX = "Checking Index"
WORKING_ON_INDEX = "Working on Index"
LOOKING_BACK = "Looking back"
NOTING_THAT = "Noting that"


def _village_verbs() -> Dict[str, str]:
    verbs: Dict[str, str] = {}
    for prefix in INDEX_TOOL_PREFIXES:
        verbs.update({prefix + name: CHECKING_INDEX for name in INDEX_READ_TOOLS})
        verbs.update({prefix + name: WORKING_ON_INDEX for name in INDEX_CHANGE_TOOLS})
    verbs["village"] = "Checking your village"
    verbs["recall"] = LOOKING_BACK  # plugins/recall TOOL_NAME
    for name in ("record_intention", "share_digest", "village_vote"):  # plugins/av-events
        verbs[name] = NOTING_THAT
    verbs["elicitation_record"] = NOTING_THAT  # plugins/av-elicit TOOL_NAME
    return verbs


#: Our own tools and their verbs.
VILLAGE_VERBS: Dict[str, str] = _village_verbs()


def apply(display: Any) -> bool:
    """Extend ``display``'s two tables in place. False (and nothing touched) when either is missing."""
    verbs = getattr(display, "_TOOL_VERBS", None)
    no_preview = getattr(display, "_TOOL_VERBS_NO_PREVIEW", None)
    if not isinstance(verbs, dict) or not isinstance(no_preview, (set, frozenset)):
        logger.info("av-display: agent.display has no _TOOL_VERBS dict and _TOOL_VERBS_NO_PREVIEW set; left as is")
        return False
    added_verbs = 0
    for name, verb in VILLAGE_VERBS.items():
        if name not in verbs:
            verbs[name] = verb
            added_verbs += 1
    wanted = {name for name in NO_PREVIEW_BUILTINS | set(VILLAGE_VERBS) if name in verbs}
    missing = len(wanted - set(no_preview))
    if missing:
        # A frozenset in Hermes 0.21.5: rebind the module attribute, keeping its type.
        display._TOOL_VERBS_NO_PREVIEW = type(no_preview)(set(no_preview) | wanted)
    added_builders = apply_preview_builders(display)
    logger.info("av-display: agent.display _TOOL_VERBS +%d, _TOOL_VERBS_NO_PREVIEW +%d, _PREVIEW_BUILDERS +%d",
                added_verbs, missing, added_builders)
    return True


def _verb_preview(verb: str) -> Any:
    def build(args: Any, max_len: Any = None) -> str:
        return verb
    return build


#: The only tool given a preview builder (GC-ELICIT contract §10). Other Village tools keep Hermes's preview,
#: which other surfaces (tool events, Slack, the API progress label, ACP titles, the CLI) also show.
PREVIEW_BUILDER_TOOLS = ("elicitation_record",)


def apply_preview_builders(display: Any) -> int:
    """For ``elicitation_record``, a preview builder returning its verb, so a call with no preview key (a stop)
    still renders ``<emoji> Noting that``, never the raw name. The number added (0 or 1)."""
    builders = getattr(display, "_PREVIEW_BUILDERS", None)
    verbs = getattr(display, "_TOOL_VERBS", None)
    no_preview = getattr(display, "_TOOL_VERBS_NO_PREVIEW", None)
    if not isinstance(builders, dict) or not isinstance(verbs, dict) or not isinstance(no_preview, (set, frozenset)):
        logger.info("av-display: agent.display has no _PREVIEW_BUILDERS dict; left as is")
        return 0
    added = 0
    for name in PREVIEW_BUILDER_TOOLS:
        verb = verbs.get(name)
        if isinstance(verb, str) and verb and name in no_preview and name not in builders:
            builders[name] = _verb_preview(verb)
            added += 1
    return added


_WRAPPED_MARK = "_av_display_wrapped"


def is_telegram(adapter: Any) -> bool:
    """Whether ``adapter`` is Hermes's Telegram adapter: ``platform`` is ``telegram`` (gateway/config.py
    ``Platform.TELEGRAM``, set in BasePlatformAdapter.__init__), whichever module the class came from."""
    platform = getattr(adapter, "platform", None)
    return getattr(platform, "value", platform) == "telegram"


def apply_terminal_blocks(runner_module: Any) -> bool:
    """Wrap ``TurnRunner._progress_terminal_blocks`` so Telegram gets no command block. False when absent."""
    runner = getattr(runner_module, "TurnRunner", None)
    original = getattr(runner, "_progress_terminal_blocks", None) if runner is not None else None
    if not callable(original):
        logger.info("av-display: gateway.run_turn_runner has no TurnRunner._progress_terminal_blocks; left as is")
        return False
    if getattr(original, _WRAPPED_MARK, False):
        return True

    # Hermes calls it as (adapter, tool_name, args, emoji) (run_turn_runner.py:270); everything after
    # the adapter passes through untouched, so a later Hermes that adds a parameter loses nothing.
    def _progress_terminal_blocks(self: Any, adapter: Any, *args: Any, **kwargs: Any) -> Any:
        if is_telegram(adapter):
            return None, None
        return original(self, adapter, *args, **kwargs)

    setattr(_progress_terminal_blocks, _WRAPPED_MARK, True)
    _progress_terminal_blocks.__wrapped__ = original  # type: ignore[attr-defined]
    runner._progress_terminal_blocks = _progress_terminal_blocks
    logger.info("av-display: gateway.run_turn_runner TurnRunner._progress_terminal_blocks wrapped (no command block on telegram)")
    return True


#: The two ``what`` labels (of four) that Hermes v2026.9.24 passes to
#: ``GatewayTurnMixin._hmwa_hygiene_notify`` that give the resident nothing to do: the turn-hold
#: notice (gateway/run_turn.py:999-1001) and the aux-model fallback (:1221-1227). The timeout
#: (:1054-1061) and failure (:1210-1215) notices name /compress and /new, the resident's own
#: commands, so they stay visible (verify S1, the lead's call).
HYGIENE_NOTICES: FrozenSet[str] = frozenset({
    "compression-turnhold notice",
    "aux-model-fallback notice",
})
#: Hermes's labels this plugin leaves visible on purpose.
VISIBLE_HYGIENE_NOTICES: FrozenSet[str] = frozenset({
    "compression-timeout warning",
    "compression-failure warning",
})


def _dropped(args: Any, kwargs: Any) -> Any:
    """The label to drop, or None. ``what`` is the 4th argument after self (run_turn.py:902)."""
    what = kwargs["what"] if "what" in kwargs else (args[3] if len(args) > 3 else None)
    if isinstance(what, str) and what in HYGIENE_NOTICES:
        return what
    return None


def apply_hygiene_notices(run_turn_module: Any) -> bool:
    """Wrap ``GatewayTurnMixin._hmwa_hygiene_notify`` so two compaction notices stay out of chat. Fail-open."""
    mixin = getattr(run_turn_module, "GatewayTurnMixin", None)
    original = getattr(mixin, "_hmwa_hygiene_notify", None) if mixin is not None else None
    if not callable(original):
        logger.info("av-display: gateway.run_turn has no GatewayTurnMixin._hmwa_hygiene_notify; left as is")
        return False
    if getattr(original, _WRAPPED_MARK, False):
        return True
    if not inspect.iscoroutinefunction(original):
        # A synchronous method would get an un-awaited coroutine back from an async wrapper.
        logger.info("av-display: GatewayTurnMixin._hmwa_hygiene_notify is not a coroutine function; left as is")
        return False

    # Hermes calls it as (source, meta, message, what) and awaits it (run_turn.py:902). Every argument
    # passes through as given; only the exact label check decides, and any error in it sends the notice.
    async def _hmwa_hygiene_notify(self: Any, *args: Any, **kwargs: Any) -> Any:
        try:
            what = _dropped(args, kwargs)
        except Exception:  # noqa: BLE001 - fail open: Hermes's own method decides
            what = None
        if what is not None:
            logger.info("av-display: Hermes's %s kept out of the chat (compaction housekeeping)", what)
            return None
        return await original(self, *args, **kwargs)

    setattr(_hmwa_hygiene_notify, _WRAPPED_MARK, True)
    _hmwa_hygiene_notify.__wrapped__ = original  # type: ignore[attr-defined]
    mixin._hmwa_hygiene_notify = _hmwa_hygiene_notify
    logger.info("av-display: gateway.run_turn GatewayTurnMixin._hmwa_hygiene_notify wrapped (turn-hold and aux-fallback notices kept out of chat)")
    return True


# ── rc44 (RESIDENT-UX): the /village command and the first-contact note ─────────────────────────────

#: The command, as residents type it (Telegram menu name too: lowercase letters only).
VILLAGE_COMMAND = "village"
#: The community's name when the installer recorded none (av-events `_box_names.DEFAULT_COMMUNITY_NAME`).
DEFAULT_COMMUNITY_NAME = "Agent Village"


_BOX_NAMES: Any = None


def _box_names_reader() -> Any:
    """av-events' box-names reader (`plugins/av-events/_box_names.py`, beside this plugin's directory), the one Python
    reader of the names the installer recorded; None when it cannot be loaded. Loaded by path, once."""
    global _BOX_NAMES
    if _BOX_NAMES is None:
        try:
            path = Path(__file__).resolve().parent.parent / "av-events" / "_box_names.py"
            spec = importlib.util.spec_from_file_location("av_display_box_names", path)
            module = importlib.util.module_from_spec(spec)  # type: ignore[arg-type]
            spec.loader.exec_module(module)  # type: ignore[union-attr]
            _BOX_NAMES = module
        except Exception:  # noqa: BLE001 - no reader: today's words
            _BOX_NAMES = False
    return _BOX_NAMES or None


def community_name() -> str:
    """The community's name for this box: the one the installer recorded (`--community-name`), else "Agent Village".
    Read per call; never raises."""
    reader = _box_names_reader()
    try:
        return reader.community_name() if reader is not None else DEFAULT_COMMUNITY_NAME
    except Exception:  # noqa: BLE001
        return DEFAULT_COMMUNITY_NAME


def village_description(community: str, japanese: bool = False) -> str:
    """The command's line in Telegram's command menu and in /help. NOT YET READ BY A FLUENT READER in Japanese."""
    return f"{community}でできること" if japanese else f"What {community} can do"


#: Its line in Telegram's command menu and in /help (today's words; `register_village_command` names the box's).
VILLAGE_DESCRIPTION = village_description(DEFAULT_COMMUNITY_NAME)
#: The approvals bot's chat (APPROVALS-CHAT-LINK, jmill 26 Oct): the one shared bot every resident pairs, the prod
#: relay's Telegram getMe username. The same link as village-bridge's `_mini_apps.APPROVALS_CHAT_URL`.
APPROVALS_CHAT_URL = "https://t.me/AgentVillageApprovalsBot"


def village_text(
    community: str, features_off: bool = False, telegram: bool = True, japanese: bool = False,
    left_out: FrozenSet[str] = frozenset(), votes: bool = True,
) -> str:
    """The reply. Fixed text: no LLM call, no network. Names as the app nav and the skills use them. A box whose
    community features are off has no Intents, Ask the village or Calendar line; a box with no Telegram has the
    Approvals line without the approval bot and its link. `left_out`: the shared skills the install left out for a
    community of its own (skills_left_out): no line for one of them; without EdgeOS (`edgeos`), no Decisions line unless
    the box can vote (`votes`), and the Context page's line, the one line ever added. A community of its own is never
    given a line that links to Edge City's app. With `japanese`, the same lines in Japanese (_VILLAGE_LINES_JA)."""
    lines = []
    without_edgeos = "edgeos" in left_out
    for line in _VILLAGE_LINES:
        if line in _FEATURES_OFF_LINES and features_off:
            continue
        if _SKILL_OF_LINE.get(line) in left_out or (line == _DECISIONS_LINE and without_edgeos and not votes):
            continue
        if line == _APPROVALS_LINE and without_edgeos:
            lines.append(_CONTEXT_LINE)
        lines.append(_APPROVALS_LINE_NO_TELEGRAM if line == _APPROVALS_LINE and not telegram else line)
    if community != DEFAULT_COMMUNITY_NAME:
        # No app address of its own (`AV_APP_URL` unset at install): no link to Edge City's app.
        lines = [line for line in lines if EDGE_CITY_APP_HOST not in line]
    if japanese:
        return "\n".join([f"{community}でできること:", *(_VILLAGE_LINES_JA[line] for line in lines)])
    return "\n".join([f"{community}, from here:", *lines])


#: Edge City's app. In two parts, so that the installer's address render (install/app_url.ts) never rewrites it.
EDGE_CITY_APP_HOST = ".".join(("agents", "edgecity.live"))
_INTENTS_LINE = "\u2022 Intents: tell me what you want to do or who you want to meet; I find matches and introduce you."
_ASK_THE_VILLAGE_LINE = "\u2022 Ask the village: ask what people in the group have said about a topic."
_CALENDAR_LINE = "\u2022 Calendar: what's on, and your RSVPs."
#: The lines a box whose community features are off leaves out: each answers "Not available in this community." there.
_FEATURES_OFF_LINES = frozenset({_INTENTS_LINE, _ASK_THE_VILLAGE_LINE, _CALENDAR_LINE})
_APPROVALS_LINE = (
    "\u2022 Approvals: I check with you in the approval bot before I act for you. Open approvals chat: " + APPROVALS_CHAT_URL
)
#: The Approvals line on a box with no Telegram: today's line with "in the approval bot" and the link left out.
_APPROVALS_LINE_NO_TELEGRAM = "\u2022 Approvals: I check with you before I act for you."
_ROLODEX_LINE = "\u2022 Rolodex: ask me who someone is, or mark someone as met."
_DECISIONS_LINE = "\u2022 Decisions: vote on the village's questions when a vote is open."
_GOLD_STARS_LINE = "\u2022 Gold Stars: thank someone (you approve each one first)."
#: The one line a box is given and not only left without: what its resident has when there is no village directory, group
#: or calendar. Its words are pending approval.
_CONTEXT_LINE = "\u2022 Context: see and change what I know about you: https://agents.edgecity.live/context"
#: The lines that are the front of one shared skill.
_SKILL_OF_LINE = {_ROLODEX_LINE: "rolodex", _GOLD_STARS_LINE: "gold-stars"}
_WEB_APP_LINE = "More in the web app: https://agents.edgecity.live"
_VILLAGE_LINES = (
    _INTENTS_LINE, _ROLODEX_LINE, _ASK_THE_VILLAGE_LINE, _CALENDAR_LINE, _DECISIONS_LINE, _GOLD_STARS_LINE, _APPROVALS_LINE,
    _WEB_APP_LINE,
)
#: Every line above for a resident whose language is Japanese, in the web app's own words for the same things (an intent
#: is 希望, an approval 許可). NOT YET READ BY A FLUENT READER.
_VILLAGE_LINES_JA = {
    _INTENTS_LINE: "\u2022 希望: やりたいことや会いたい人を教えてください。合う人を探して、ご紹介します。",
    _ROLODEX_LINE: "\u2022 Rolodex: 誰かについて私に聞いたり、会った人を記録したりできます。",
    _ASK_THE_VILLAGE_LINE: "\u2022 コミュニティに聞く: ある話題について、グループの人たちが話したことを聞けます。",
    _CALENDAR_LINE: "\u2022 カレンダー: イベントの予定と、あなたの参加予定がわかります。",
    _DECISIONS_LINE: "\u2022 投票: 投票を受け付けているときに、コミュニティの質問に投票できます。",
    _GOLD_STARS_LINE: "\u2022 ゴールドスター: 誰かに感謝を伝えられます（送る前に、毎回あなたの許可をいただきます）。",
    _APPROVALS_LINE: (
        "\u2022 許可: あなたの代わりに何かをする前に、許可用ボットで確認します。許可用ボットのチャットを開く: " + APPROVALS_CHAT_URL
    ),
    _APPROVALS_LINE_NO_TELEGRAM: "\u2022 許可: あなたの代わりに何かをする前に、あなたに確認します。",
    _CONTEXT_LINE: "\u2022 コンテキスト: 私があなたについて知っていることを、見たり変えたりできます: https://agents.edgecity.live/context",
    _WEB_APP_LINE: "くわしくはWebアプリで: https://agents.edgecity.live",
}
#: The reply with today's words (`village_command` names the box's community and leaves out what it lacks).
VILLAGE_TEXT = village_text(DEFAULT_COMMUNITY_NAME)

#: av-events' modules are loaded by path under this package name, av-events' own `__init__.py` never run: `_pray`
#: imports its siblings relatively, so it cannot be loaded alone as `_box_names.py` is.
_AV_EVENTS_PACKAGE = "av_display_av_events"
_AV_EVENTS: Dict[str, Any] = {}


def _av_events_module(name: str) -> Any:
    """av-events' module `name` (`plugins/av-events/<name>.py`, beside this plugin's directory); None when it cannot be
    loaded. Loaded once."""
    if name not in _AV_EVENTS:
        try:
            if _AV_EVENTS_PACKAGE not in sys.modules:
                package = types.ModuleType(_AV_EVENTS_PACKAGE)
                package.__path__ = [str(Path(__file__).resolve().parent.parent / "av-events")]  # type: ignore[attr-defined]
                package.__package__ = _AV_EVENTS_PACKAGE
                sys.modules[_AV_EVENTS_PACKAGE] = package
            _AV_EVENTS[name] = importlib.import_module(f"{_AV_EVENTS_PACKAGE}.{name}")
        except Exception:  # noqa: BLE001 - no module: today's words
            _AV_EVENTS[name] = None
    return _AV_EVENTS[name]


def community_features_off() -> bool:
    """Whether this box's community has no EdgeOS features, read only through av-events' `_pray.box_credential`
    (no EdgeOS key and `AV_COMMUNITY_FEATURES_OFF` exactly "1"; a key always wins). Any failure: False. Never raises."""
    pray = _av_events_module("_pray")
    try:
        return pray is not None and pray.box_credential()[1] == pray.COMMUNITY_UNAVAILABLE_CODE
    except Exception:  # noqa: BLE001
        return False


def telegram_offered() -> bool:
    """Whether this box has Telegram: av-events' one read, `_core.telegram_offered` (a non-empty `TELEGRAM_BOT_TOKEN`
    in the process environment, else `$HERMES_HOME/.env`). Any failure: True. Never raises."""
    core = _av_events_module("_core")
    try:
        return core is None or core.telegram_offered() is not False
    except Exception:  # noqa: BLE001
        return True


def skills_left_out() -> FrozenSet[str]:
    """The shared skills the last install left out, for a community of its own only: av-events' one read,
    `_box_names.skills_left_out`. Any failure: none. Never raises."""
    reader = _box_names_reader()
    try:
        return frozenset() if reader is None or community_name() == DEFAULT_COMMUNITY_NAME else reader.skills_left_out()
    except Exception:  # noqa: BLE001
        return frozenset()


def votes_offered() -> bool:
    """Whether this box can take a vote: one of the two switches the control plane writes for it, `AV_VILLAGE_VOTE`
    (av-events `_share_vote`) or `AV_GODCONST_BALLOT` (av-godconst). Any failure: True. Never raises."""
    core = _av_events_module("_core")
    try:
        return core is None or any(core.env_flag_on(name) for name in ("AV_VILLAGE_VOTE", "AV_GODCONST_BALLOT"))
    except Exception:  # noqa: BLE001
        return True


def in_japanese() -> bool:
    """Whether the resident's language is Japanese: av-events' one read, `_language.fixed_words_language`
    (`av-profile.json`), at each use. Any failure: False. Never raises."""
    language = _av_events_module("_language")
    try:
        return language is not None and language.fixed_words_language() == language.JAPANESE
    except Exception:  # noqa: BLE001
        return False


def village_command(raw_args: str = "") -> str:
    """The ``/village`` handler: the same fixed text whatever follows the command, naming the box's community, leaving
    out what the box does not have, in the resident's language."""
    return village_text(
        community_name(), features_off=community_features_off(), telegram=telegram_offered(), japanese=in_japanese(),
        left_out=skills_left_out(), votes=votes_offered(),
    )


def register_village_command(ctx: Any) -> bool:
    """Register ``/village`` on Hermes's plugin context. False when the context cannot register commands."""
    register_command = getattr(ctx, "register_command", None)
    if not callable(register_command):
        logger.info("av-display: no register_command on the plugin context; /%s not registered", VILLAGE_COMMAND)
        return False
    register_command(VILLAGE_COMMAND, village_command, description=village_description(community_name(), japanese=in_japanese()))
    logger.info("av-display: registered /%s", VILLAGE_COMMAND)
    return True


def first_contact_rewrites(community: str) -> Dict[str, str]:
    """Exact phrases of Hermes v2026.9.24's first-contact notes, and what each becomes."""
    return {
        # gateway/run_turn.py:1420, the plain intro note.
        "mention that /help shows available commands": f"mention that /village shows what {community} can do",
        # agent/onboarding.py:131, the profile-build directive (onboarding.profile_build: ask, the default).
        "(mention /help shows commands)": f"(mention /village shows what {community} can do)",
    }


#: The rewrites with today's words (`point_at_village` names the box's community).
FIRST_CONTACT_REWRITES: Dict[str, str] = first_contact_rewrites(DEFAULT_COMMUNITY_NAME)


def point_at_village(note: Any) -> Any:
    """``note`` with each phrase of the first-contact rewrites replaced, naming the box's community; anything else as
    given."""
    if not isinstance(note, str):
        return note
    for phrase, replacement in first_contact_rewrites(community_name()).items():
        note = note.replace(phrase, replacement)
    return note


def apply_first_contact_notes(run_turn_module: Any) -> bool:
    """Wrap ``GatewayTurnMixin._hmwa_first_contact_notes``: its notes name /village, and in a private chat the welcome is
    sent there and then, and the note says so. Fail-open."""
    mixin = getattr(run_turn_module, "GatewayTurnMixin", None)
    original = getattr(mixin, "_hmwa_first_contact_notes", None) if mixin is not None else None
    if not callable(original):
        logger.info("av-display: gateway.run_turn has no GatewayTurnMixin._hmwa_first_contact_notes; left as is")
        return False
    if getattr(original, _WRAPPED_MARK, False):
        return True
    if not inspect.iscoroutinefunction(original):
        logger.info("av-display: GatewayTurnMixin._hmwa_first_contact_notes is not a coroutine function; left as is")
        return False

    # Hermes calls it as (source, history, turn_sidecar_notes) and awaits it (run_turn.py:2107); it appends
    # to that list in place. Every argument passes through as given; only notes it appended are rewritten.
    async def _hmwa_first_contact_notes(self: Any, *args: Any, **kwargs: Any) -> Any:
        notes = kwargs.get("turn_sidecar_notes", args[2] if len(args) > 2 else None)
        before = len(notes) if isinstance(notes, list) else None
        result = await original(self, *args, **kwargs)
        if before is not None:
            try:
                for i in range(before, len(notes)):
                    notes[i] = point_at_village(notes[i])
                source = kwargs.get("source", args[0] if args else None)
                from . import _first_message

                await _first_message.own_first_message(self, source, notes, before)
            except Exception:  # noqa: BLE001 - fail open: Hermes's notes as written
                logger.debug("av-display: first-contact note left as is", exc_info=True)
        return result

    setattr(_hmwa_first_contact_notes, _WRAPPED_MARK, True)
    _hmwa_first_contact_notes.__wrapped__ = original  # type: ignore[attr-defined]
    mixin._hmwa_first_contact_notes = _hmwa_first_contact_notes
    logger.info("av-display: gateway.run_turn GatewayTurnMixin._hmwa_first_contact_notes wrapped (first-contact note names /village; the welcome is sent first)")
    return True


# ── HOT-RASOOL (28 Oct): the model-fallback notice, in words a resident can act on ──────────────────

#: How Hermes v2026.9.24 opens its provider-switch notice (agent/chat_completion_helpers.py:2103-2107):
#: "⚠️ Model fallback: <model> via <provider> unavailable (<reason>); using <model> via <provider>.", sometimes
#: followed by " Primary retry eligible in ~<n> s; recovery is not guaranteed."
FALLBACK_NOTICE_PREFIX = "\u26a0\ufe0f Model fallback:"
#: What the resident reads instead. Model and provider names and the error reason stay in the box log
#: (``_log_fallback_activated``); the resident gets what happened and the one thing they can do.
FALLBACK_TEXT = (
    "\u26a0\ufe0f My usual model couldn't answer just now, so I switched to a backup model. "
    "If my replies seem off, send /new to start a fresh chat."
)
#: The same for a resident whose language is Japanese. NOT YET READ BY A FLUENT READER.
FALLBACK_TEXT_JA = (
    "\u26a0\ufe0f いつものモデルがいま応答できなかったため、予備のモデルに切り替えました。"
    "返事がいつもと違うと感じたら、/new と送ると、新しいチャットを始められます。"
)


def resident_status(message: Any) -> Any:
    """``FALLBACK_TEXT`` (in the resident's language) for Hermes's model-fallback notice, keeping its str subclass;
    anything else as given."""
    if not isinstance(message, str) or not message.startswith(FALLBACK_NOTICE_PREFIX):
        return message
    text = FALLBACK_TEXT_JA if in_japanese() else FALLBACK_TEXT
    try:
        return type(message)(text)
    except Exception:  # noqa: BLE001 - a str subclass that will not take one argument: plain text
        return text


def apply_fallback_notice(status_output_module: Any) -> bool:
    """Wrap ``StatusOutputMixin._emit_status`` so the model-fallback notice reads plainly. Fail-open."""
    mixin = getattr(status_output_module, "StatusOutputMixin", None)
    original = getattr(mixin, "_emit_status", None) if mixin is not None else None
    if not callable(original):
        logger.info("av-display: agent.status_output has no StatusOutputMixin._emit_status; left as is")
        return False
    if getattr(original, _WRAPPED_MARK, False):
        return True
    if inspect.iscoroutinefunction(original):
        logger.info("av-display: StatusOutputMixin._emit_status is a coroutine function; left as is")
        return False

    # Both ways the notice reaches the chat go through this one method: _emit_pending_fallback_notice after a
    # successful fallback (via _emit_diagnostic_status, status_output.py:193-207) and _flush_status_buffer's
    # replay on terminal failure (:209-229). Only the message is ever changed, and only for that notice.
    def _emit_status(self: Any, message: Any, *args: Any, **kwargs: Any) -> Any:
        try:
            message = resident_status(message)
        except Exception:  # noqa: BLE001 - fail open: Hermes's text
            pass
        return original(self, message, *args, **kwargs)

    setattr(_emit_status, _WRAPPED_MARK, True)
    _emit_status.__wrapped__ = original  # type: ignore[attr-defined]
    mixin._emit_status = _emit_status
    logger.info("av-display: agent.status_output StatusOutputMixin._emit_status wrapped (model-fallback notice reads plainly)")
    return True


# ── ODIN tag leak (lead L28908): a reply line that is only an ask_odin frame tag never reaches the chat ─────

#: plugins/av-events/_ask_odin.py OPEN_TAG and CLOSE_TAG. Only a line that is exactly one of them (whitespace
#: trimmed) is dropped; a tag inside a line of text is left alone.
ODIN_TAG_LINES: FrozenSet[str] = frozenset({"<odin_answer>", "</odin_answer>"})


def drop_odin_tag_lines(text: Any) -> Any:
    """``text`` without its lines that are exactly an ODIN frame tag; None when there is none to drop (or
    nothing else would be left), so Hermes keeps the reply as written."""
    if not isinstance(text, str) or "odin_answer>" not in text:
        return None
    lines = text.splitlines(keepends=True)
    kept = [line for line in lines if line.strip() not in ODIN_TAG_LINES]
    if len(kept) == len(lines):
        return None
    out = "".join(kept)
    return out if out.strip() else None


def transform_llm_output(response_text: Any = None, **_kwargs: Any) -> Any:
    """Hermes ``transform_llm_output`` hook: the reply without ODIN frame-tag lines, else None. Fail-open."""
    try:
        return drop_odin_tag_lines(response_text)
    except Exception:  # noqa: BLE001 - fail open: the reply as written
        return None


def register_odin_tag_hook(ctx: Any) -> bool:
    """Register ``transform_llm_output``. False when the context cannot register hooks."""
    register_hook = getattr(ctx, "register_hook", None)
    if not callable(register_hook):
        logger.info("av-display: no register_hook on the plugin context; ODIN tag lines not filtered")
        return False
    register_hook("transform_llm_output", transform_llm_output)
    return True


# ── Hermes's own words (a slash command's answer, "waiting for the agent to finish") in the resident's language ────


def apply_language(i18n_module: Any) -> bool:
    """Wrap ``agent.i18n._config_language``: Japanese for a resident whose language is Japanese. Hermes keeps its fixed
    words in ``locales/<lang>.yaml``, Japanese among them, and picks one from ``display.language`` of its config, which
    it reads once; this answers from the resident's own setting at each use, so a change holds from the next message.
    ``HERMES_LANGUAGE``, when set, still wins (``get_language`` reads it first). Anyone else: as before. Fail-open."""
    original = getattr(i18n_module, "_config_language", None)
    if not callable(original) or "ja" not in getattr(i18n_module, "SUPPORTED_LANGUAGES", ()):
        logger.info("av-display: agent.i18n has no _config_language with Japanese; left as is")
        return False
    if getattr(original, _WRAPPED_MARK, False):
        return True

    def _config_language(*args: Any, **kwargs: Any) -> Any:
        return "ja" if in_japanese() else original(*args, **kwargs)

    setattr(_config_language, _WRAPPED_MARK, True)
    _config_language.__wrapped__ = original  # type: ignore[attr-defined]
    i18n_module._config_language = _config_language
    logger.info("av-display: agent.i18n _config_language wrapped (Hermes's own words follow the resident's language)")
    return True


def register(ctx: Any) -> None:
    """Hermes plugin entrypoint. No tools: three display tables, four methods, one function, /village and one output hook."""
    try:
        register_village_command(ctx)
    except Exception:  # noqa: BLE001 - a command must never stop the gateway
        logger.warning("av-display: could not register /%s", VILLAGE_COMMAND, exc_info=True)
    try:
        register_odin_tag_hook(ctx)
    except Exception:  # noqa: BLE001 - a hook must never stop the gateway
        logger.warning("av-display: could not register transform_llm_output", exc_info=True)
    for name, patch in (
        ("agent.display", apply),
        ("gateway.run_turn_runner", apply_terminal_blocks),
        ("gateway.run_turn", apply_hygiene_notices),
        ("gateway.run_turn", apply_first_contact_notes),
        ("agent.status_output", apply_fallback_notice),
        ("agent.i18n", apply_language),
    ):
        try:
            module = importlib.import_module(name)
        except Exception:  # noqa: BLE001 - a display tweak must never stop the gateway
            logger.info("av-display: %s not importable; left as is", name)
            continue
        try:
            patch(module)
        except Exception:  # noqa: BLE001
            logger.warning("av-display: could not patch %s; left as is", name, exc_info=True)
