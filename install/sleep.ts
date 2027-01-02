#!/usr/bin/env bun
/**
 * v3 sleep mode commands (docs/sleep-mode.md): what the control plane execs on a
 * box that is stopped or suspended most of the day (`AV_SLEEP_MODE`). Run from
 * the overlay checkout with HERMES_HOME set to the tenant's home, as
 * install/jobs.ts is:
 *
 *   bun install/sleep.ts jobs               the jobs the control plane fires, read now
 *   bun install/sleep.ts fire --job <name> [--slot <ISO>]
 *                                           run one paused job once, now (`daily-digest`, or its key `brief`);
 *                                           with the slot's instant, at most once for that slot
 *   bun install/sleep.ts wake --pack-set <set> --pack-url <url> --pack-sha <sha256>
 *                                           at box start or resume: jobs found running paused; the community pack at that pinned version
 *   bun install/sleep.ts wake --pack-set <set> --pack none
 *                                           the same, when the community has no pack: the set is switched off
 *   bun install/sleep.ts wake               no pack: jobs found running paused; under sleep mode no knowledge sync at all
 *   bun install/sleep.ts quiesce            before suspend or stop: busy while a job runs, else the last backup and events, bounded;
 *                                           when the box may sleep, `next_due`: when its next reminder is due
 *   bun install/sleep.ts hold --for <s>     under sleep mode, the keep-awake lease: hold the box awake s seconds (1 to 3600)
 *                                           past now plus Hermes's idle timeout; settles a stale draining (up to 20 s); exit 4 state-unreadable
 *
 * Every command prints exactly one line of JSON on stdout; everything else
 * goes to stderr. Exit codes: 0 done; 1 a step failed; 2 refused before
 * anything changed (for `fire`, also `run-paused`); 4 `busy` (another job
 * command holds the jobs lock; for quiesce, also work running; for hold and, under
 * sleep mode, fire, also a gateway state that cannot be read: `state-unreadable`). `fire`'s codes
 * per run outcome: RUN_EXIT and docs/sleep-mode.md; quiesce's: quiesceCommand.
 * `wake` always exits 0: it may not hold up a wake.
 *
 * A bare `wake` with sleep mode off (today's boxes) is as it was before the
 * pack arguments existed (the Edge India sync when stale). Pack arguments are
 * honoured whatever the switch says, and with them the unpinned sync never runs.
 *
 * Under sleep mode the installer leaves every Edge job paused (install_index.ts)
 * and Hermes refuses `cron run` on a paused job ("Job is paused/disabled; resume
 * it before running.", tools/cronjob_tools.py:196 at v2026.9.24). So `fire` is
 * resume, run, pause, and it applies the gates a resume must: the post-village
 * policy, a resident's or an admin's hold, and the pending alert's switch.
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { spawnSync, execFileSync } from "node:child_process";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { archivePushOn, archiveSwitchWordOn } from "./archive_option";
import { sleepModeOn } from "./config";
import { hermesBin, hermesExecEnv } from "./hermes_cli";
import { resolveHermesPython } from "./install_approval";
import {
  DIGEST_CRON_SPECS,
  KNOWLEDGE_SYNC_JOB,
  TEMPLATE_JOB_PREFIX,
  cronEditArgs,
  pendingAlertSwitch,
  storedJobEnabled,
} from "./install_index";
import { PREVIEW_JOB_NAME, hermesZone } from "./jobs";
import { postVillageRunnableGatesVerified } from "./post_village_audit";
import { CRON_NAME_PREFIX, hermesHome } from "./paths";
import { readJobRegistry } from "./zzz_job_registry";
import { zzzJobKey, zzzSleepOptIn } from "./zzz_sleep_gate";
import { HERMES_TIMEOUT_MS, HermesTimeout, hermesRunner } from "../skills/index-network/scripts/hermes-cli";
import { communityTimeZone } from "../skills/index-network/scripts/community";
import { readHolds } from "../skills/index-network/scripts/job-holds";
import { TEMPLATE_NAMES, isTemplateName, parseStoredCron } from "../skills/index-network/scripts/job-settings";
import { HERMES_JOB_ID_RE, jobsLockPath, missedSlot, rawSchedule, readJobsStore } from "../skills/index-network/scripts/message-labels";
import { postVillageKeyForAction, postVillageRuntimeAllowed } from "../skills/index-network/scripts/post-village-policy";
import {
  DRAIN_SETTLE_MS,
  FIRE_LEASE_MS,
  LEASE_TOUCH_MS,
  LeaseError,
  type LeaseKeeper,
  heartbeatLive,
  keepLease,
  leaseErrorCode,
  pauseMs,
  readDraining,
  touchLease,
} from "./sleep_lease";
import { type HeldLock, LOCK_STALE_MS, holdsLock, tryAcquireLock } from "../skills/index-network/scripts/state-lock";
import {
  PIN_SHA256_RE,
  RUN_BUDGET_MS as SYNC_RUN_BUDGET_MS,
  type RetireResult,
  SET_NAME_RE,
  STATE_FILE,
  type SyncOptions,
  type SyncResult,
  currentSetDir,
  pinUrlNamesCommit,
  retireKnowledgeSet,
  runKnowledgeSync,
  snapshotSource,
} from "../skills/edge-india/scripts/knowledge-sync";

/** Exit codes, as install/jobs.ts. */
export const EXIT = { done: 0, failed: 1, refused: 2, busy: 4 } as const;

export interface Result {
  code: number;
  out: Record<string, unknown>;
}

const ok = (out: Record<string, unknown>): Result => ({ code: EXIT.done, out: { ok: true, ...out } });
const refused = (error: string, extra: Record<string, unknown> = {}): Result => ({ code: EXIT.refused, out: { ok: false, error, ...extra } });
const failed = (error: string, extra: Record<string, unknown> = {}): Result => ({ code: EXIT.failed, out: { ok: false, error, ...extra } });

// ── Which jobs, by key ──────────────────────────────────────────────────────

/** The two default jobs with no proactive shim, by name. */
const OTHER_KEYS: Record<string, string> = {
  "Edge — memory signal sync": "memory-signals",
  "Edge — token usage audit": "token-audit",
};

/**
 * The key `fire` takes for an Edge job, or null for a job it never fires (the
 * knowledge sync, which `wake` runs; anything not the installer's): a
 * proactive job's shim key (`brief`, `prefetch`, `pending`, ...), a
 * template's `tpl-<name>`, or `memory-signals` / `token-audit`.
 */
export function sleepJobKey(name: string): string | null {
  if (name.startsWith(TEMPLATE_JOB_PREFIX)) {
    const template = name.slice(TEMPLATE_JOB_PREFIX.length);
    return isTemplateName(template) ? `tpl-${template}` : null;
  }
  const spec = DIGEST_CRON_SPECS.find((entry) => entry.name === name);
  if (!spec || spec.name === KNOWLEDGE_SYNC_JOB) return null;
  const proactive = /^agentvillage_proactive_(.+)\.sh$/.exec(spec.scriptInstallName ?? "");
  return proactive ? proactive[1]! : OTHER_KEYS[name] ?? null;
}

/**
 * A job's overlay name as a shell-safe word: the name after `Edge — `,
 * lowercased, each run of other characters one `-` (`daily-digest`,
 * `opportunity-drop-midday`, `template-brief`). It matches the control
 * plane's slot job names (`^[a-z0-9][a-z0-9-]{0,63}$`).
 */
