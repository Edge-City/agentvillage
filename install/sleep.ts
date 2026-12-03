#!/usr/bin/env bun
/**
 * v3 sleep mode commands (docs/sleep-mode.md): what the control plane execs on a
 * box that is stopped or suspended most of the day (`AV_SLEEP_MODE`). Run from
 * the overlay checkout with HERMES_HOME set to the tenant's home, as
 * install/jobs.ts is:
 *
 *   bun install/sleep.ts jobs               the jobs the control plane fires, read now
 *   bun install/sleep.ts fire --job <name>  run one paused job once, now (`daily-digest`, or its key `brief`)
 *   bun install/sleep.ts wake               at box start or resume: jobs found running paused; the knowledge sync, when stale
 *   bun install/sleep.ts quiesce            before suspend or stop: the last backup and events, bounded
 *
 * Every command prints exactly one line of JSON on stdout; everything else
 * goes to stderr. Exit codes: 0 done; 1 a step failed; 2 refused before
 * anything changed (for `fire`, also `run-paused`); 4 `busy` (another job
 * command holds the jobs lock). `fire`'s codes per run outcome: RUN_EXIT and
 * docs/sleep-mode.md.
 * `wake` and `quiesce` always exit 0: neither may hold up a wake or a sleep.
 *
 * Under sleep mode the installer leaves every Edge job paused (install_index.ts)
 * and Hermes refuses `cron run` on a paused job ("Job is paused/disabled; resume
 * it before running.", tools/cronjob_tools.py:196 at v2026.9.24). So `fire` is
 * resume, run, pause, and it applies the gates a resume must: the post-village
 * policy, a resident's or an admin's hold, and the pending alert's switch.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { spawnSync, execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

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
import { hermesZone } from "./jobs";
import { postVillageRunnableGatesVerified } from "./post_village_audit";
import { CRON_NAME_PREFIX, hermesHome } from "./paths";
import { HERMES_TIMEOUT_MS, HermesTimeout, hermesRunner } from "../skills/index-network/scripts/hermes-cli";
import { communityTimeZone } from "../skills/index-network/scripts/community";
import { readHolds } from "../skills/index-network/scripts/job-holds";
import { TEMPLATE_NAMES, isTemplateName, parseStoredCron } from "../skills/index-network/scripts/job-settings";
import { HERMES_JOB_ID_RE, jobsLockPath, missedSlot, rawSchedule, readJobsStore } from "../skills/index-network/scripts/message-labels";
import { postVillageKeyForAction, postVillageRuntimeAllowed } from "../skills/index-network/scripts/post-village-policy";
import { tryAcquireLock } from "../skills/index-network/scripts/state-lock";
import { type SyncResult, runKnowledgeSync } from "../skills/edge-india/scripts/knowledge-sync";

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

type StoredJob = { id: string; name: string; enabled?: unknown; state?: unknown; paused_at?: unknown; no_agent?: unknown; schedule?: unknown; last_run_at?: unknown };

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
 * The run is killed after this. With the resume and two pauses (HERMES_TIMEOUT_MS each) a fire ends
 * within FIRE_WORST_CASE_MS, under the control plane's 600 s exec limit (wake-slots
 * WAKE_SLOTS_JOB_TIMEOUT_S), so the exec is never cut between the resume and the pause.
 */
export const FIRE_RUN_TIMEOUT_MS = 360_000;
export const FIRE_WORST_CASE_MS = FIRE_RUN_TIMEOUT_MS + 3 * HERMES_TIMEOUT_MS;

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
 * `fire`'s exit code and error word for each run outcome. 0 only for a run that happened: here
 * (`succeeded`, `background`) or under the scheduler's own claim (`skipped`: one run per
 * occurrence). 2 for `paused`: Hermes found the job paused at the run (a hold landed between the
 * resume and the run). 1 for the rest: `failed`; `queued` (the job is paused again, so the queued
 * run never happens); `missing` (removed meanwhile); `unknown` (a line this table does not know).
 */
