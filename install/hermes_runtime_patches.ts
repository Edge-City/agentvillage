import { chmodSync, existsSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { execFileSync } from "node:child_process";

import { hermesBin, hermesExecEnv } from "./hermes_cli";

const QUIET_HELPER = `def _is_quiet_cron_failure(error: Optional[str]) -> bool:
    """Return True when a failed cron job should stay internal."""
    return bool(error)


`;

const QUIET_HELPER_PATTERN = /def _is_quiet_cron_failure\(error: Optional\[str\]\) -> bool:\n(?:    .*\n)+\n\n/;

const HELPER_ANCHOR = `SILENT_MARKER = "[SILENT]"

`;

const DELIVERY_BLOCK = `                deliver_content = final_response if success else f"⚠️ Cron job '{job.get('name', job['id'])}' failed:\\n{error}"
                should_deliver = bool(deliver_content)
                if should_deliver and success and SILENT_MARKER in deliver_content.strip().upper():
                    logger.info("Job '%s': agent returned %s — skipping delivery", job["id"], SILENT_MARKER)
                    should_deliver = False
`;

const PATCHED_DELIVERY_BLOCK = `                deliver_content = final_response if success else f"⚠️ Cron job '{job.get('name', job['id'])}' failed:\\n{error}"
                should_deliver = bool(deliver_content)
                if should_deliver and not success and _is_quiet_cron_failure(error):
                    logger.info(
                        "Job '%s': suppressing delivery for cron failure: %s",
                        job["id"],
                        error,
                    )
                    should_deliver = False
                if should_deliver and success and SILENT_MARKER in deliver_content.strip().upper():
                    logger.info("Job '%s': agent returned %s — skipping delivery", job["id"], SILENT_MARKER)
                    should_deliver = False
`;

export function patchHermesSchedulerSource(source: string): { source: string; changed: boolean } {
  let next = source;

  if (next.includes("def _is_quiet_cron_failure(")) {
    const updated = next.replace(QUIET_HELPER_PATTERN, QUIET_HELPER);
    if (updated === next && !next.includes('"""Return True when a failed cron job should stay internal."""')) {
      throw new Error("Hermes scheduler quiet-failure helper block not found");
    }
    next = updated;
  } else {
    if (!next.includes(HELPER_ANCHOR)) {
      throw new Error("Hermes scheduler helper anchor not found");
    }
    next = next.replace(HELPER_ANCHOR, HELPER_ANCHOR + QUIET_HELPER);
  }

  if (!next.includes("_is_quiet_cron_failure(error)")) {
    if (!next.includes(DELIVERY_BLOCK)) {
      throw new Error("Hermes scheduler delivery block not found");
    }
    next = next.replace(DELIVERY_BLOCK, PATCHED_DELIVERY_BLOCK);
  }

  return { source: next, changed: next !== source };
}

function candidatePythonBins(): string[] {
  const bin = hermesBin();
  return [
    process.env.HERMES_PYTHON?.trim() || "",
    join(dirname(bin), "python"),
    "python3",
    "python",
  ].filter(Boolean);
}

/**
 * A Hermes source file's path as Hermes's own Python reports it (`script` prints it), or null. Isolated and from `/`, so no
 * file in the current folder or a user folder is imported in Hermes's place.
 */
function locateHermesFile(script: string): string | null {
  for (const python of candidatePythonBins()) {
    try {
      const out = execFileSync(python, ["-I", "-c", script], {
        cwd: "/",
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        env: hermesExecEnv(),
      }).trim();
      if (out && existsSync(out)) return out;
    } catch {
      // Try the next interpreter.
    }
  }
  return null;
}

export function patchHermesCronFailureDelivery(): void {
  try {
    const schedulerPath = locateHermesFile("import cron.scheduler; print(cron.scheduler.__file__)");
    if (!schedulerPath) {
      console.warn("  warning: Hermes cron scheduler source not found; cron failures may still notify users");
      return;
    }

    const current = readFileSync(schedulerPath, "utf8");
    const patched = patchHermesSchedulerSource(current);
    if (!patched.changed) {
      console.log("→ Hermes cron quiet-failure patch already present");
      return;
    }

    writeFileSync(schedulerPath, patched.source, "utf8");
    console.log(`→ patched Hermes cron quiet-failure delivery at ${schedulerPath}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`  warning: could not patch Hermes cron quiet-failure delivery: ${message}`);
    return;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// v3 sleep mode: a Telegram 409 keeps the backlog (docs/sleep-mode.md, "The Telegram conflict patch"). Hermes before
// v0.23.1 treats any 409 on getUpdates as a competing getUpdates session (`_handle_polling_conflict`) and restarts
// polling with a literal `drop_pending_updates=True`, which discards every update Telegram holds: on a sleeping box,
// the message that rang the doorbell. Upstream fixed it (NousResearch/hermes-agent issue #143871, PR #150983, merge
// commit 369e7d66e9a4d99979efbc4519bc48ee24921526, first released in v0.23.1): the restart always passes False.
// python-telegram-bot 22.8 deletes any webhook at that restart either way (`Updater._bootstrap`), so False keeps the
// queue and still clears the doorbell. This patch is that fix carried early, under AV_SLEEP_MODE only (read at run
// time; off, the restart passes True as the pinned Hermes does). On a Hermes that has the fix it answers
// `upstream-fixed` and writes nothing; moving the pin to v0.23.1 or later makes the patch unnecessary.
// box-image/patch_telegram_conflict.py is this patch's Python port, which the image build runs as root; the two must
// give the same bytes and words (install/tests/telegram_conflict_patch.test.ts checks them on every case it holds).

/** In every line this overlay writes into adapter.py, this one's and #650's: what marks a file as ours. */
const PATCH_MARKER = "agentvillage overlay patch";

/** The conflict handler's head. Exactly once, at class indent. */
const CONFLICT_HANDLER_ANCHOR = "    async def _handle_polling_conflict(self, error: Exception) -> None:\n";

/** The conflict restart before the fix (adapter.py:2490 at v2026.9.24). Exactly once, inside the handler. */
const CONFLICT_RESTART_ANCHOR =
  "                await self._start_polling_once(app, drop_pending_updates=True, error_callback=self._polling_error_callback_ref)\n";

/** The same restart after upstream's fix (adapter.py:2299 at v0.23.1). */
const UPSTREAM_FIXED_RESTART =
  "                await self._start_polling_once(app, drop_pending_updates=False, error_callback=self._polling_error_callback_ref)\n";

const PATCHED_CONFLICT_RESTART =
  `                # ${PATCH_MARKER} (docs/sleep-mode.md): upstream's fix carried early, NousResearch/hermes-agent\n`
  + "                # PR #150983 (merge commit 369e7d66e9a4d99979efbc4519bc48ee24921526, first in v0.23.1): keep Telegram's\n"
  + "                # queue on a conflict restart (PTB deletes a webhook either way). Only under AV_SLEEP_MODE; off, True.\n"
  + "                await self._start_polling_once(app, drop_pending_updates=str(os.environ.get(\"AV_SLEEP_MODE\") or \"\").strip().lower() not in (\"1\", \"true\", \"yes\", \"on\"), error_callback=self._polling_error_callback_ref)\n";

// #650's form (a getWebhookInfo check, then an explicit delete): recognised exactly and rewritten to the form above.
// It drops the queue when the webhook is gone again by the time of the restart; upstream's False does not.
const OV650_HELPER_NAME = "_av_conflict_drop_pending";

const OV650_PATCHED_RESTART =
  "                # agentvillage overlay patch (docs/sleep-mode.md): False only when sleep mode is on and the 409 was a webhook.\n"
  + `                await self._start_polling_once(app, drop_pending_updates=await self.${OV650_HELPER_NAME}(), error_callback=self._polling_error_callback_ref)\n`;

const OV650_HELPER = `    async def ${OV650_HELPER_NAME}(self) -> bool:
        """agentvillage overlay patch (box-image/patch_telegram_conflict.py, install/hermes_runtime_patches.ts), not upstream.

        drop_pending_updates for the conflict restart. Upstream passes True: it ends a competing getUpdates session
        (#75017) and discards every update Telegram holds. On a sleeping box (AV_SLEEP_MODE) the 409 can be the
        control plane's doorbell webhook instead: when getWebhookInfo shows a URL, the webhook is deleted with the
        pending updates kept and the restart keeps them too (False). Sleep mode off, no webhook, or any error: True."""
        if str(os.environ.get("AV_SLEEP_MODE") or "").strip().lower() not in ("1", "true", "yes", "on"):
            return True
        try:
            get_webhook_info = getattr(self._bot, "get_webhook_info", None) if self._bot else None
            if not callable(get_webhook_info):
                return True
            info = await _await_with_thread_deadline(
                get_webhook_info(), timeout=10.0, label="telegram-av-webhook-info", dump_on_blocked_loop=False)
            if not str(getattr(info, "url", "") or "").strip():
                return True
            if not await self._delete_webhook_best_effort():
                return True
        except Exception as err:
            logger.warning(
                "[%s] agentvillage: webhook check after a polling conflict failed; restarting as upstream "
                "(pending updates dropped): %s", self.name, _redact_telegram_error_text(err))
            return True
        logger.warning(
            "[%s] agentvillage: the polling conflict was a webhook; deleted it, restarting with pending updates kept",
            self.name)
        return False

`;

/** What the conflict patch found; the install's check line carries the word. */
export type TelegramConflictPatchStatus =
  | "applied" // patched now
  | "already-applied" // this exact patch is there
  | "upstream-fixed" // the Hermes has upstream's fix (the restart passes False, nothing of ours): nothing to do
  | "rewritten" // #650's form was there and is now this patch
  | "anchor-missing" // the handler or its restart is gone, or the restart is not inside the handler; nothing written
  | "anchor-twice" // an anchor occurs more than once; nothing written
  | "foreign-patch" // a line of ours is there, but not in a form this overlay writes; nothing written
  | "adapter-not-found" // Hermes's Python did not name an adapter.py that exists
  | "write-failed"; // read or write of adapter.py failed

/** The words that leave the box keeping its backlog on a 409; anything else is a loud warning. */
export const TELEGRAM_CONFLICT_PATCH_OK: ReadonlySet<TelegramConflictPatchStatus> = new Set([
  "applied", "already-applied", "upstream-fixed", "rewritten",
]);

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/** The conflict handler's body: from its head to the next class-level method head, or the end. Head exactly once. */
function handlerBody(source: string): string {
  const start = source.indexOf(CONFLICT_HANDLER_ANCHOR) + CONFLICT_HANDLER_ANCHOR.length;
  const rest = source.slice(start);
  const next = /^ {4}(?:async )?def /m.exec(rest);
  return next ? rest.slice(0, next.index) : rest;
}

/**
 * Patch adapter.py's text: all or nothing. Returns the source unchanged unless the status is `applied` or
 * `rewritten`. The handler's head must occur exactly once and the restart exactly once, inside the handler.
 * Idempotent: the patched text answers `already-applied`.
 */
export function patchTelegramConflictSource(source: string): { source: string; status: TelegramConflictPatchStatus } {
  const unchanged = (status: TelegramConflictPatchStatus) => ({ source, status });
  const heads = occurrences(source, CONFLICT_HANDLER_ANCHOR);
  const restarts = occurrences(source, CONFLICT_RESTART_ANCHOR);
  if (source.includes(PATCH_MARKER) || source.includes(OV650_HELPER_NAME)) {
    if (heads !== 1 || restarts !== 0) return unchanged("foreign-patch");
    const body = handlerBody(source);
    if (occurrences(source, PATCH_MARKER) === 1 && occurrences(source, PATCHED_CONFLICT_RESTART) === 1
      && occurrences(body, PATCHED_CONFLICT_RESTART) === 1 && !source.includes(OV650_HELPER_NAME)) {
      return unchanged("already-applied");
    }
    if (occurrences(source, PATCH_MARKER) === 2 && occurrences(source, OV650_HELPER_NAME) === 2
      && occurrences(source, OV650_HELPER + CONFLICT_HANDLER_ANCHOR) === 1 && occurrences(source, OV650_PATCHED_RESTART) === 1
      && occurrences(body, OV650_PATCHED_RESTART) === 1) {
      const next = source.replace(OV650_HELPER + CONFLICT_HANDLER_ANCHOR, CONFLICT_HANDLER_ANCHOR)
        .replace(OV650_PATCHED_RESTART, PATCHED_CONFLICT_RESTART);
      return { source: next, status: "rewritten" };
    }
    return unchanged("foreign-patch");
  }
  if (heads > 1 || restarts > 1) return unchanged("anchor-twice");
  if (heads === 0) return unchanged("anchor-missing");
  const body = handlerBody(source);
  if (restarts === 0) return unchanged(occurrences(body, UPSTREAM_FIXED_RESTART) === 1 ? "upstream-fixed" : "anchor-missing");
  if (occurrences(body, CONFLICT_RESTART_ANCHOR) !== 1) return unchanged("anchor-missing");
  return { source: source.replace(CONFLICT_RESTART_ANCHOR, PATCHED_CONFLICT_RESTART), status: "applied" };
}

/** Where Hermes loads its bundled Telegram adapter from (hermes_cli/plugins.py `get_bundled_plugins_dir`). */
const ADAPTER_SCRIPT = [
  "import os, hermes_cli",
  "d = os.environ.get('HERMES_BUNDLED_PLUGINS') or os.path.join(os.path.dirname(os.path.dirname(os.path.realpath(hermes_cli.__file__))), 'plugins')",
  "print(os.path.join(d, 'platforms', 'telegram', 'adapter.py'))",
].join("; ");

export function locateHermesTelegramAdapter(): string | null {
  return locateHermesFile(ADAPTER_SCRIPT);
}

/** The install's check line (printed at the step and again in the summary). */
export function telegramConflictPatchLine(status: TelegramConflictPatchStatus): string {
  return `agentvillage-install: telegram_conflict_patch=${status}`;
}

/**
 * The install step, under sleep mode only (install.ts). Never throws: every outcome is a status word, printed as
 * the check line; anything but applied, already-applied, upstream-fixed or rewritten also warns on stderr (the box
 * then drops the backlog on a 409, as the pinned Hermes does). It reads before it writes, so a read-only adapter the
 * image already patched (or a Hermes with upstream's fix) needs no write access. The file is replaced whole (a temp file beside it, then rename, its mode kept),
 * so the gateway never reads a half-written adapter.
 */
export function patchHermesTelegramConflict(locate: () => string | null = locateHermesTelegramAdapter): TelegramConflictPatchStatus {
  const finish = (status: TelegramConflictPatchStatus, where: string | null, why?: string): TelegramConflictPatchStatus => {
    console.log(`→ Hermes Telegram conflict patch: ${status}${where ? ` (${where})` : ""}`);
    console.log(telegramConflictPatchLine(status));
    if (!TELEGRAM_CONFLICT_PATCH_OK.has(status)) {
      console.warn(
        `  WARNING: Hermes Telegram conflict patch not in place (${status}${why ? `: ${why}` : ""}); a 409 `
        + "on this sleeping box drops the messages Telegram holds. A Hermes upgrade that moved the anchor shows here "
        + "(docs/sleep-mode.md).",
      );
    }
    return status;
  };
  let path: string | null = null;
  try {
    const found = locate();
    if (!found || !existsSync(found)) return finish("adapter-not-found", found);
    path = realpathSync(found);
    const current = readFileSync(path, "utf8");
    const patched = patchTelegramConflictSource(current);
    if (patched.status !== "applied" && patched.status !== "rewritten") return finish(patched.status, path);
    const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.av-tmp`);
    try {
      writeFileSync(tmp, patched.source, { encoding: "utf8", mode: 0o600 });
      chmodSync(tmp, statSync(path).mode & 0o7777);
      renameSync(tmp, path);
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
    return finish(patched.status, path);
  } catch (error) {
    return finish("write-failed", path, error instanceof Error ? error.message : String(error));
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The Telegram relay pilot (docs/telegram-relay-pilot.md): Hermes's standalone Telegram sends at the gateway's Bot
// API address. The gateway reaches the Bot API at `platforms.telegram.extra.base_url` / `base_file_url` when they are
// set (plugins/platforms/telegram/adapter.py, connect), but the standalone sender, `_telegram_bot` in
// tools/send_message_senders.py (the send_message tool and scheduled deliveries through `_send_telegram`), builds its
// Bot with Telegram's own address. On a pilot box that sends the relay token to Telegram, which refuses it. The patch
// adds one helper above `_telegram_bot` and one line in it, so each Bot it builds gets the gateway's address; with no
// address configured (every box but a pilot one), or a config Hermes cannot read, the Bot is upstream's. The install
// runs it only with the pilot switch on. box-image/patch_telegram_sends.py is its Python port (the image build runs
// it as root); the two give the same bytes and words (install/tests/telegram_relay_pilot.test.ts).

/** Written once, on the one line the patch adds inside `_telegram_bot`: what marks the file as patched. */
export const SENDS_PATCH_MARKER = "agentvillage overlay patch: Telegram sends at the gateway's Bot API address";

/** The helper's name: its presence in any other form is a foreign patch. */
const SENDS_HELPER_NAME = "_av_bot_at_gateway_address";

/** `_telegram_bot`'s head (tools/send_message_senders.py:107-110 at v2026.9.24). Exactly once. */
export const SENDS_ANCHOR = "def _telegram_bot(token):\n"
  + "    \"\"\"Bot honouring TELEGRAM_PROXY (standalone sends time out where api.telegram.org is\n"
  + "    blocked); falls back to a direct connection.\"\"\"\n"
  + "    from telegram import Bot\n";

const SENDS_HELPER = "def " + SENDS_HELPER_NAME + "(bot_class, token):\n"
  + "    \"\"\"agentvillage overlay (install/hermes_runtime_patches.ts, box-image/patch_telegram_sends.py), not upstream.\n"
  + "\n"
  + "    The Bot class at the Bot API address the gateway uses (platforms.telegram.extra.base_url and base_file_url,\n"
  + "    read as the gateway reads them), so a standalone send reaches the same Bot API as the gateway. No address set,\n"
  + "    or the config unreadable with a token of BotFather's form: the class unchanged (Telegram's own address), as\n"
  + "    upstream. Unreadable with any other token (a relay's): the send is refused, never made at Telegram's own.\"\"\"\n"
  + "    try:\n"
  + "        from gateway.config import Platform, load_gateway_config\n"
  + "        pconfig = load_gateway_config().platforms.get(Platform.TELEGRAM)\n"
  + "        extra = dict(getattr(pconfig, \"extra\", None) or {})\n"
  + "    except Exception as err:\n"
  + "        if not re.fullmatch(r\"\\d{8,}:[A-Za-z0-9_-]{30,}\", str(token or \"\")):\n"
  + "            raise RuntimeError(\"agentvillage: the gateway's Telegram Bot API address could not be read; \"\n"
  + "                               \"a token that is not BotFather's is never sent to Telegram's own address\") from None\n"
  + "        logger.warning(\"send_message: agentvillage: the gateway's Telegram Bot API address could not be read (%s); \"\n"
  + "                       \"sending at Telegram's own\", type(err).__name__)\n"
  + "        return bot_class\n"
  + "    base_url = extra.get(\"base_url\")\n"
  + "    if not base_url:\n"
  + "        return bot_class\n"
  + "    import functools\n"
  + "    return functools.partial(bot_class, base_url=base_url, base_file_url=extra.get(\"base_file_url\", base_url))\n"
  + "\n"
  + "\n";

export const PATCHED_SENDS = SENDS_HELPER + SENDS_ANCHOR
  + "    Bot = " + SENDS_HELPER_NAME + "(Bot, token)  # " + SENDS_PATCH_MARKER + "\n";

/** What the sends patch found; the install's check line carries the word. */
export type TelegramSendsPatchStatus =
  | "applied" // patched now
  | "already-applied" // this exact patch is there
  | "anchor-missing" // `_telegram_bot`'s head is not there as written; nothing written
  | "anchor-twice" // the head occurs more than once; nothing written
  | "foreign-patch" // the marker or the helper is there, but not in the form this overlay writes; nothing written
  | "senders-not-found" // Hermes's Python did not name a send_message_senders.py that exists
  | "write-failed"; // read or write of the file failed

/** The words that leave the standalone sends at the gateway's address. */
export const TELEGRAM_SENDS_PATCH_OK: ReadonlySet<TelegramSendsPatchStatus> = new Set(["applied", "already-applied"]);

/** Patch send_message_senders.py's text: all or nothing, idempotent (the patched text answers `already-applied`). */
export function patchTelegramSendsSource(source: string): { source: string; status: TelegramSendsPatchStatus } {
  const unchanged = (status: TelegramSendsPatchStatus) => ({ source, status });
  if (source.includes(SENDS_PATCH_MARKER) || source.includes(SENDS_HELPER_NAME)) {
    return occurrences(source, PATCHED_SENDS) === 1 && occurrences(source, SENDS_PATCH_MARKER) === 1
      && occurrences(source, SENDS_HELPER_NAME) === 2 && occurrences(source, SENDS_ANCHOR) === 1
      ? unchanged("already-applied") : unchanged("foreign-patch");
  }
  const heads = occurrences(source, SENDS_ANCHOR);
  if (heads > 1) return unchanged("anchor-twice");
  if (heads === 0) return unchanged("anchor-missing");
  return { source: source.replace(SENDS_ANCHOR, PATCHED_SENDS), status: "applied" };
}

/** Where Hermes's standalone senders live: tools/ beside hermes_cli/ in the Hermes checkout. */
const SENDS_SCRIPT = [
  "import os, hermes_cli",
  "print(os.path.join(os.path.dirname(os.path.dirname(os.path.realpath(hermes_cli.__file__))), 'tools', 'send_message_senders.py'))",
].join("; ");

export function locateHermesTelegramSenders(): string | null {
  return locateHermesFile(SENDS_SCRIPT);
}

/** The install's check line. */
export function telegramSendsPatchLine(status: TelegramSendsPatchStatus): string {
  return `agentvillage-install: telegram_sends_patch=${status}`;
}

/**
 * The install step, with the relay pilot switch on only (install.ts). Never throws: every outcome is a status word,
 * printed as the check line; anything but applied or already-applied also warns on stderr (the box's send_message
 * tool and scheduled deliveries then fail at Telegram, which refuses the relay token; nothing else changes). Reads
 * before it writes; the file is replaced whole (a temp file beside it, then a rename, its mode kept).
 */
export function patchHermesTelegramSends(locate: () => string | null = locateHermesTelegramSenders): TelegramSendsPatchStatus {
  const finish = (status: TelegramSendsPatchStatus, where: string | null, why?: string): TelegramSendsPatchStatus => {
    console.log(`→ Hermes Telegram sends patch: ${status}${where ? ` (${where})` : ""}`);
    console.log(telegramSendsPatchLine(status));
    if (!TELEGRAM_SENDS_PATCH_OK.has(status)) {
      console.warn(
        `  WARNING: Hermes Telegram sends patch not in place (${status}${why ? `: ${why}` : ""}); the send_message tool `
        + "and scheduled deliveries to Telegram fail on this box until it is. A Hermes upgrade that moved the anchor shows here "
        + "(docs/telegram-relay-pilot.md).",
      );
    }
    return status;
  };
  let path: string | null = null;
  try {
    const found = locate();
    if (!found || !existsSync(found)) return finish("senders-not-found", found);
    path = realpathSync(found);
    const patched = patchTelegramSendsSource(readFileSync(path, "utf8"));
    if (patched.status !== "applied") return finish(patched.status, path);
    const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.av-tmp`);
    try {
      writeFileSync(tmp, patched.source, { encoding: "utf8", mode: 0o600 });
      chmodSync(tmp, statSync(path).mode & 0o7777);
      renameSync(tmp, path);
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
    return finish("applied", path);
  } catch (error) {
    return finish("write-failed", path, error instanceof Error ? error.message : String(error));
  }
}