export function sleepJobSlug(name: string): string {
  return name.slice(CRON_NAME_PREFIX.length).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/** Every job name `fire` can run: the installer's but the knowledge sync, then the templates. */
const FIREABLE_NAMES: readonly string[] = [
  ...DIGEST_CRON_SPECS.map((spec) => spec.name).filter((name) => sleepJobKey(name) !== null),
  ...TEMPLATE_NAMES.map((template) => `${TEMPLATE_JOB_PREFIX}${template}`),
];

/**
 * The overlay job name `job` names, or null: the name itself, its slug
 * (`daily-digest`) or its key (`brief`). The name returned is this file's,
 * never one read from jobs.json.
 */
export function sleepJobName(job: string): string | null {
  return FIREABLE_NAMES.find((name) => name === job || sleepJobSlug(name) === job || sleepJobKey(name) === job) ?? null;
}

type StoredJob = {
  id: string; name: string; enabled?: unknown; state?: unknown; paused_at?: unknown; no_agent?: unknown; schedule?: unknown;
  next_run_at?: unknown; last_run_at?: unknown; last_status?: unknown; fire_claim?: unknown; pending_slot?: unknown;
};

function storedJobs(home: string): StoredJob[] | null {
  const store = readJobsStore(home);
  if ("unreadable" in store) return null;
  return store.jobs.filter((job): job is StoredJob =>
    Boolean(job) && typeof job === "object" && typeof (job as StoredJob).name === "string" && typeof (job as StoredJob).id === "string");
}

/**
 * Why a job may not be fired now, or null: the post-village policy keeps it
 * off (which also counts a hold on its covered names), or a covered job's
 * runnable shape (prompt, script and reader digests,
 * post-village-runnable-pins.json) is not proven; a hold pauses it (or the
 * holds file cannot be read); or it is the pending alert and its switch is not
 * on. The same gates a resume of the job meets (install/jobs.ts set,
 * pause-job.ts). `job` is the job as jobs.json holds it now.
 */
export function fireRefusal(home: string, key: string, job: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env, now: Date = new Date()): string | null {
  const policyKey = postVillageKeyForAction(key);
  if (policyKey && !postVillageRuntimeAllowed(home, policyKey)) return "post-village-disabled";
  if (policyKey && !postVillageRunnableGatesVerified(home, policyKey, job, now)) return "post-village-gates-unverified";
  const holds = readHolds(home);
  if (holds.status !== "ok") return "holds-unreadable";
  if (typeof job.id === "string" && holds.holds.get(job.id)?.state === "paused") return "held";
  if (key === "pending" && pendingAlertSwitch(["bun"], env) !== "on") return "pending-alert-off";
  return null;
}

/** "HH:MM" for each firing of a schedule that fires every day, in Hermes's zone; null for any other shape. */
export function dailyTimes(expr: string): string[] | null {
  const cron = parseStoredCron(expr);
  if (!cron || expr.split(" ").slice(2).some((field) => field !== "*")) return null;
  const pad = (n: number) => String(n).padStart(2, "0");
  return cron.hours.flatMap((h) => cron.minutes.map((m) => `${pad(h)}:${pad(m)}`)).sort();
}

/**
 * Every job `fire` can run on this box, read from `cron/jobs.json` now: key,
 * id, schedule (canonical, or null), its daily wall-clock times in `timezone`
 * (Hermes's zone; null when it cannot be determined; `communityTimezone` beside it),
 * whether a model may take part (`needsModel`: false only for a no_agent
 * job; for the others the job's script decides each run), and whether `fire`
 * would refuse it now (`refused`). Names are this file's, never jobs.json's.
 */
export function sleepJobs(home: string, env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  const all = storedJobs(home);
  const jobs = (all ?? []).flatMap((job) => {
    const key = sleepJobKey(job.name);
    if (!key || !HERMES_JOB_ID_RE.test(job.id)) return [];
    const cron = parseStoredCron(rawSchedule(job));
    const name = sleepJobName(key)!;
    return [{
      key,
      name,
      slug: sleepJobSlug(name),
      id: job.id,
      schedule: cron ? cron.expr : null,
      times: cron ? dailyTimes(cron.expr) : null,
      needsModel: job.no_agent !== true,
      paused: !storedJobEnabled(job),
      refused: fireRefusal(home, key, job, env),
      fire: `bun install/sleep.ts fire --job ${sleepJobSlug(name)}`,
    }];
  });
  return {
    v: 1,
    store: all === null ? "unreadable" : "ok",
    sleepMode: sleepModeOn(env),
    // The zone the stored schedules (and `times`) are in, and the community's (AV_COMMUNITY_TIMEZONE),
    // which the delivery windows are read in; a box whose two differ says so here.
    timezone: hermesZone(home),
    communityTimezone: communityTimeZone(env),
    knowledgeSync: "bun install/sleep.ts wake",
    jobs,
  };
}

// ── fire ────────────────────────────────────────────────────────────────────

/**
 * `fire`'s time bound, one deadline for the whole command: every Hermes step (each at most
 * HERMES_TIMEOUT_MS) and the run (at most FIRE_RUN_TIMEOUT_MS) get only what is left of
 * FIRE_WORST_CASE_MS after FIRE_CLEANUP_RESERVE_MS, which is kept for the pause at the end (two
 * attempts). So a fire answers within FIRE_WORST_CASE_MS plus its own start, under the control
 * plane's 600 s exec limit (wake-slots WAKE_SLOTS_JOB_TIMEOUT_S), and the exec is never cut between
 * the resume and the pause. A step with under FIRE_MIN_STEP_MS left is not started (`fire-deadline`).
 * Under sleep mode the lease comes before this deadline starts, and adds at most 2 s waiting for its
 * lock, 200 ms for a state re-read, DRAIN_SETTLE_MS (20 s) settling a stale `draining`, and 2 s for
 * the second touch's lock: about 24 s, so 540 s plus 24 s stays under the 600 s.
 */
export const FIRE_RUN_TIMEOUT_MS = 360_000;
export const FIRE_WORST_CASE_MS = 540_000;
export const FIRE_CLEANUP_RESERVE_MS = 2 * HERMES_TIMEOUT_MS;
export const FIRE_MIN_STEP_MS = 5_000;

/**
 * At the check before the run the job's next run must be at least this far off. Hermes's ticker takes
 * a recurring job only once its next run is due (cron/jobs.py _evaluate_due_job, claim_job_for_fire at
 * v2026.9.24), so from the check to the run's own claim (`hermes cron run` starting) no tick can take
 * this occurrence, finish it and let the run take it again.
 */
export const FIRE_SLOT_GUARD_MS = 60_000;

/** Hermes's fire-claim lease (cron/constants.py FIRE_CLAIM_TTL_SECONDS at v2026.9.24). */
export const FIRE_CLAIM_TTL_MS = 300_000;

/** The verdict line `hermes cron run` prints last (hermes_cli/cron.py _run_outcome), as a code. */
const RUN_OUTCOMES: Record<string, string> = {
  "Ran now: succeeded.": "succeeded",
  "Ran now: failed.": "failed",
  "Running in background.": "background",
  "It will run on the next scheduler tick.": "queued",
  "Job is paused/disabled; resume it before running.": "paused",
  "Job is already being fired by the scheduler; not run again.": "skipped",
  "Already being fired by the scheduler; not run again.": "skipped",
  "Job is already running (a scheduler tick or another manual run is executing it); not started again.": "skipped",
  "Job no longer exists; nothing to run.": "missing",
};

export function runOutcome(stdout: string): string {
  const lines = stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  const last = lines.at(-1) ?? "";
  if (/^Running in background \(delegation [A-Za-z0-9_-]{1,64}\)\.$/.test(last)) return "background";
  return RUN_OUTCOMES[last] ?? "unknown";
}

/**
 * `fire`'s exit code and error word for each run outcome. 0 for a run that happened or is under
 * way: here (`succeeded`, `background`), or under Hermes's scheduler, which took this occurrence
 * (`skipped`: it finished it, `last_status` ok; `in-progress`: it holds the job's claim now, its
 * result unknown; one run per occurrence either way, so the control plane must not fire it again,
 * nor sleep the box under it). 2 for `paused`: Hermes found the job paused at the run (a hold
 * landed between the resume and the run). 1 for the rest: `failed` (here, or the scheduler's run of
 * this occurrence, `ranBy: "scheduler"`); `queued` (the job is paused again, so the queued run never
 * happens); `missing` (removed meanwhile); `slot-due` (its next run is due within
 * FIRE_SLOT_GUARD_MS, so Hermes's ticker may take it: nothing ran; fire after the slot); `unknown`
 * (a line this table does not know, or a scheduler run with no known status). 2 for `changed-under-fire`: the row
 * read last before the run, under the lock, failed a gate the first read passed, or is no longer the one row with
 * the job's name and id (finalRead; `reason` names the rule); nothing ran, the job is paused again.
 */
export const RUN_EXIT: Record<string, { code: number; error?: string }> = {
  succeeded: { code: EXIT.done },
  background: { code: EXIT.done },
  skipped: { code: EXIT.done },
  "in-progress": { code: EXIT.done },
  paused: { code: EXIT.refused, error: "run-paused" },
  failed: { code: EXIT.failed, error: "run-failed" },
  queued: { code: EXIT.failed, error: "run-queued" },
  missing: { code: EXIT.failed, error: "run-missing" },
  "slot-due": { code: EXIT.failed, error: "slot-due" },
  "changed-under-fire": { code: EXIT.refused, error: "changed-under-fire" },
  unknown: { code: EXIT.failed, error: "run-unknown" },
};

export interface FireContext {
  home: string;
  /** One short Hermes command (resume, edit, pause), killed after `timeoutMs` (HERMES_TIMEOUT_MS when absent); throws on a non-zero exit, HermesTimeout at its timeout. */
  hermes: (args: string[], timeoutMs?: number) => void;
  /** `hermes cron run <id>`, killed after `timeoutMs`: its stdout; throws as `hermes` does. */
  run: (id: string, timeoutMs?: number) => string;
  env: NodeJS.ProcessEnv;
  /** Epoch ms, for the deadlines (Date.now when absent). */
  clock?: () => number;
  /** Under sleep mode, what renews the lease while the fire lives (keepLease when absent; tests count it). */
  keepLease?: (home: string, everyMs: number, aheadMs: number) => LeaseKeeper;
  /** How often it renews (LEASE_TOUCH_MS when absent; tests shorten it). */
  leaseTouchMs?: number;
  /** The lease's clock and settle wait (takeLease; Date.now and pauseMs when absent). Not `clock`, which is the deadline's. */
  lease?: LeaseTiming;
}

// ── the keep-awake lease (install/sleep_lease.ts) ──

/** `hold --for`'s upper bound, in seconds. */
export const HOLD_MAX_S = 3600;

/** The lease's busy answer: the gateway's state file cannot be read (`state-unreadable`), so the lease cannot tell. Nothing ran. */
const leaseBusy = (reason: "state-unreadable"): Result => ({ code: EXIT.busy, out: { ok: false, busy: true, reason } });

/** The lease's clock and its settle wait (Date.now and pauseMs when absent; tests inject both). */
export interface LeaseTiming {
  clock?: () => number;
  pause?: (ms: number) => void;
}

/** takeLease's answer: `refusal` the command's answer when it must stop; else it goes on, `untilMs` its lease's end, `settled` when it waited DRAIN_SETTLE_MS. */
type LeaseTaken = { refusal: Result } | { refusal: null; untilMs: number; settled: boolean };

function leaseRefusal(err: unknown): Result {
  if (err instanceof LeaseError && err.code === "lease-as-root") return refused("lease-as-root");
  return failed("lease-failed", { reason: leaseErrorCode(err) });
}

/**
 * The lease, as `hold` and `fire` take it, `leaseMs` long. In one locked step, read the heartbeat's prior time and set
 * it to now plus `leaseMs` (never back); THEN read the gateway's state. Its answers: exit 2 `lease-as-root` (run as
 * the agent; nothing made or opened), exit 1 `lease-failed` (a touch failed; `lease-locked` when the lease's lock
 * stayed held for 2 s), exit 4 `state-unreadable` (the state cannot be read twice: it cannot tell, so fail closed);
 * else go on. `draining` is settled here and never answered (spec errata row 9): after a suspend and its wake Hermes
 * leaves the word on disk until a resident's message, and the word gates no work inside Hermes. A prior heartbeat
 * within LEASE_LIVE_MS (heartbeatLive) means Hermes was not idle, so no drain can be under way: go on at once.
 * Otherwise wait DRAIN_SETTLE_MS, touch again to the clock's now after the wait plus `leaseMs` (if the box froze in
 * the wait, this process resumes after the wake and the first touch may have run out), and go on, with no second
 * read: a real drain would have frozen the box within the wait, and the first touch stops a new one starting.
 */
function takeLease(home: string, leaseMs: number, timing: LeaseTiming = {}): LeaseTaken {
  const clock = timing.clock ?? Date.now;
  const now = clock();
  let prior: number | null;
  try {
    prior = touchLease(home, now + leaseMs);
  } catch (err) {
    return { refusal: leaseRefusal(err) };
  }
  const state = readDraining(home);
  if (state === "state-unreadable") return { refusal: leaseBusy(state) };
  if (state === "not-draining") return { refusal: null, untilMs: now + leaseMs, settled: false };
  const live = heartbeatLive(prior, now);
  if (live) return { refusal: null, untilMs: now + leaseMs, settled: false };
  (timing.pause ?? pauseMs)(DRAIN_SETTLE_MS);
  const after = clock() + leaseMs;
  try {
    touchLease(home, after);
  } catch (err) {
    return { refusal: leaseRefusal(err) };
  }
  return { refusal: null, untilMs: after, settled: true };
}

/**
 * `hold --for <seconds>` (sleep mode only; runSleepCommand checks the switch and the argument): the box stays awake
 * until now plus `seconds` plus Hermes's idle timeout. A longer hold already in place is kept: a lease is never moved
 * back, so it cannot be given back early. A stale `draining` is settled (takeLease): `"settled":true` is added when it
 * waited DRAIN_SETTLE_MS, and `until` is then counted from the second touch. Runs nothing else.
 */
export function holdCommand(home: string, seconds: number, timing: LeaseTiming = {}): Result {
  const taken = takeLease(home, seconds * 1000, timing);
  if (taken.refusal) return taken.refusal;
  return ok({ held_s: seconds, until: new Date(taken.untilMs).toISOString(), ...(taken.settled ? { settled: true } : {}) });
}

/** A job as `cron/jobs.json` holds it now: the record, `missing` (no such id), or `unreadable` (the store). */
type JobRead = StoredJob | "missing" | "unreadable";

function jobNow(home: string, id: string): JobRead {
  const all = storedJobs(home);
  if (all === null) return "unreadable";
  return all.find((job) => job.id === id) ?? "missing";
}

/** Every object row of `cron/jobs.json` now, whatever its fields hold (as Hermes loads them), or null when the store is unreadable. */
function storeRows(home: string): Record<string, unknown>[] | null {
  const store = readJobsStore(home);
  if ("unreadable" in store) return null;
  return store.jobs.filter((job): job is Record<string, unknown> => Boolean(job) && typeof job === "object" && !Array.isArray(job));
}

/**
 * The one row `fire` may run for `name`, or why not: the only row with that name, its id one Hermes makes, and the
 * only row `hermes cron run <id>` could take. Hermes runs the first row with the id, else a row whose name is the id
 * in any case (cron/jobs.py get_job :1860, resolve_job_ref :1878-1893 at v2026.9.24), so a second such row is
 * `job-ambiguous` (push security review on main d8c57c4b: a row the agent plants with the job's id).
 */
function oneRow(rows: Record<string, unknown>[], name: string): StoredJob | "job-not-installed" | "job-ambiguous" | "job-unreadable" {
  const named = rows.filter((row) => row.name === name);
  if (named.length === 0) return "job-not-installed";
  if (named.length > 1) return "job-ambiguous";
  const job = named[0]!;
  if (typeof job.id !== "string" || !HERMES_JOB_ID_RE.test(job.id)) return "job-unreadable";
  const id = job.id;
  if (rows.some((row) => row !== job && (row.id === id || (typeof row.name === "string" && row.name.toLowerCase() === id)))) return "job-ambiguous";
  return job as StoredJob;
}

/**
 * The row the run will take, read last, just before the run and still under the jobs lock, with every gate the first
 * read met applied again (push security review on main d8c57c4b): the agent may write its own `cron/jobs.json`, holds
 * and `.env` between that read and the run, and Hermes runs whatever row holds the id when the run starts. The row
 * (the run may go on), `unreadable` / `missing` (as before), the scheduler's (otherOwner), `slot-due`, `paused` (a
 * pause landed meanwhile: what Hermes would answer, `run-paused`), or `changed-under-fire` with the rule that refused:
 * `lock-lost`, the identity (`job-not-installed`, `job-ambiguous`, `job-unreadable`), a gate (fireRefusal's word), or
 * `slot-taken`.
 */
function finalRead(ctx: FireContext, lock: HeldLock, key: string, name: string, id: string, lastRunBefore: unknown, slotMs: number | null, nowMs: number):
  { outcome: string; reason?: string; ranBy?: string; lastStatus?: unknown } | null {
  const changed = (reason: string) => ({ outcome: "changed-under-fire", reason });
  if (!holdsLock(lock)) return changed("lock-lost");
  const rows = storeRows(ctx.home);
  if (rows === null) return { outcome: "unreadable" };
  if (!rows.some((row) => row.id === id)) return { outcome: "missing" };
  const row = oneRow(rows, name);
  if (typeof row === "string") return changed(row);
  if (row.id !== id) return changed("job-ambiguous");
  const scheduler = otherOwner(row, lastRunBefore, nowMs);
  if (scheduler) return scheduler;
  if (missedSlot(row, new Date(nowMs + FIRE_SLOT_GUARD_MS))) return { outcome: "slot-due" };
  if (!storedJobEnabled(row)) return { outcome: "paused" };
  const why = fireRefusal(ctx.home, key, row as Record<string, unknown>, ctx.env, new Date(nowMs));
  if (why) return changed(why);
  if (slotMs !== null && slotTaken(ctx.home, row, slotMs, nowMs)) return changed("slot-taken");
  return null;
}

/**
 * Whether a claim stamp (`fire_claim`, `pending_slot`) is live as Hermes reads it
 * (cron/jobs.py _claim_is_live): stamped within FIRE_CLAIM_TTL_MS, not in the future, and its
 * owner not provably dead (a pid on this host that no longer exists).
 */
export function claimLive(stamp: unknown, nowMs: number): boolean {
  if (!stamp || typeof stamp !== "object") return false;
  const at = Date.parse(String((stamp as { at?: unknown }).at ?? ""));
  const age = nowMs - at;
  if (!Number.isFinite(age) || age < 0 || age >= FIRE_CLAIM_TTL_MS) return false;
  return ownerLive((stamp as { by?: unknown }).by);
}

/** A stamp's owner (`host:pid[:token]`) as Hermes reads it: live unless it is a pid on this host that no longer exists. */
function ownerLive(by: unknown): boolean {
  const [host, pid] = String(by ?? "").split(":");
  if (!host || !pid || !/^\d+$/.test(pid) || host !== hostname()) return true;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

// ── one run per slot, across fires (review S1 on #645) ──

/** `--slot`: an ISO 8601 instant with its zone (`Z` or `±HH:MM`), as the control plane names an occurrence. */
const SLOT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** The slot's instant as epoch ms, or null when `text` is not one. */
export function parseSlot(text: string): number | null {
  if (!SLOT_RE.test(text)) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * `$HERMES_HOME/av-events/sleep-fire-slots.json`, `{"version":1,"jobs":{"<id>":{slot, at, by}}}`: per job, the
 * newest `fire` that went on to run it: its slot (left out when it was given none), when and by which process
 * (`host:pid:start`; the start tells it from a later process with the same pid, after a restart say). Written under
 * the jobs lock just before the lock is released for the run, so a second fire of that slot sees it while the first
 * is still alive, however long its run takes (Hermes's claim lease is 300 s, the run's cap 360 s, and `last_run_at`
 * is written only when the run ends), and the pause sweep leaves the job to its fire (pauseRunningJobs). Once the run
 * ends, `last_run_at` speaks for the slot.
 */
export function fireSlotsPath(home: string): string {
  return join(home, "av-events", "sleep-fire-slots.json");
}

type FireSlot = { slot?: unknown; at?: unknown; by?: unknown };

function readFireSlots(home: string): Record<string, FireSlot> {
  try {
    const value = JSON.parse(readFileSync(fireSlotsPath(home), "utf8")) as { version?: unknown; jobs?: unknown };
    return value.version === 1 && value.jobs && typeof value.jobs === "object" && !Array.isArray(value.jobs) ? value.jobs as Record<string, FireSlot> : {};
  } catch {
    return {};
  }
}

function writeFireSlot(home: string, id: string, entry: FireSlot): void {
  const path = fireSlotsPath(home);
  mkdirSync(join(home, "av-events"), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ version: 1, jobs: { ...readFireSlots(home), [id]: entry } })}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

/**
 * Whether this slot (or a later one) of the job was already taken, and by whom, or null: `skipped` when its
 * `last_run_at` is at or after the slot with `last_status` ok (a run that failed may be fired again); `in-progress`
 * while a live fire took a slot at or after it (its process alive, within FIRE_WORST_CASE_MS and a minute).
 */
function slotTaken(home: string, job: StoredJob, slotMs: number, nowMs: number): Record<string, unknown> | null {
  const lastRun = typeof job.last_run_at === "string" ? Date.parse(job.last_run_at) : NaN;
  if (job.last_status === "ok" && Number.isFinite(lastRun) && lastRun >= slotMs) {
    return { outcome: "skipped", ranBy: "earlier-run", lastRunAt: job.last_run_at, lastStatus: job.last_status };
  }
  const taken = readFireSlots(home)[job.id];
  const takenSlot = typeof taken?.slot === "string" ? parseSlot(taken.slot) : null;
  if (takenSlot !== null && takenSlot >= slotMs && fireLive(taken, nowMs)) return { outcome: "in-progress", ranBy: "fire" };
  return null;
}

/** Whether a recorded fire is still running: its process alive (and still that one), within FIRE_WORST_CASE_MS and a minute. */
function fireLive(taken: FireSlot | undefined, nowMs: number): boolean {
  const age = nowMs - Date.parse(String(taken?.at ?? ""));
  return Number.isFinite(age) && age >= 0 && age < FIRE_WORST_CASE_MS + 60_000 && ownerLive(taken?.by) && sameProcess(taken?.by);
}

/**
 * When the process `pid` started, as one word, or null when that cannot be told: the kernel's own count
 * (`/proc/<pid>/stat`, field 22) where there is a /proc (the box), else `ps`'s start time of that one pid.
 */
function processStart(pid: number): string | null {
  try {
    if (existsSync("/proc/self/stat")) {
      const stat = readFileSync(`/proc/${pid}/stat`, "latin1");
      return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] || null;
    }
    const ps = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 5_000, env: { ...process.env, LC_ALL: "C" } });
    return ps.status === 0 ? ps.stdout.trim().replace(/[^A-Za-z0-9]+/g, "-") || null : null;
  } catch {
    return null;
  }
}

