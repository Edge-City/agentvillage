/**
 * `$HERMES_HOME/av-events/install-status.json`: what the last install left
 * undone, written on every run so a stale failure never outlives a clean run
 * (B1-fix2 R1). The install exits 0 when the only problem is Index cron jobs
 * that failed to update; this file and one fixed stdout line are how that is
 * reported. The control plane reads it as a report only, never failing an update for it.
 */

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const INSTALL_STATUS_VERSION = 1;

export interface InstallStatus {
  version: number;
  /** UTC ISO time of the run. */
  at: string;
  /** Names of the Index cron jobs this run failed to update; empty when none did. */
  cron_failed: string[];
}

export function installStatusPath(home: string): string {
  return join(home, "av-events", "install-status.json");
}

/** The one stdout line printed when any cron job failed: the count only. */
export function cronFailedLine(count: number): string {
  return `agentvillage-install: cron_failed=${count}`;
}

/**
 * Write the status file atomically (temp file and rename), mode 0600, its directory 0700. `names`: the names this
 * install was given, in the same write, so the file never stands without them (a file with no community name is the
 * default community's); each field only when it was given, as recordBoxNamesStatus writes them. `skillsLeftOut`: the
 * shared skills this box's own community does without (community_skills.ts skillsNotHere), in the same write too, as
 * `skills_left_out`; none, no field. The welcome (box-community.ts skillsLeftOut) and `/village` (av-events
 * `_box_names.skills_left_out`) read it. A run that stops before it has decided passes the list that was there.
 */
export function writeInstallStatus(
  home: string, cronFailed: string[], at: Date = new Date(), names: { community: string | null; agent: string | null } = { community: null, agent: null },
  skillsLeftOut: readonly string[] = [],
): InstallStatus {
  const status: InstallStatus & { community_name?: string; agent_name?: string; skills_left_out?: string[] } = { version: INSTALL_STATUS_VERSION, at: at.toISOString(), cron_failed: [...cronFailed] };
  if (names.community !== null) status.community_name = names.community;
  if (names.agent !== null) status.agent_name = names.agent;
  if (skillsLeftOut.length > 0) status.skills_left_out = [...skillsLeftOut];
  const path = installStatusPath(home);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // The one field that says what is still so in config.yaml, not how this run went (recordBrowserOffStatus).
  if (browserOffRecorded(path)) (status as InstallStatus & { browser_off?: true }).browser_off = true;
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(status)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  return status;
}

/** Whether the status file at `path` says the browser tool is off by the installer's hand. */
export function browserOffRecorded(path: string): boolean {
  try {
    return (JSON.parse(readFileSync(path, "utf8")) as { browser_off?: unknown } | null)?.browser_off === true;
  } catch {
    return false;
  }
}

/** The one stdout line printed when the slash access step failed (SEC-6 fix round 1, S3). */
export function slashAccessFailedLine(why: string): string {
  return `agentvillage-install: slash_access_failed=${JSON.stringify(why)}`;
}

/**
 * Set `slash_access_failed` (the reason, or null on a clean run) in this run's status file, which
 * `writeInstallStatus` wrote earlier in the run; the same temp-file-and-rename write, mode 0600.
 * A missing or unreadable file is left alone (the run could not write it either).
 *
 * @returns Whether the field was written.
 */
export function recordSlashAccessStatus(home: string, failed: string | null): boolean {
  const path = installStatusPath(home);
  let status: Record<string, unknown>;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    status = parsed as Record<string, unknown>;
  } catch {
    return false;
  }
  status.slash_access_failed = failed;
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(status)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  return true;
}

/** The one stdout line printed when the web chat's slash access step failed (O.161 precondition p). */
export function relaySlashAccessFailedLine(why: string): string {
  return `agentvillage-install: relay_slash_access_failed=${JSON.stringify(why)}`;
}

/**
 * Set `relay_slash_access_failed` (the reason, or null on a clean run) in this run's status file, as
 * `recordSlashAccessStatus` sets `slash_access_failed`: its own field, so the file says which gate was not written.
 * A missing or unreadable file is left alone.
 *
 * @returns Whether the field was written.
 */
export function recordRelaySlashAccessStatus(home: string, failed: string | null): boolean {
  const path = installStatusPath(home);
  let status: Record<string, unknown>;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    status = parsed as Record<string, unknown>;
  } catch {
    return false;
  }
  status.relay_slash_access_failed = failed;
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(status)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  return true;
}

/** The one stdout line printed when the model observer's list step failed (SEC-6 half 2, fix round 1, S2). */
export function modelAllowFailedLine(why: string): string {
  return `agentvillage-install: model_allow_failed=${JSON.stringify(why)}`;
}

/**
 * Set `model_allow_failed` (the reason, or null on a clean run) in this run's status file, as
 * `recordSlashAccessStatus` sets its field. A missing or unreadable file is left alone.
 *
 * @returns Whether the field was written.
 */