export const RUN_EXIT: Record<string, { code: number; error?: string }> = {
  succeeded: { code: EXIT.done },
  background: { code: EXIT.done },
  skipped: { code: EXIT.done },
  paused: { code: EXIT.refused, error: "run-paused" },
  failed: { code: EXIT.failed, error: "run-failed" },
  queued: { code: EXIT.failed, error: "run-queued" },
  missing: { code: EXIT.failed, error: "run-missing" },
  unknown: { code: EXIT.failed, error: "run-unknown" },
};

export interface FireContext {
  home: string;
  /** One short Hermes command (resume, pause); throws on a non-zero exit, HermesTimeout at its timeout. */
  hermes: (args: string[]) => void;
  /** `hermes cron run <id>`: its stdout; throws as `hermes` does. */
  run: (id: string) => string;
  env: NodeJS.ProcessEnv;
}

function jobNow(home: string, id: string): StoredJob | undefined {
  return storedJobs(home)?.find((job) => job.id === id);
}

/** Pause a job and read it back, twice at most: true when it reads paused (or is gone). */
function pauseBack(ctx: FireContext, id: string): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      ctx.hermes(["cron", "pause", id]);
    } catch {
      continue;
    }
    const now = jobNow(ctx.home, id);
    if (!now || !storedJobEnabled(now)) return true;
  }
  return false;
}

/**
 * Run one job once. A paused job is resumed (under the jobs lock, after the
 * gates, read back), run, and paused again (read back; once more if not).
 * Under sleep mode a job found running (a resident's resume, a fire killed
 * mid-run) is run and paused too: the job always ends paused, also when the
 * run throws. A fire killed outright (SIGKILL) is caught up by `wake`, which
 * pauses every fireable job it finds running. The run itself holds no lock
 * (it can outlast the lock's 150 s stale time), and Hermes's own fire claim
 * keeps one run per occurrence: a tick that fires the resumed job first
 * makes this run `skipped`, never a second run.
 */
export function fireCommand(ctx: FireContext, job: string): Result {
  const name = sleepJobName(job);
  if (!name) return refused("invalid-job");
  const key = sleepJobKey(name)!;
  const lock = tryAcquireLock(jobsLockPath(ctx.home));
  if (!lock) return { code: EXIT.busy, out: { ok: false, error: "busy" } };
  let endPaused: boolean;
  let id: string;
  let lastRunBefore: unknown;
  try {
    const all = storedJobs(ctx.home);
    if (all === null) return failed("jobs-store-unreadable");
    const named = all.filter((job) => job.name === name);
    if (named.length === 0) return refused("job-not-installed", { job: key });
    if (named.length > 1) return refused("job-ambiguous", { job: key });
    if (!HERMES_JOB_ID_RE.test(named[0]!.id)) return refused("job-unreadable", { job: key });
    id = named[0]!.id;
    const why = fireRefusal(ctx.home, key, named[0]! as Record<string, unknown>, ctx.env);
    if (why) return refused(why, { job: key });
    const wasPaused = !storedJobEnabled(named[0]!);
    lastRunBefore = named[0]!.last_run_at;
    // A job left running fires on the ticker and catches up at each wake: under sleep mode it always ends paused.
    endPaused = wasPaused || sleepModeOn(ctx.env);
    if (wasPaused) {
      try {
        ctx.hermes(["cron", "resume", id]);
      } catch (err) {
        // A Hermes that saved the resume and then failed: back to paused.
        if (!pauseBack(ctx, id)) return failed("left-running", { job: key, id, step: "resume" });
        return failed(err instanceof HermesTimeout ? "hermes-timeout" : "hermes-failed", { job: key, step: "resume" });
      }
      const now = jobNow(ctx.home, id);
      if (!now || !storedJobEnabled(now)) {
        if (!pauseBack(ctx, id)) return failed("left-running", { job: key, id, step: "resume" });
        return failed("resume-readback", { job: key });
      }
      // Hermes keeps a slot that passed while the job was paused as due (cron/jobs.py:2080-2105), and
      // the next tick would fire it besides this run. Re-applying the schedule re-anchors it from now
      // (an edit of a paused job does not, :1994-2004), as install/jobs.ts set does after a resume.
      const cron = missedSlot(now, new Date()) ? parseStoredCron(rawSchedule(now)) : null;
      if (cron) {
        try {
          ctx.hermes(cronEditArgs(id, { schedule: cron.expr }));
        } catch {
          // the last_run_at check below still catches a tick that ran it
        }
      }
    }
  } finally {
    lock.release();
  }
  let outcome = "error";
  let runError: string | undefined;
  let paused = false;
  try {
    // A tick that claimed and finished this occurrence between the resume and the re-anchor ran it:
    // a manual claim now would run it a second time (Hermes's claim guards only while it is live).
    const latest = jobNow(ctx.home, id);
    if (latest && latest.last_run_at !== lastRunBefore) outcome = "skipped";
    else outcome = runOutcome(ctx.run(id));
  } catch (err) {
    runError = err instanceof HermesTimeout ? "hermes-timeout" : "hermes-failed";
  } finally {
    paused = endPaused ? pauseBack(ctx, id) : false;
  }
  if (endPaused && !paused) return failed("left-running", { job: key, id, outcome });
  if (runError) return failed(runError, { job: key, id, step: "run", paused });
  const verdict = RUN_EXIT[outcome] ?? RUN_EXIT.unknown!;
  const out = { job: key, id, outcome, paused };
  return verdict.code === EXIT.done ? ok(out) : { code: verdict.code, out: { ok: false, error: verdict.error, ...out } };
}