/** This process as a fire's record names it: `host:pid:start` (`host:pid` where the start cannot be told). */
function thisFire(): string {
  const start = processStart(process.pid);
  return `${hostname()}:${process.pid}${start ? `:${start}` : ""}`;
}

/** Whether the pid a fire's record names is still the process that wrote it: false only when that pid started at another time. */
function sameProcess(by: unknown): boolean {
  const [host, pid, start] = String(by ?? "").split(":");
  if (!start || host !== hostname() || !/^\d+$/.test(pid ?? "")) return true;
  const now = processStart(Number(pid));
  return now === null || now === start;
}

/**
 * Who has this occurrence, read from the job now, or null when nobody does: `in-progress` while
 * Hermes's scheduler holds the job (its fire claim, or a slot it dispatched and has not yet
 * claimed); once `last_run_at` moved since `lastRunBefore`, that run's result (`skipped` for
 * `last_status` ok, `failed`, or `unknown`). `ranBy` names the scheduler then.
 */
function otherOwner(job: StoredJob, lastRunBefore: unknown, nowMs: number): { outcome: string; ranBy: string; lastStatus?: unknown } | null {
  if (claimLive(job.fire_claim, nowMs) || claimLive(job.pending_slot, nowMs)) return { outcome: "in-progress", ranBy: "scheduler" };
  if (job.last_run_at === lastRunBefore) return null;
  const status = job.last_status;
  const outcome = status === "ok" ? "skipped" : status === "error" || status === "delivery_failed" ? "failed" : "unknown";
  return { outcome, ranBy: "scheduler", lastStatus: status ?? null };
}

