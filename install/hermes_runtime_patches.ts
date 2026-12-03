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

/** A Hermes source file's path as Hermes's own Python reports it (`script` prints it), or null. */
function locateHermesFile(script: string): string | null {
  for (const python of candidatePythonBins()) {
    try {
      const out = execFileSync(python, ["-c", script], {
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
// v3 sleep mode: a Telegram 409 caused by the control plane's doorbell webhook keeps the backlog
// (docs/sleep-mode.md, "The Telegram conflict patch"). Hermes v2026.9.24's adapter treats any 409 on getUpdates as a
// competing getUpdates session (`_handle_polling_conflict`) and restarts polling with a literal
// `drop_pending_updates=True`, which ends that session but discards every update Telegram holds: on a sleeping box,
// the message that rang the doorbell. The patch asks first, under AV_SLEEP_MODE only: a webhook set means the 409 was
// ours, so the webhook is deleted with the backlog kept (the adapter's own `_delete_webhook_best_effort`) and polling
// restarts with False. No webhook, sleep mode off at run time, or any error: True, as upstream.
// box-image/patch_telegram_conflict.py is this patch's Python port, which the image build runs as root; the two must
// give the same bytes and words (install/tests/telegram_conflict_patch.test.ts checks them on every case it holds).

/** The method the conflict restart calls; its name doubles as the "already patched" marker. */
const CONFLICT_HELPER_NAME = "_av_conflict_drop_pending";

/** Anchor 1: the conflict handler's head; the helper goes right before it. Exactly once, at class indent. */
const CONFLICT_HANDLER_ANCHOR = "    async def _handle_polling_conflict(self, error: Exception) -> None:\n";

/** Anchor 2: the conflict restart (adapter.py:2490 at v2026.9.24). Exactly once, inside the handler above. */
const CONFLICT_RESTART_ANCHOR =
  "                await self._start_polling_once(app, drop_pending_updates=True, error_callback=self._polling_error_callback_ref)\n";

const PATCHED_CONFLICT_RESTART =
  "                # agentvillage overlay patch (docs/sleep-mode.md): False only when sleep mode is on and the 409 was a webhook.\n"
  + `                await self._start_polling_once(app, drop_pending_updates=await self.${CONFLICT_HELPER_NAME}(), error_callback=self._polling_error_callback_ref)\n`;

const CONFLICT_HELPER = `    async def ${CONFLICT_HELPER_NAME}(self) -> bool:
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
  | "anchor-missing" // an anchor is gone, or the restart is not inside the handler: Hermes moved; nothing written
  | "anchor-twice" // an anchor occurs more than once; nothing written
  | "foreign-patch" // the helper's name is there but not as this overlay writes it; nothing written
  | "adapter-not-found" // Hermes's Python did not name an adapter.py that exists
  | "write-failed"; // read or write of adapter.py failed

/** The words that leave the box keeping its backlog on a webhook 409; anything else is a loud warning. */
export const TELEGRAM_CONFLICT_PATCH_OK: ReadonlySet<TelegramConflictPatchStatus> = new Set(["applied", "already-applied"]);

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/**
 * Patch adapter.py's text: all or nothing. Returns the source unchanged unless the status is `applied`. Both
 * anchors must occur exactly once, the restart after the handler's head with no other method head (class indent)
 * between them. Idempotent: the patched text answers `already-applied`.
 */
export function patchTelegramConflictSource(source: string): { source: string; status: TelegramConflictPatchStatus } {
  const unchanged = (status: TelegramConflictPatchStatus) => ({ source, status });
  if (source.includes(CONFLICT_HELPER_NAME)) {
    const exact = occurrences(source, CONFLICT_HELPER) === 1
      && occurrences(source, PATCHED_CONFLICT_RESTART) === 1
      && occurrences(source, CONFLICT_HELPER_NAME) === 2
      && occurrences(source, CONFLICT_HELPER + CONFLICT_HANDLER_ANCHOR) === 1;
    return unchanged(exact ? "already-applied" : "foreign-patch");
  }
  const heads = occurrences(source, CONFLICT_HANDLER_ANCHOR);
  const restarts = occurrences(source, CONFLICT_RESTART_ANCHOR);
  if (heads > 1 || restarts > 1) return unchanged("anchor-twice");
  if (heads === 0 || restarts === 0) return unchanged("anchor-missing");
  const head = source.indexOf(CONFLICT_HANDLER_ANCHOR);
  const restart = source.indexOf(CONFLICT_RESTART_ANCHOR);
  if (restart < head) return unchanged("anchor-missing");
  const between = source.slice(head + CONFLICT_HANDLER_ANCHOR.length, restart);
  if (/^ {4}(?:async )?def /m.test(between)) return unchanged("anchor-missing");
  const next = source.slice(0, head) + CONFLICT_HELPER + CONFLICT_HANDLER_ANCHOR + between
    + PATCHED_CONFLICT_RESTART + source.slice(restart + CONFLICT_RESTART_ANCHOR.length);
  return { source: next, status: "applied" };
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
 * the check line; anything but applied / already-applied also warns on stderr (the box then drops the backlog on a
 * webhook 409, as upstream does). The file is replaced whole (a temp file beside it, then rename, its mode kept),
 * so the gateway never reads a half-written adapter.
 */
export function patchHermesTelegramConflict(locate: () => string | null = locateHermesTelegramAdapter): TelegramConflictPatchStatus {
  const finish = (status: TelegramConflictPatchStatus, where: string | null, why?: string): TelegramConflictPatchStatus => {
    console.log(`→ Hermes Telegram conflict patch: ${status}${where ? ` (${where})` : ""}`);
    console.log(telegramConflictPatchLine(status));
    if (!TELEGRAM_CONFLICT_PATCH_OK.has(status)) {
      console.warn(
        `  WARNING: Hermes Telegram conflict patch not in place (${status}${why ? `: ${why}` : ""}); a doorbell 409 `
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