export function recordModelAllowStatus(home: string, failed: string | null): boolean {
  const path = installStatusPath(home);
  let status: Record<string, unknown>;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    status = parsed as Record<string, unknown>;
  } catch {
    return false;
  }
  status.model_allow_failed = failed;
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(status)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  return true;
}

/** Record the separate read-only covered-job audit; never a remote-repeat or AGENTS-loaded receipt. */
export function recordPostVillageAuditStatus(home: string, audit: import("./post_village_audit").PostVillageAudit): boolean {
  const path = installStatusPath(home);
  const previous: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!previous || typeof previous !== "object" || Array.isArray(previous)) return false;
  const text = JSON.stringify({ ...previous, post_village_policy: audit }) + "\n";
  const tmp = `${path}.${process.pid}.post-village.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 }); chmodSync(tmp, 0o600); renameSync(tmp, path);
  return true;
}

/**
 * Set `telegram_conflict_patch` (the step's word: `applied`, `already-applied`, `anchor-missing`, ...) in this
 * run's status file, as `recordSlashAccessStatus` sets its field. Written only by a sleep-mode install, the one
 * kind that runs the step (docs/sleep-mode.md), so a box with sleep mode off keeps the file as before. A missing
 * or unreadable file is left alone.
 *
 * @returns Whether the field was written.
 */
export function recordTelegramConflictPatchStatus(home: string, status: string): boolean {
  const path = installStatusPath(home);
  let current: Record<string, unknown>;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    current = parsed as Record<string, unknown>;
  } catch {
    return false;
  }
  current.telegram_conflict_patch = status;
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(current)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  return true;
}

/**
 * Set `index_skipped: true` in this run's status file, as `recordTelegramConflictPatchStatus` sets its field.
 * Written only by an install with `--skip-index` (a box with no Index server); every install writes the file afresh,
 * so one without the flag leaves the field out and the box is back to the welcome with Index. The welcome gate's
 * script reads it (skills/index-network/scripts/welcome.ts indexSkipped): no Index call, no intents part. A missing
 * or unreadable file is left alone.
 *
 * @returns Whether the field was written.
 */
export function recordIndexSkippedStatus(home: string): boolean {
  const path = installStatusPath(home);
  let current: Record<string, unknown>;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    current = parsed as Record<string, unknown>;
  } catch {
    return false;
  }
  current.index_skipped = true;
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(current)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  return true;
}

/**
 * Set `no_telegram: true` in this run's status file, as `recordIndexSkippedStatus` sets its field: written only by an
 * install whose staged files left out the approvals bot's Telegram words (`--no-telegram` with no bot token on the box,
 * box_place.ts noTelegramStaging). Every install writes the file afresh, so one without it leaves the field out. The
 * welcome reads it (box-community.ts stagedWithoutTelegram) to leave out its Telegram voice-note line; the plugins'
 * run-time reads look at the bot token itself. A missing or unreadable file is left alone.
 *
 * @returns Whether the field was written.
 */
export function recordNoTelegramStatus(home: string): boolean {
  const path = installStatusPath(home);
  let current: Record<string, unknown>;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    current = parsed as Record<string, unknown>;
  } catch {
    return false;
  }
  current.no_telegram = true;
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(current)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  return true;
}

/**
 * Set `browser_off: true` in the status file, or take it out: this box's browser tool is off by the installer's hand
 * (browser.ts configureBrowser, the one caller, beside the change itself). `writeInstallStatus` carries it over, so it
 * stands until configureBrowser takes it out. A missing or unreadable file is left alone.
 *
 * @returns Whether the field was written.
 */
export function recordBrowserOffStatus(home: string, off: boolean): boolean {
  const path = installStatusPath(home);
  let current: Record<string, unknown>;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    current = parsed as Record<string, unknown>;
  } catch {
    return false;
  }
  if (off) current.browser_off = true;
  else delete current.browser_off;
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(current)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  return true;
}

/**
 * Set `community_name` and `agent_name` in the status file the last install left, each only when this install was given
 * it (`--community-name`, `--agent-name`, checked by box_place.ts), before the first step of an install for a community
 * of its own; every install writes the file afresh with its own names, so one without a flag leaves the field out. The welcome gate's script and the name gate read them (skills/agent-profile/scripts/box-community.ts).
 * Nothing to record: nothing written. A missing or unreadable file is left alone.
 *
 * @returns Whether the fields were written (true when there was nothing to write).
 */
export function recordBoxNamesStatus(home: string, names: { community: string | null; agent: string | null }): boolean {
  if (names.community === null && names.agent === null) return true;
  const path = installStatusPath(home);
  let current: Record<string, unknown>;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    current = parsed as Record<string, unknown>;
  } catch {
    return false;
  }
  if (names.community !== null) current.community_name = names.community;
  if (names.agent !== null) current.agent_name = names.agent;
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(current)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  return true;
}