/** How a pause back ended: read back paused (or the job gone), still running, or not known (the store unreadable). */
type PauseState = "paused" | "running" | "unconfirmed";

/**
 * Pause a job and read it back, twice at most, each attempt within what is left before `deadline`
 * (and while `lock`, when given, is still ours). Only a readable store that shows the job paused or
 * gone confirms it.
 */
function pauseBack(ctx: FireContext, id: string, deadline: number, lock?: HeldLock): PauseState {
  const clock = ctx.clock ?? Date.now;
  let state: PauseState = "running";
  for (let attempt = 0; attempt < 2; attempt++) {
    const left = deadline - clock();
    if (left < FIRE_MIN_STEP_MS || (lock && !holdsLock(lock))) break;
    try {
      ctx.hermes(["cron", "pause", id], Math.min(HERMES_TIMEOUT_MS, left));
    } catch {
      // a pause saved and then failed still reads back paused
    }
    // Every row with the id (a planted second one too: Hermes's ticker would fire any of them).
    const rows = storeRows(ctx.home);
    if (rows !== null && rows.every((row) => row.id !== id || !storedJobEnabled(row))) return "paused";
    state = rows === null ? "unconfirmed" : "running";
  }
  return state;
}

/** The answer for a job that could not be paused back: `left-running`, or `pause-unconfirmed` when the store could not be read. */
function notPaused(state: PauseState, extra: Record<string, unknown>): Result {
  return failed(state === "unconfirmed" ? "pause-unconfirmed" : "left-running", { ...extra, paused: false });
}

/**
 * Run one job once. A paused job is resumed (under the jobs lock, after the gates, read back), run,
 * and paused again (read back; once more if not). Under sleep mode a job found running (a
 * resident's resume, a fire killed mid-run) is run and paused too: the job always ends paused, also
 * when the run throws. A fire killed outright (SIGKILL) is caught up by `wake`, which pauses every
 * fireable job it finds running. One deadline bounds it all (FIRE_WORST_CASE_MS).
 *
 * One run per occurrence. After the resume a slot that passed is re-anchored, and the job is read
 * once more, still under the lock: when Hermes's scheduler took the occurrence meanwhile (it holds
 * the claim, or `last_run_at` moved) `fire` does not run it and reports that run (otherOwner); when
 * its next run is still due within FIRE_SLOT_GUARD_MS (a re-anchor that failed, a fire just before
 * its slot) nothing runs (`slot-due`), since a tick could take it before the run's claim. Otherwise
 * no tick can take this occurrence before the run claims it, and Hermes's claim keeps the rest. A
 * run Hermes answers `skipped` (another owner had the claim) is read back the same way.
 *
 * One run per slot, across fires (review S1 on #645): given `slot` (the occurrence's instant, `--slot`), a fire of
 * a slot that already ran (`skipped`) or that a live fire is running (`in-progress`) answers so, exit 0, before any
 * change (slotTaken); one that goes on to run records the slot first (sleep-fire-slots.json). So the control plane
 * may retry a slot whose reply it lost. Without `slot` nothing here changes: every fire runs.
 *
 * Nothing runs that the gates did not see (push security review on main d8c57c4b): the row the run will take is read
 * last, just before the lock is released for the run, and every gate is applied to it again (finalRead). The run
 * itself holds no lock, and Hermes reads the row by id when `hermes cron run` starts: an edit in that last gap (the
 * release, the CLI's start) is not seen here.
 *
 * Under sleep mode, the keep-awake lease (install/sleep_lease.ts, takeLease) before anything else: the heartbeat set
 * to now plus FIRE_LEASE_MS (never back), then the gateway's state read; unreadable answers exit 4
 * `{"ok":false,"busy":true,"reason":"state-unreadable"}` with nothing run or changed, a failed touch exit 1
 * `lease-failed`, and a fire run as root exit 2 `lease-as-root` (run it as the agent), nothing made, opened or run. A
 * stale `draining` is settled, and nothing is added to the answer: with no live heartbeat the fire waits
 * DRAIN_SETTLE_MS and touches again. That wait comes before the deadline's clock starts (fireJob), so a fire on a cold
 * box answers up to DRAIN_SETTLE_MS later than FIRE_WORST_CASE_MS allows (see there); a `hold` just before it makes
 * the heartbeat live and absorbs the wait. Then the lease is renewed every LEASE_TOUCH_MS while the fire lives, and
 * the renewals stop on every way out. With sleep mode off there is no lease, as before.
 */
export function fireCommand(ctx: FireContext, job: string, slot?: string): Result {
  const name = sleepJobName(job);
  if (!name) return refused("invalid-job");
  const slotMs = slot === undefined ? null : parseSlot(slot);
  if (slot !== undefined && slotMs === null) return refused("invalid-slot");
  if (!sleepModeOn(ctx.env)) return fireJob(ctx, name, slotMs);
  // Under sleep mode the lease comes first, before the jobs lock and any Hermes step (the Mox Fly path spec 2.1 A,
  // 2.3): Hermes's idle rule does not see the run, a separate process. State unreadable: nothing runs, nothing
  // changes. A stale `draining` may wait DRAIN_SETTLE_MS here, before fireJob starts its deadline's clock.
  const taken = takeLease(ctx.home, FIRE_LEASE_MS, ctx.lease);
  if (taken.refusal) return taken.refusal;
  // Renewed to now plus FIRE_LEASE_MS while the fire lives; at its end the renewals stop and nothing else is done to
  // the file, so a finished (or killed) fire leaves at most FIRE_LEASE_MS, and a longer hold set earlier stays.
  const keeper = (ctx.keepLease ?? keepLease)(ctx.home, ctx.leaseTouchMs ?? LEASE_TOUCH_MS, FIRE_LEASE_MS);
  try {
    return fireJob(ctx, name, slotMs);
  } finally {
    keeper.stop();
  }
}