/**
 * Under sleep mode, at a wake: every job `fire` can run that is found running
 * on Hermes's ticker (a fire killed between its resume and its pause, a
 * resume from outside the overlay) is paused and read back. Takes the jobs
 * lock; skipped when another job command holds it. Returns the counts.
 */
export function pauseRunningJobs(ctx: FireContext): { repaused: number; leftRunning: number } | "busy" {
  const lock = tryAcquireLock(jobsLockPath(ctx.home));
  if (!lock) return "busy";
  try {
    let repaused = 0;
    let leftRunning = 0;
    for (const job of storedJobs(ctx.home) ?? []) {
      if (!sleepJobKey(job.name) || !HERMES_JOB_ID_RE.test(job.id) || !storedJobEnabled(job)) continue;
      if (pauseBack(ctx, job.id)) repaused++;
      else leftRunning++;
    }
    return { repaused, leftRunning };
  } finally {
    lock.release();
  }
}

export function defaultFireContext(home: string): FireContext {
  const bin = hermesBin();
  const env = hermesExecEnv();
  return {
    home,
    hermes: hermesRunner(bin, env, HERMES_TIMEOUT_MS),
    run: (id) => {
      try {
        return execFileSync(bin, ["cron", "run", id], { stdio: ["ignore", "pipe", "inherit"], env, timeout: FIRE_RUN_TIMEOUT_MS, killSignal: "SIGKILL", encoding: "utf8", maxBuffer: 1024 * 1024 });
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

/** At a wake: run the knowledge sync once when its last run is over KNOWLEDGE_STALE_MS old (or never ran, or is over a minute in the future). */
export async function wakeCommand(
  home: string,
  now: Date = new Date(),
  sync: (home: string) => Promise<SyncResult> = (h) => runKnowledgeSync({ home: h }),
  pauseRunning: () => ReturnType<typeof pauseRunningJobs> | null = () => (sleepModeOn() ? pauseRunningJobs(defaultFireContext(home)) : null),
): Promise<Result> {
  // Under sleep mode no fireable job may stay on Hermes's ticker (fireCommand): pause any found running first.
  let swept: Record<string, unknown> = {};
  try {
    const result = pauseRunning();
    if (result === "busy") swept = { pauseRunning: "busy" };
    else if (result && (result.repaused || result.leftRunning)) swept = { ...result };
  } catch {
    swept = { pauseRunning: "fault" };
  }
  const done = (out: Record<string, unknown>): Result => ok({ ...out, ...swept });
  const last = knowledgeLastSync(home);
  const age = last === null ? null : now.getTime() - last;
  // A file time a hair ahead of Date.now() (sub-millisecond mtimes) is fresh; an hour ahead (a clock set back) is not.
  if (age !== null && age > -60_000 && age < KNOWLEDGE_STALE_MS) return done({ knowledgeSync: "fresh", ageS: Math.floor(age / 1000) });
  try {
    const result = await sync(home);
    return done({ knowledgeSync: result.status, reason: result.reason });
  } catch {
    return done({ knowledgeSync: "failed", reason: "error" });
  }
}

// ── quiesce ─────────────────────────────────────────────────────────────────

/** quiesce's budget: the Python step's own (`--budget`), and this process kills it QUIESCE_KILL_GRACE_MS later. */
export const QUIESCE_BUDGET_S = 20;
export const QUIESCE_KILL_GRACE_MS = 5_000;

const QUIESCE_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "plugins", "av-events", "quiesce.py");

/**
 * Before a suspend or stop: the av-events plugin's last memory backup and its
 * pending events, through `plugins/av-events/quiesce.py` in Hermes's Python.
 * Always exit 0 within QUIESCE_BUDGET_S plus QUIESCE_KILL_GRACE_MS: a hung
 * Python is killed (SIGKILL) and reported `timeout`. Whatever is not sent
 * stays on disk for the next process, so a skipped quiesce loses nothing that
 * is not lost today.
 */
export function quiesceCommand(
  home: string,
  python: string | null = process.env.AV_QUIESCE_PYTHON?.trim() || resolveHermesPython() || "python3",
  budgetS: number = QUIESCE_BUDGET_S,
  script: string = QUIESCE_SCRIPT,
): Result {
  if (!python) return ok({ quiesce: "no-python" });
  if (!existsSync(script)) return ok({ quiesce: "no-script" });
  const child = spawnSync(python, [script, "--budget", String(budgetS)], {
    env: { ...process.env, HERMES_HOME: home },
    stdio: ["ignore", "pipe", "inherit"],
    encoding: "utf8",
    timeout: budgetS * 1000 + QUIESCE_KILL_GRACE_MS,
    killSignal: "SIGKILL",
    maxBuffer: 64 * 1024,
  });
  if (child.error && (child.error as NodeJS.ErrnoException).code === "ETIMEDOUT") return ok({ quiesce: "timeout" });
  if (child.error) return ok({ quiesce: "no-python" });
  const last = (child.stdout ?? "").trim().split("\n").at(-1) ?? "";
  try {
    const parsed = JSON.parse(last) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return ok({ quiesce: "done", ...(parsed as Record<string, unknown>), ok: true });
  } catch {
    // fall through
  }
  return ok({ quiesce: "unknown", exit: child.status });
}

// ── main ────────────────────────────────────────────────────────────────────

/** Commands that always exit 0: a fault is reported as `{"<command>": "fault"}`. */
const NEVER_FAIL = new Set(["wake", "quiesce"]);

export async function runSleepCommand(argv: string[], home: string = hermesHome()): Promise<Result> {
  const [command, ...rest] = argv;
  try {
    if (command === "jobs" && rest.length === 0) return ok(sleepJobs(home));
    if (command === "wake" && rest.length === 0) return await wakeCommand(home);
    if (command === "quiesce" && rest.length === 0) return quiesceCommand(home);
    if (command === "fire") {
      if (rest.length !== 2 || rest[0] !== "--job" || !rest[1] || rest[1].length > 64) return refused("usage");
      return fireCommand(defaultFireContext(home), rest[1]);
    }
    return refused("unknown-command");
  } catch {
    return NEVER_FAIL.has(command ?? "") ? ok({ [command!]: "fault" }) : failed("fault");
  }
}

if (import.meta.main) {
  // stdout carries only the one result line.
  console.log = console.error;
  const result = await runSleepCommand(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify(result.out)}\n`, () => process.exit(result.code));
}