/** fireCommand's run, after its arguments are checked and, under sleep mode, with the lease held. */
function fireJob(ctx: FireContext, name: string, slotMs: number | null): Result {
  const key = sleepJobKey(name)!;
  const clock = ctx.clock ?? Date.now;
  const deadline = clock() + FIRE_WORST_CASE_MS;
  // What a step before the final pause may take: its own cap, never the cleanup's reserve.
  const stepMs = (cap: number) => Math.min(cap, deadline - FIRE_CLEANUP_RESERVE_MS - clock());
  const lock = tryAcquireLock(jobsLockPath(ctx.home));
  if (!lock) return { code: EXIT.busy, out: { ok: false, error: "busy" } };
  let endPaused: boolean;
  let id: string;
  let lastRunBefore: unknown;
  let settled: ReturnType<typeof finalRead> = null;
  try {
    const all = storeRows(ctx.home);
    if (all === null) return failed("jobs-store-unreadable");
    const found = oneRow(all, name);
    if (typeof found === "string") return refused(found, { job: key });
    id = found.id;
    const why = fireRefusal(ctx.home, key, found as Record<string, unknown>, ctx.env);
    if (why) return refused(why, { job: key });
    const taken = slotMs === null ? null : slotTaken(ctx.home, found, slotMs, clock());
    if (taken) return ok({ job: key, id, ...taken, paused: !storedJobEnabled(found) });
    const wasPaused = !storedJobEnabled(found);
    lastRunBefore = found.last_run_at;
    // A job left running fires on the ticker and catches up at each wake: under sleep mode it always ends paused.
    endPaused = wasPaused || sleepModeOn(ctx.env);
    if (wasPaused) {
      try {
        ctx.hermes(["cron", "resume", id], stepMs(HERMES_TIMEOUT_MS));
      } catch (err) {
        // A Hermes that saved the resume and then failed: back to paused.
        const state = pauseBack(ctx, id, deadline, lock);
        if (state !== "paused") return notPaused(state, { job: key, id, step: "resume" });
        return failed(err instanceof HermesTimeout ? "hermes-timeout" : "hermes-failed", { job: key, step: "resume" });
      }
      const now = jobNow(ctx.home, id);
      if (now === "unreadable" || now === "missing" || !storedJobEnabled(now)) {
        const state = pauseBack(ctx, id, deadline, lock);
        if (state !== "paused") return notPaused(state, { job: key, id, step: "resume" });
        return failed(now === "unreadable" ? "jobs-store-unreadable" : "resume-readback", { job: key });
      }
    }
    // Hermes keeps a slot that passed while the job was paused as due (cron/jobs.py:2080-2105), and the
    // next tick would fire it besides this run. Re-applying the schedule re-anchors it from now (an edit
    // of a paused job does not, :1994-2004), as install/jobs.ts set does after a resume.
    const ready = jobNow(ctx.home, id);
    if (endPaused && typeof ready === "object" && missedSlot(ready, new Date(clock()))) {
      const cron = parseStoredCron(rawSchedule(ready));
      const editMs = stepMs(HERMES_TIMEOUT_MS);
      if (cron && editMs >= FIRE_MIN_STEP_MS && holdsLock(lock)) {
        try {
          ctx.hermes(cronEditArgs(id, { schedule: cron.expr }), editMs);
        } catch {
          // read below: a slot still due is `slot-due`
        }
      }
    }
    // The last read before the run, every gate again (finalRead): nothing runs that the gates did not see.
    settled = finalRead(ctx, lock, key, name, id, lastRunBefore, slotMs, clock());
    // This fire goes on to run the job: recorded while the lock is still ours, for a second fire of the slot and for
    // the pause sweep to see. One without a slot never replaces a live fire's record, which holds that fire's slot.
    if (!settled && holdsLock(lock) && (slotMs !== null || !fireLive(readFireSlots(ctx.home)[id], clock()))) {
      const slot = slotMs === null ? {} : { slot: new Date(slotMs).toISOString() };
      try {
        writeFireSlot(ctx.home, id, { ...slot, at: new Date(clock()).toISOString(), by: thisFire() });
      } catch {
        // best effort: once the run ends, its last_run_at keeps the slot
      }
    }
  } finally {
    lock.release();
  }
  let outcome = "error";
  let runError: string | undefined;
  let extra: Record<string, unknown> = {};
  let state: PauseState = "running";
  try {
    if (settled) {
      ({ outcome, ...extra } = settled);
    } else {
      const runMs = stepMs(FIRE_RUN_TIMEOUT_MS);
      if (runMs < FIRE_MIN_STEP_MS) runError = "fire-deadline";
      else {
        outcome = runOutcome(ctx.run(id, runMs));
        if (outcome === "skipped") {
          // Hermes's claim went to another owner: what it did with this occurrence.
          const latest = jobNow(ctx.home, id);
          const other = typeof latest === "object" ? otherOwner(latest, lastRunBefore, clock()) : null;
          ({ outcome, ...extra } = other ?? { outcome: typeof latest === "object" ? "in-progress" : "unknown", ranBy: "scheduler" });
        }
      }
    }
  } catch (err) {
    runError = err instanceof HermesTimeout ? "hermes-timeout" : "hermes-failed";
  } finally {
    state = endPaused ? pauseBack(ctx, id, deadline) : "running";
  }
  const paused = state === "paused";
  if (endPaused && !paused) return notPaused(state, { job: key, id, outcome, ...extra });
  if (runError) return failed(runError, { job: key, id, step: "run", paused });
  if (outcome === "unreadable") return failed("jobs-store-unreadable", { job: key, id, paused });
  const verdict = RUN_EXIT[outcome] ?? RUN_EXIT.unknown!;
  const out = { job: key, id, outcome, ...extra, paused };
  return verdict.code === EXIT.done ? ok(out) : { code: verdict.code, out: { ok: false, error: verdict.error, ...out } };
}

/** The wake's pause sweep and the knowledge sync together end within this (plus process start). */
export const WAKE_BUDGET_MS = 120_000;
/** The share of WAKE_BUDGET_MS the pause sweep may use; the sync gets the rest (at most its own RUN_BUDGET_MS). */
export const WAKE_SWEEP_BUDGET_MS = 45_000;

/** pauseRunningJobs's answer. `notReached`: running jobs the budget left no time for (or the lock was lost before). */
export type SweepResult =
  | { repaused: number; leftRunning: number; unconfirmed: number; notReached: number }
  | "busy"
  | "store-unreadable";

/**
 * Under sleep mode, at a wake (and at quiesce): every job `fire` can run that is found running on Hermes's ticker
 * (a fire killed between its resume and its pause, a resume from outside the overlay), and an installer-owned ZZZ job
 * found running that the box's policy does not opt into (install/zzz_sleep_gate.ts), is paused and
 * read back, all within `budgetMs` (under the jobs lock's 150 s stale time, and each pause only while
 * the lock is still ours). Skipped when another job command holds the lock; an unreadable store is
 * said so, never counted as no job running.
 *
 * A job a live `fire` resumed for its run (fireSlotsPath, fireLive) is left to that fire, which pauses it at its end:
 * Hermes reads the row after the fire has let go of the lock, and refuses a job it finds paused, so a pause in between
 * would lose the slot. Only while the job may still be fired (fireRefusal): one held since then is paused here, and
 * Hermes runs nothing. A fire that was killed is not live, and its job is paused as any other.
 */
export function pauseRunningJobs(ctx: FireContext, budgetMs: number = WAKE_SWEEP_BUDGET_MS): SweepResult {
  const clock = ctx.clock ?? Date.now;
  const deadline = clock() + Math.min(budgetMs, LOCK_STALE_MS - HERMES_TIMEOUT_MS);
  const lock = tryAcquireLock(jobsLockPath(ctx.home));
  if (!lock) return "busy";
  try {
    const all = storedJobs(ctx.home);
    if (all === null) return "store-unreadable";
    const counts = { repaused: 0, leftRunning: 0, unconfirmed: 0, notReached: 0 };
    const fired = readFireSlots(ctx.home);
    for (const job of all) {
      const key = sleepJobKey(job.name);
      const zzz = zzzJobKey(job.name);
      const ours = key !== null || (zzz !== null && !zzzSleepOptIn(ctx.home, zzz));
      if (!ours || !HERMES_JOB_ID_RE.test(job.id) || !storedJobEnabled(job)) continue;
      if (key !== null && fireLive(fired[job.id], clock()) && fireRefusal(ctx.home, key, job as Record<string, unknown>, ctx.env) === null) continue;
      if (deadline - clock() < FIRE_MIN_STEP_MS || !holdsLock(lock)) {
        counts.notReached++;
        continue;
      }
      const state = pauseBack(ctx, job.id, deadline, lock);
      if (state === "paused") counts.repaused++;
      else if (state === "unconfirmed") counts.unconfirmed++;
      else counts.leftRunning++;
    }
    return counts;
  } finally {
    lock.release();
  }
}

export function defaultFireContext(home: string): FireContext {
  const bin = hermesBin();
  const env = hermesExecEnv();
  return {
    home,
    hermes: (args, timeoutMs = HERMES_TIMEOUT_MS) => hermesRunner(bin, env, timeoutMs)(args),
    run: (id, timeoutMs = FIRE_RUN_TIMEOUT_MS) => {
      try {
        return execFileSync(bin, ["cron", "run", id], { stdio: ["ignore", "pipe", "inherit"], env, timeout: timeoutMs, killSignal: "SIGKILL", encoding: "utf8", maxBuffer: 1024 * 1024 });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ETIMEDOUT") throw new HermesTimeout();
        throw err;
      }
    },
    env,
  };
}

// ── wake ────────────────────────────────────────────────────────────────────

/** The knowledge copy is refreshed at a wake when its last sync attempt is older than this (the old job's period). */
export const KNOWLEDGE_STALE_MS = 30 * 60_000;

/**
 * When the knowledge sync last ran, as epoch ms, or null when never: the
 * newer of `knowledge/edge-india/_sync.json`'s `checked_at` (the last run
 * that confirmed the copy) and the time `av-events/knowledge/sync.jsonl` was
 * last written (every run appends one line, a failed one too, so an upstream
 * that keeps failing is retried once per period, not at every wake).
 */
export function knowledgeLastSync(home: string): number | null {
  const times: number[] = [];
  try {
    const state = JSON.parse(readFileSync(join(home, "knowledge", "edge-india", "_sync.json"), "utf8")) as { checked_at?: unknown };
    const at = typeof state.checked_at === "string" ? Date.parse(state.checked_at) : NaN;
    if (Number.isFinite(at)) times.push(at);
  } catch {
    // no copy yet, or unreadable: the log alone decides
  }
  try {
    times.push(statSync(join(home, "av-events", "knowledge", "sync.jsonl")).mtimeMs);
  } catch {
    // never ran
  }
  return times.length ? Math.max(...times) : null;
}

// ── wake's pack arguments: the community pack from the command line ──

export type PackArgs =
  | { kind: "bare" }
  | { kind: "pin"; set: string; url: string; sha: string }
  | { kind: "off"; set: string }
  | { kind: "invalid"; code: string };

const PACK_FLAGS = new Set(["--pack-set", "--pack-url", "--pack-sha", "--pack"]);

/**
 * The pack arguments, strictly: `--flag value` pairs (no `--flag=value`), each
 * flag at most once, and exactly one of the two forms
 *   --pack-set <set> --pack-url <url> --pack-sha <64 lowercase hex>
 *   --pack-set <set> --pack none
 * in any order. The set follows the provider id rule; the URL must pass the
 * sync's own fetch allowlist (no extra hosts) and name a commit (its ref is 40
 * hex); anything else is `invalid` with a code, and nothing is synced.
 */
export function parsePackArgs(args: string[]): PackArgs {
  const invalid = (code: string): PackArgs => ({ kind: "invalid", code });
  if (args.length === 0) return { kind: "bare" };
  const seen = new Map<string, string>();
  for (let at = 0; at < args.length; at += 2) {
    const flag = args[at]!;
    if (!PACK_FLAGS.has(flag)) return invalid("unknown-argument");
    if (seen.has(flag)) return invalid("duplicate-argument");
    const value = args[at + 1];
    if (value === undefined || value.startsWith("--")) return invalid("missing-value");
    seen.set(flag, value);
  }
  const set = seen.get("--pack-set");
  const url = seen.get("--pack-url");
  const sha = seen.get("--pack-sha");
  const pack = seen.get("--pack");
  if (set === undefined) return invalid("no-pack-set");
  if (!SET_NAME_RE.test(set)) return invalid("bad-pack-set");
  if (pack !== undefined) {
    if (pack !== "none") return invalid("bad-pack-value");
    if (url !== undefined || sha !== undefined) return invalid("pack-none-with-url");
    return { kind: "off", set };
  }
  if (url === undefined && sha === undefined) return invalid("no-pack");
  if (url === undefined) return invalid("sha-without-url");
  if (sha === undefined) return invalid("url-without-sha");
  if (!PIN_SHA256_RE.test(sha)) return invalid("bad-pack-sha");
  const source = snapshotSource(url, new Set());
  if (!source.ok) return invalid("bad-pack-url");
  if (!pinUrlNamesCommit(source.manifest)) return invalid("pack-url-not-commit");
  return { kind: "pin", set, url, sha };
}

/** The manifest sha256 the box's copy of a set was written at (its `_sync.json`), or null. */
export function heldPackSha(home: string, set: string): string | null {
  try {
    const state = JSON.parse(readFileSync(join(currentSetDir(home, set), STATE_FILE), "utf8")) as { manifest_sha256?: unknown };
    return typeof state.manifest_sha256 === "string" && PIN_SHA256_RE.test(state.manifest_sha256) ? state.manifest_sha256 : null;
  } catch {
    return null;
  }
}

/** wakeCommand's stand-ins for the knowledge step (tests); the sweep's are its own parameters. */
export interface WakeDeps {
  /** Sleep mode, for a bare wake's knowledge step; default `sleepModeOn()` (the environment, else `$HERMES_HOME/.env`). */
  sleep?: boolean;
  /** A pin: the pinned sync. */
  packSync?: (options: SyncOptions) => Promise<SyncResult>;
  /** `--pack none`. */
  retire?: (options: { home: string; set: string }) => Promise<RetireResult>;
}

/**
 * A wake's knowledge step when it names a pack (any argument): the pinned sync with `budgetMs`
 * (none started under FIRE_MIN_STEP_MS: `skipped`, `wake-budget`), `--pack none`, or, for
 * malformed arguments, `refused` with the code. Never the unpinned sync.
 */
async function packWake(home: string, parsed: PackArgs, budgetMs: number, deps: WakeDeps): Promise<Record<string, unknown>> {
  if (parsed.kind === "bare") return { knowledgeSync: "no-pack", pack: { status: "none", sha: null } };
  if (parsed.kind === "invalid") {
    return { knowledgeSync: "refused", reason: parsed.code, pack: { status: "invalid", code: parsed.code, sha: null } };
  }
  const { set } = parsed;
  if (parsed.kind === "off") {
    let retired: RetireResult;
    try {
      retired = await (deps.retire ?? retireKnowledgeSet)({ home, set });
    } catch {
      retired = { status: "failed", reason: "error" };
    }
    const sha = heldPackSha(home, set);
    const pack = retired.status === "off" ? { set, status: "off", sha } : { set, status: "failed", code: retired.reason, sha };
    return { knowledgeSync: retired.status, reason: retired.reason, pack };
  }
  let result: SyncResult;
  if (budgetMs < FIRE_MIN_STEP_MS) {
    result = { status: "skipped", reason: "wake-budget", files: 0, bytes: 0, sha256: null, fetched_at: "" };
  } else {
    try {
      result = await (deps.packSync ?? runKnowledgeSync)({ home, set, pin: { url: parsed.url, manifestSha256: parsed.sha }, runBudgetMs: budgetMs });
    } catch {
      result = { status: "failed", reason: "error", files: 0, bytes: 0, sha256: null, fetched_at: "" };
    }
  }
  const sha = heldPackSha(home, set);
  const current = (result.status === "ok" || result.status === "unchanged") && sha === parsed.sha;
  const pack = current ? { set, status: "current", sha } : { set, status: "failed", code: result.reason, sha };
  return { knowledgeSync: result.status, reason: result.reason, pack };
}

/**
 * At a wake, within WAKE_BUDGET_MS: under sleep mode first the pause sweep (pauseRunningJobs, at most
 * WAKE_SWEEP_BUDGET_MS), for every wake, with pack arguments or without. Then the knowledge step, with
 * what is left of the budget (at most the sync's own RUN_BUDGET_MS):
 * - pack arguments (`args`, valid or not, whatever the sleep-mode switch says): the pack's own step
 *   (packWake), never the unpinned sync;
 * - a bare wake under sleep mode: nothing (`no-pack`);
 * - a bare wake with sleep mode off: the knowledge sync once when its last run is over
 *   KNOWLEDGE_STALE_MS old (or never ran, or is over a minute in the future).
 * Except on a bare wake with sleep mode off, the line gains `pack: {set?, status, sha, code?}`:
 * `status` is `current` (the box holds the pinned version), `failed`, `off`, `none` (no pack
 * argument) or `invalid` (the arguments; `code` says how); `sha` is the manifest sha256 the box's
 * copy of the set now holds, or null.
 */
export async function wakeCommand(
  home: string,
  now: Date = new Date(),
  sync: (home: string, budgetMs: number) => Promise<SyncResult> = (h, budgetMs) => runKnowledgeSync({ home: h, runBudgetMs: budgetMs }),
  pauseRunning: (budgetMs: number) => SweepResult | null = (budgetMs) => (sleepModeOn() ? pauseRunningJobs(defaultFireContext(home), budgetMs) : null),
  clock: () => number = Date.now,
  args: string[] = [],
  deps: WakeDeps = {},
): Promise<Result> {
  const deadline = clock() + WAKE_BUDGET_MS;
  // Under sleep mode no fireable job may stay on Hermes's ticker (fireCommand): pause any found running first.
  let swept: Record<string, unknown> = {};
  try {
    const result = pauseRunning(WAKE_SWEEP_BUDGET_MS);
    if (result === "busy" || result === "store-unreadable") swept = { pauseRunning: result };
    else if (result && (result.repaused || result.leftRunning || result.unconfirmed || result.notReached)) swept = { ...result };
  } catch {
    swept = { pauseRunning: "fault" };
  }
  const done = (out: Record<string, unknown>): Result => ok({ ...out, ...swept });
  // A wake that names a pack, valid or not, never runs the unpinned sync, whatever AV_SLEEP_MODE says
  // (the switch can come from the agent-writable .env): the caller, the control plane, named the pack.
  if (args.length > 0) return done(await packWake(home, parsePackArgs(args), Math.min(SYNC_RUN_BUDGET_MS, deadline - clock()), deps));
  // A bare wake under sleep mode: nothing is synced (no fallback to .env or the Edge City India default).
  if (deps.sleep ?? sleepModeOn()) return done({ knowledgeSync: "no-pack", pack: { status: "none", sha: null } });
  const last = knowledgeLastSync(home);
  const age = last === null ? null : now.getTime() - last;
  // A file time a hair ahead of Date.now() (sub-millisecond mtimes) is fresh; an hour ahead (a clock set back) is not.
  if (age !== null && age > -60_000 && age < KNOWLEDGE_STALE_MS) return done({ knowledgeSync: "fresh", ageS: Math.floor(age / 1000) });
  const left = Math.min(SYNC_RUN_BUDGET_MS, deadline - clock());
  if (left < FIRE_MIN_STEP_MS) return done({ knowledgeSync: "skipped", reason: "wake-budget" });
  try {
    const result = await sync(home, left);
    return done({ knowledgeSync: result.status, reason: result.reason });
  } catch {
    return done({ knowledgeSync: "failed", reason: "error" });
  }
}

// ── quiesce ─────────────────────────────────────────────────────────────────

/** quiesce's budget: the Python step's own (`--budget`), and this process kills it QUIESCE_KILL_GRACE_MS later. */
export const QUIESCE_BUDGET_S = 20;
export const QUIESCE_KILL_GRACE_MS = 5_000;
/** Under sleep mode, what the pause sweep before the flush may take of QUIESCE_BUDGET_S; the flush gets the rest. */
export const QUIESCE_SWEEP_BUDGET_MS = 10_000;

const QUIESCE_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "plugins", "av-events", "quiesce.py");

/** A turn count older than this is stale (the control plane's box sleeper, jobMaxMs). */
export const QUIESCE_TURN_FRESH_MS = 30 * 60_000;

/**
 * Whether one command line (its words) is a Hermes job run: the `hermes` entry (by any path, or Hermes's
 * `hermes_cli/main.py` or `-m hermes_cli.main` under a Python), its global flags, then `cron run` or `chat`.
 * The gateway (`hermes gateway run`) is not.
 */
export function hermesJobCommand(words: string[]): boolean {
  let at = -1;
  for (let i = 0; i < words.length && at < 0; i++) {
    const word = words[i]!;
    const base = word.slice(word.lastIndexOf("/") + 1);
    if (base === "hermes" || word.endsWith("hermes_cli/main.py")) at = i + 1;
    else if (word === "-m" && (words[i + 1] === "hermes_cli.main" || words[i + 1] === "hermes_cli")) at = i + 2;
  }
  if (at < 0) return false;
  while (at < words.length && words[at]!.startsWith("-")) at += ["-p", "--profile", "--hermes-home"].includes(words[at]!) ? 2 : 1;
  return (words[at] === "cron" && words[at + 1] === "run") || words[at] === "chat";
}

/**
 * The command lines of every process now, as words: `/proc/<pid>/cmdline` where there is a /proc (the box), else
 * `ps -ww -e -o args=`; this process is left out. Throws when neither can be read (quiesce then answers busy).
 */
function processCommands(): string[][] {
  if (existsSync("/proc/self/cmdline")) {
    const out: string[][] = [];
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
      try {
        const words = readFileSync(join("/proc", entry, "cmdline"), "utf8").split("\0").filter(Boolean);
        if (words.length) out.push(words);
      } catch {
        // gone meanwhile, or not ours to read
      }
    }
    return out;
  }
  const ps = spawnSync("ps", ["-ww", "-e", "-o", "pid=", "-o", "args="], { encoding: "utf8", timeout: 5_000, env: { ...process.env, LC_ALL: "C" } });
  if (ps.status !== 0 || typeof ps.stdout !== "string") throw new Error("processes-unreadable");
  return ps.stdout.split("\n").map((line) => line.trim().split(/\s+/)).filter((words) => words.length > 1 && Number(words[0]) !== process.pid).map((words) => words.slice(1));
}

/**
 * Hermes's own count of turns in flight (`active_agents` in `$HERMES_HOME/gateway_state.json`, written at every
 * turn's start and end), when it is above zero and the file is fresh (under QUIESCE_TURN_FRESH_MS); else 0. A
 * missing, linked or unreadable file is 0: the gateway writes it, and no gateway is no turn.
 */
function freshTurns(home: string, nowMs: number): number {
  const path = join(home, "gateway_state.json");
  try {
    const meta = lstatSync(path);
    if (!meta.isFile() || meta.size > 1024 * 1024) return 0;
    const age = nowMs - meta.mtimeMs;
    if (age < -60_000 || age >= QUIESCE_TURN_FRESH_MS) return 0;
    const count = (JSON.parse(readFileSync(path, "utf8")) as { active_agents?: unknown }).active_agents;
    return typeof count === "number" && Number.isSafeInteger(count) && count > 0 ? count : 0;
  } catch {
    return 0;
  }
}

/**
 * What keeps the box awake now (spec v8 4.1; the Mox Fly path spec 2.4: never suspend during a job), or null, as
 * `{ reason }`: `store_unreadable` (cron/jobs.json cannot be read, so no run can be ruled out), `scheduler` (a live
 * Hermes claim, `fire_claim` or `pending_slot`, on any job: a ticker run or a `hermes cron run`, ZZZ and other
 * installers' jobs too; `id`), `fire` (a `fire` whose run is still going: sleep-fire-slots.json; `id`),
 * `jobs_lock` (another job command holds the jobs lock: a `fire` before its run, a `wake` sweep, install/jobs.ts),
 * `process` (a `hermes ... cron run` or `hermes ... chat` process exists: a `fire` without `--slot` past Hermes's
 * claim lease too), or `turn` (Hermes's gateway counts a turn in flight, freshly). Reads only; the lock is taken and
 * released at once. Throws when the processes cannot be listed.
 */
export function jobsBusy(home: string, nowMs: number, commands: () => string[][] = processCommands): Record<string, unknown> | null {
  const rows = storeRows(home);
  if (rows === null) return { reason: "store_unreadable" };
  const idOf = (id: unknown) => (typeof id === "string" && HERMES_JOB_ID_RE.test(id) ? { id } : {});
  const claimed = rows.find((row) => claimLive(row.fire_claim, nowMs) || claimLive(row.pending_slot, nowMs));
  if (claimed) return { reason: "scheduler", ...idOf(claimed.id) };
  const fired = Object.entries(readFireSlots(home)).find(([, entry]) => fireLive(entry, nowMs));
  if (fired) return { reason: "fire", ...idOf(fired[0]) };
  const lock = tryAcquireLock(jobsLockPath(home));
  if (!lock) return { reason: "jobs_lock" };
  lock.release();
  if (commands().some(hermesJobCommand)) return { reason: "process" };
  if (freshTurns(home, nowMs) > 0) return { reason: "turn" };
  return null;
}

/** How far past its time a job's next run may be and still count for `next_due`: Hermes runs it at its next tick (cron/jobs.py ONESHOT_GRACE_SECONDS). */
export const NEXT_DUE_PAST_MS = 120_000;

/** A stored instant as Hermes writes one (`datetime.isoformat()`); with no zone it is the box's local time, to Hermes and to Date.parse alike. */
const STORED_INSTANT_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/;

/**
 * Whether the installer made the job: one of its own names (the default jobs, the template jobs, the preview, the two
 * ZZZ jobs), or an id it recorded (av-events/installed_jobs.json), whatever the job is called now. The control plane
 * has its own timetable for the first; an opted-in ZZZ job runs only while the box is awake anyway.
 */
function installerMade(row: Record<string, unknown>, recorded: ReadonlySet<string>): boolean {
  if (typeof row.id === "string" && recorded.has(row.id)) return true;
  const name = row.name;
  if (typeof name !== "string") return false;
  return name.startsWith(TEMPLATE_JOB_PREFIX) || name === PREVIEW_JOB_NAME || zzzJobKey(name) !== null || DIGEST_CRON_SPECS.some((spec) => spec.name === name);
}

/**
 * When the box must be awake again for its member: the earliest next run, in whole unix seconds, among the jobs in
 * `cron/jobs.json` that the installer did not make and that Hermes will still run (switched on, not paused, not
 * finished, a readable next run at most NEXT_DUE_PAST_MS past); null when there is none; undefined when the file
 * cannot be read or judged. Only the time: a job's name, id and text never leave the box. Reads only.
 */
export function nextDue(home: string, nowMs: number): number | null | undefined {
  try {
    const rows = storeRows(home);
    if (rows === null) return undefined;
    let recorded: ReadonlySet<string> = new Set();
    try {
      recorded = new Set(readJobRegistry(home).ids);
    } catch {
      // an unreadable record: the names still tell
    }
    let earliest: number | null = null;
    for (const row of rows) {
      if (!storedJobEnabled(row) || installerMade(row, recorded)) continue;
      // Finished, as Hermes reads it (is_terminal_job, _is_recoverable_error_job): a repeating job in `error` still has runs.
      const kind = (row.schedule as { kind?: unknown } | null | undefined)?.kind;
      if (row.state === "completed" || (row.state === "error" && kind !== "cron" && kind !== "interval")) continue;
      const next = row.next_run_at;
      const at = typeof next === "string" && STORED_INSTANT_RE.test(next) ? Date.parse(next) : Number.NaN;
      if (!Number.isFinite(at) || at < nowMs - NEXT_DUE_PAST_MS) continue;
      if (earliest === null || at < earliest) earliest = at;
    }
    return earliest === null ? null : Math.floor(earliest / 1000);
  } catch {
    return undefined;
  }
}

/** The busy answer: exit 4, `busy: true`, `reason` naming what runs. Nothing was flushed unless `flush` says so. */
const quiesceBusy = (busy: Record<string, unknown>, extra: Record<string, unknown> = {}): Result =>
  ({ code: EXIT.busy, out: { ...extra, ok: false, busy: true, error: "busy", quiesce: "busy", ...busy } });

/**
 * Before a suspend or stop (the Mox Fly path spec 2.4). First, whether anything runs (jobsBusy); under sleep mode
 * the wake's pause sweep runs here too (pauseRunningJobs, at most QUIESCE_SWEEP_BUDGET_MS), so no fireable job is left
 * on Hermes's ticker to fire, or catch up, under a suspend. Busy: nothing is flushed. Otherwise the av-events
 * plugin's last memory backup and its pending events, through `plugins/av-events/quiesce.py` in Hermes's Python,
 * within what is left of QUIESCE_BUDGET_S (a hung Python is killed, SIGKILL, QUIESCE_KILL_GRACE_MS later), and then
 * jobsBusy once more (work that started during the flush). The exits (docs/sleep-mode.md):
 *
 *   0 `{"ok":true,"busy":false}`  nothing running. `flush` is `done` (sent, or nothing to send) or `partial`
 *                                 (the flush ran out of time; what was not sent waits on disk, as before).
 *                                 `next_due` is when the box must be awake again (nextDue): unix seconds, or null for no
 *                                 such job; absent when that cannot be told. Read last, right after the second check, so
 *                                 a reminder made, moved or removed during the flush counts. Only this answer has it.
 *   4 `{"ok":false,"busy":true,"reason":<word>}`  work runs (jobsBusy's words), or under sleep mode a fireable job
 *                                 could not be paused (`left_running`, with the sweep's counts), or a check
 *                                 failed (`check_failed`). Do not suspend.
 *   1 `{"ok":false,"busy":false,"error":"flush-failed","reason":...}`  nothing running, but the flush failed or
 *                                 could not start (no Python, no script, no JSON line, a failed backup or send).
 *
 * The caller suspends only on exit 0 with `busy: false`: any other exit, or no readable line, counts as busy.
 * `quiesce` repeats the outcome as one word (`done`, `partial`, `busy`, `error`) for the sleeper's log line.
 */
export function quiesceCommand(
  home: string,
  python: string | null = process.env.AV_QUIESCE_PYTHON?.trim() || resolveHermesPython() || "python3",
  budgetS: number = QUIESCE_BUDGET_S,
  script: string = QUIESCE_SCRIPT,
  sweep: (budgetMs: number) => SweepResult | null = (budgetMs) => (sleepModeOn() ? pauseRunningJobs(defaultFireContext(home), budgetMs) : null),
  clock: () => number = Date.now,
  commands: () => string[][] = processCommands,
): Result {
  const started = clock();
  let swept: Record<string, unknown> = {};
  try {
    const result = sweep(QUIESCE_SWEEP_BUDGET_MS);
    if (result === "busy") return quiesceBusy({ reason: "jobs_lock" });
    if (result === "store-unreadable") return quiesceBusy({ reason: "store_unreadable" });
    if (result && (result.leftRunning || result.unconfirmed || result.notReached)) return quiesceBusy({ reason: "left_running", ...result });
    if (result?.repaused) swept = { repaused: result.repaused };
    const busy = jobsBusy(home, clock(), commands);
    if (busy) return quiesceBusy(busy, swept);
  } catch {
    return quiesceBusy({ reason: "check_failed" });
  }
  const flushed = { ...flushStep(home, python, Math.max(1, Math.ceil(budgetS - (clock() - started) / 1000)), script), ...swept };
  let after: Record<string, unknown> | null;
  try {
    after = jobsBusy(home, clock(), commands);
  } catch {
    after = { reason: "check_failed" };
  }
  const word = flushed.quiesce as string;
  const flush = word === "done" ? "done" : word === "timeout" ? "partial" : "failed";
  if (after) return quiesceBusy(after, { ...flushed, flush });
  if (flush === "failed") return { code: EXIT.failed, out: { ...flushed, ok: false, busy: false, error: "flush-failed", flush, quiesce: "error" } };
  const due = nextDue(home, clock());
  return ok({ ...flushed, busy: false, flush, quiesce: flush === "done" ? "done" : "partial", ...(due === undefined ? {} : { next_due: due }) });
}

/**
 * The Python step, as `quiesce` and its fields: `done` (exit 0 with its JSON line), `timeout` (killed at
 * the budget plus grace, or exit 3: its own budget ran out with work left), or `error` with `reason`
 * (`no-python`, `no-script`, `step-failed`: exit 1 or another code, `unreadable`: no JSON line).
 */
function flushStep(home: string, python: string | null, budgetS: number, script: string): Record<string, unknown> {
  if (!python) return { quiesce: "error", reason: "no-python" };
  if (!existsSync(script)) return { quiesce: "error", reason: "no-script" };
  const child = spawnSync(python, [script, "--budget", String(budgetS)], {
    env: { ...process.env, HERMES_HOME: home },
    stdio: ["ignore", "pipe", "inherit"],
    encoding: "utf8",
    timeout: budgetS * 1000 + QUIESCE_KILL_GRACE_MS,
    killSignal: "SIGKILL",
    maxBuffer: 64 * 1024,
  });
  if (child.error && (child.error as NodeJS.ErrnoException).code === "ETIMEDOUT") return { quiesce: "timeout" };
  if (child.error) return { quiesce: "error", reason: "no-python" };
  let fields: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse((child.stdout ?? "").trim().split("\n").at(-1) ?? "") as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) fields = parsed as Record<string, unknown>;
  } catch {
    // no JSON line
  }
  if (!fields) return { quiesce: "error", reason: "unreadable", exit: child.status };
  if (child.status === 0) return { ...fields, quiesce: "done" };
  if (child.status === QUIESCE_STEP_TIMEOUT_EXIT) return { ...fields, quiesce: "timeout" };
  return { ...fields, quiesce: "error", reason: "step-failed", exit: child.status };
}

/** quiesce.py's exit when its own budget ran out with work left (EXIT_TIMEOUT there); 1 is its error. */
export const QUIESCE_STEP_TIMEOUT_EXIT = 3;

// ── main ────────────────────────────────────────────────────────────────────

/**
 * Discord spec slice 7 (7.5, 7.6): with the archive pusher's switch on (install/archive_option.ts: AV_ARCHIVE_PUSH in
 * the process environment, on a relay-only box), a wake also starts the pusher's `start` trigger, detached, and the
 * line gains `archive: "spawned"` (or `spawn-failed`, `as-root`). With the switch off nothing is imported, spawned or
 * added: the wake is exactly what it was. Never fails the wake.
 */
export async function withArchivePush(result: Result, env: NodeJS.ProcessEnv = process.env,
  spawnStart?: (env: NodeJS.ProcessEnv) => string, home: string = hermesHome()): Promise<Result> {
  if (!archivePushOn(env, home)) {
    // the switch word on but the box not relay-only: the wake is the only automatic entry, so the refusal is noted
    // here, by reason, and the wake line says so (review-b VERDICT L74581); the switch word off: exactly as before
    if (!archiveSwitchWordOn(env)) return result;
    let archive = "relay-refused";
    // never as root (review-b VERDICT L74588 S1): the status file is the hermes user's; as root, answer without writing
    if (typeof process.geteuid === "function" && process.geteuid() === 0) return { ...result, out: { ...result.out, archive: "as-root" } };
    try {
      const reason = (await import("./archive_push")).noteRelayRefusal(home, env);
      if (reason) archive = `relay-refused:${reason}`;
    } catch {
      archive = "relay-refused";
    }
    return { ...result, out: { ...result.out, archive } };
  }
  let archive: string;
  try {
    archive = (spawnStart ?? (await import("./archive_push")).spawnStart)(env);
  } catch {
    archive = "spawn-failed";
  }
  return { ...result, out: { ...result.out, archive } };
}

/** Commands that always exit 0: a fault is reported as `{"<command>": "fault"}`. quiesce answers its own faults (quiesceCommand). */
const NEVER_FAIL = new Set(["wake"]);

export async function runSleepCommand(argv: string[], home: string = hermesHome()): Promise<Result> {
  const [command, ...rest] = argv;
  try {
    if (command === "jobs" && rest.length === 0) return ok(sleepJobs(home));
    if (command === "wake") return await withArchivePush(await wakeCommand(home, undefined, undefined, undefined, undefined, rest)); // awaited inside the try (review-b N4)
    if (command === "quiesce" && rest.length === 0) return quiesceCommand(home);
    if (command === "hold") {
      // Exactly `--for <seconds>`, 1 to HOLD_MAX_S, digits only; then sleep mode, read as `fire` reads it.
      if (rest.length !== 2 || rest[0] !== "--for" || !/^[1-9][0-9]{0,3}$/.test(rest[1]!) || Number(rest[1]) > HOLD_MAX_S) return refused("usage");
      if (!sleepModeOn()) return refused("sleep-mode-off");
      return holdCommand(home, Number(rest[1]));
    }
    if (command === "fire") {
      // `--job <name>` and an optional `--slot <ISO>`, in either order, each once.
      const flags = new Map<string, string>();
      for (let i = 0; i < rest.length; i += 2) {
        const [flag, value] = [rest[i]!, rest[i + 1]];
        if ((flag !== "--job" && flag !== "--slot") || flags.has(flag) || !value || value.length > 64) return refused("usage");
        flags.set(flag, value);
      }
      if (!flags.has("--job")) return refused("usage");
      return fireCommand(defaultFireContext(home), flags.get("--job")!, flags.get("--slot"));
    }
    return refused("unknown-command");
  } catch {
    if (command === "quiesce") return quiesceBusy({ reason: "check_failed" });
    return NEVER_FAIL.has(command ?? "") ? ok({ [command!]: "fault" }) : failed("fault");
  }
}

if (import.meta.main) {
  // stdout carries only the one result line.
  console.log = console.error;
  const result = await runSleepCommand(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify(result.out)}\n`, () => process.exit(result.code));
}
