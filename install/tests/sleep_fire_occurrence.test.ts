/**
 * Codex integ-overlay review S5-S9 on `fire` and `wake` (install/sleep.ts). Hermes is a stand-in
 * that applies resume, edit and pause to a synthetic `cron/jobs.json`, and the clock is a fake one
 * that each step advances, so the time bounds are checked on the calls actually made, not on
 * constants. One test drives Hermes's own claim functions when HERMES_AGENT_REF names a Hermes
 * checkout (skipped otherwise).
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

import {
  EXIT, FIRE_CLEANUP_RESERVE_MS, FIRE_RUN_TIMEOUT_MS, FIRE_SLOT_GUARD_MS, FIRE_WORST_CASE_MS, type FireContext,
  WAKE_BUDGET_MS, WAKE_SWEEP_BUDGET_MS, claimLive, fireCommand, pauseRunningJobs, sleepJobKey, wakeCommand,
} from "../sleep";
import { DIGEST_CRON_SPECS, TEMPLATE_JOB_PREFIX } from "../install_index";
import { TEMPLATE_NAMES } from "../../skills/index-network/scripts/job-settings";
import { HERMES_TIMEOUT_MS, HermesTimeout } from "../../skills/index-network/scripts/hermes-cli";
import { LOCK_STALE_MS } from "../../skills/index-network/scripts/state-lock";

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "av-test-sleep-fire-")); mkdirSync(join(home, "cron")); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

const ID = "abc123456789";
type Job = Record<string, unknown>;
const store = (): Job[] => JSON.parse(readFileSync(join(home, "cron/jobs.json"), "utf8")).jobs;
const save = (jobs: Job[]) => writeFileSync(join(home, "cron/jobs.json"), JSON.stringify({ jobs }));
const update = (id: string, patch: Job) => save(store().map((job) => (job.id === id ? { ...job, ...patch } : job)));
const job = () => store().find((entry) => entry.id === ID)!;
const iso = (ms: number) => new Date(ms).toISOString();

/** The evening job, paused, with a slot that passed while it was paused. */
function pausedEvening(patch: Job = {}): void {
  save([{ id: ID, name: "Edge — evening questions", enabled: false, state: "paused", paused_at: "2026-12-01T00:00:00Z", schedule: { kind: "cron", expr: "0 19 * * *" }, next_run_at: iso(Date.now() - 3_600_000), last_run_at: null, ...patch }]);
}

interface Stand { ctx: FireContext; calls: string[]; runs: number; now: () => number }
/**
 * A stand-in Hermes. `on[step]` runs after the step is applied (throw from it to fail the step).
 * `slow` steps advance the fake clock by the timeout they were given (a step killed at its timeout).
 */
function stand(on: Partial<Record<"resume" | "edit" | "pause" | "run", (n: number, timeoutMs: number) => void>> = {}, slow: string[] = [], runOut = "  Ran now: succeeded.\n"): Stand {
  let clock = Date.now();
  const calls: string[] = [];
  const counts: Record<string, number> = {};
  const s: Stand = {
    calls,
    runs: 0,
    now: () => clock,
    ctx: {
      home,
      env: { AV_SLEEP_MODE: "1" },
      clock: () => clock,
      hermes: (args, timeoutMs = HERMES_TIMEOUT_MS) => {
        const step = args[1] as "resume" | "edit" | "pause";
        const id = args[2]!;
        calls.push(`${step}:${timeoutMs}`);
        counts[step] = (counts[step] ?? 0) + 1;
        if (slow.includes(step)) clock += timeoutMs;
        if (step === "resume") {
          const due = Date.parse(String(store().find((j) => j.id === id)?.next_run_at)) <= clock;
          update(id, { enabled: true, state: "scheduled", paused_at: null, ...(due ? {} : { next_run_at: iso(clock + 86_400_000) }) });
        }
        if (step === "pause") update(id, { enabled: false, state: "paused", paused_at: iso(clock) });
        if (step === "edit") update(id, { next_run_at: iso(clock + 86_400_000) });
        on[step]?.(counts[step]!, timeoutMs);
      },
      run: (id, timeoutMs = FIRE_RUN_TIMEOUT_MS) => {
        calls.push(`run:${timeoutMs}`);
        s.runs++;
        if (slow.includes("run")) clock += timeoutMs;
        on.run?.(s.runs, timeoutMs);
        if (runOut.includes("Ran now: succeeded.")) update(id, { last_run_at: iso(clock), last_status: "ok" });
        return runOut;
      },
    },
  };
  return s;
}

// ── S5: one run per occurrence, also when the ticker holds the occurrence ──

test("S5: a ticker that claims the passed slot in the resume gap owns it: no run, `in-progress`, the job paused", () => {
  pausedEvening();
  const s = stand({ resume: () => update(ID, { fire_claim: { at: iso(Date.now() - 1000), by: "another-host:4242" }, next_run_at: iso(Date.now() + 86_400_000) }) });
  const result = fireCommand(s.ctx, "evening");
  expect(result).toEqual({ code: EXIT.done, out: { ok: true, job: "evening", id: ID, outcome: "in-progress", ranBy: "scheduler", paused: true } });
  expect(s.runs).toBe(0);
  expect(job().enabled).toBe(false);
});

test("S5: a slot the ticker dispatched and has not yet claimed (pending_slot) is the ticker's too", () => {
  pausedEvening();
  const s = stand({ resume: () => update(ID, { pending_slot: { scheduled_at: iso(Date.now() - 2000), at: iso(Date.now() - 1000), by: "another-host:4242" }, next_run_at: iso(Date.now() + 86_400_000) }) });
  expect(fireCommand(s.ctx, "evening").out).toMatchObject({ ok: true, outcome: "in-progress" });
  expect(s.runs).toBe(0);
});

test("S5: a re-anchor that fails leaves the slot due: nothing runs (`slot-due`), since a tick could take it before the run's claim", () => {
  pausedEvening();
  const s = stand({ edit: () => { update(ID, { next_run_at: iso(Date.now() - 3_600_000) }); throw new HermesTimeout(); } });
  expect(fireCommand(s.ctx, "evening")).toMatchObject({ code: EXIT.failed, out: { ok: false, error: "slot-due", outcome: "slot-due", paused: true } });
  expect(s.runs).toBe(0);
  expect(job().enabled).toBe(false);
});

test("S5: a fire just before the job's next slot (within the guard) runs nothing: `slot-due`", () => {
  pausedEvening({ next_run_at: iso(Date.now() + FIRE_SLOT_GUARD_MS / 2) });
  const s = stand({ resume: () => update(ID, { next_run_at: iso(Date.now() + FIRE_SLOT_GUARD_MS / 2) }) });
  expect(fireCommand(s.ctx, "evening").out).toMatchObject({ error: "slot-due" });
  expect(s.runs).toBe(0);
  expect(s.calls.filter((c) => c.startsWith("edit"))).toEqual([]);
});

test("S5: an ordinary fire runs once: resume, re-anchor, run, pause", () => {
  pausedEvening();
  const s = stand();
  expect(fireCommand(s.ctx, "evening")).toMatchObject({ code: EXIT.done, out: { ok: true, outcome: "succeeded", paused: true } });
  expect(s.calls.map((c) => c.split(":")[0])).toEqual(["resume", "edit", "run", "pause"]);
});

test("claimLive reads a claim as Hermes does: within the 300 s lease, not future-dated, owner not a dead pid on this host", () => {
  const now = Date.now();
  expect(claimLive(null, now)).toBe(false);
  expect(claimLive({ at: iso(now - 1000), by: "elsewhere:1" }, now)).toBe(true);
  expect(claimLive({ at: iso(now - 300_000), by: "elsewhere:1" }, now)).toBe(false);
  expect(claimLive({ at: iso(now + 5000), by: "elsewhere:1" }, now)).toBe(false);
  expect(claimLive({ at: "soon", by: "elsewhere:1" }, now)).toBe(false);
  expect(claimLive({ at: iso(now - 1000), by: `${hostname()}:${process.pid}` }, now)).toBe(true);
  const dead = Bun.spawnSync(["true"]).pid;
  expect(claimLive({ at: iso(now - 1000), by: `${hostname()}:${dead}` }, now)).toBe(false);
  expect(claimLive({ at: iso(now - 1000), by: "an-explicit-machine-id" }, now)).toBe(true);
});

// ── S6: the scheduler's run of this occurrence is reported as it ended ──

for (const [status, code, outcome] of [["ok", EXIT.done, "skipped"], ["error", EXIT.failed, "failed"], ["delivery_failed", EXIT.failed, "failed"], [undefined, EXIT.failed, "unknown"]] as const) {
  test(`S6: a tick that finished the occurrence in the resume gap with last_status ${status}: ${outcome}, exit ${code}, no run`, () => {
    pausedEvening();
    const s = stand({ resume: () => update(ID, { last_run_at: iso(Date.now()), last_status: status, next_run_at: iso(Date.now() + 86_400_000) }) });
    const result = fireCommand(s.ctx, "evening");
    expect(result.code).toBe(code);
    expect(result.out).toMatchObject({ outcome, ranBy: "scheduler", lastStatus: status ?? null, paused: true });
    expect(s.runs).toBe(0);
  });
}

test("S6: Hermes answering `skipped` is read back: the other owner's failed run is `failed`, a live one `in-progress`", () => {
  pausedEvening();
  const failedTick = stand({ run: () => update(ID, { last_run_at: iso(Date.now()), last_status: "error" }) }, [], "  Job is already being fired by the scheduler; not run again.\n");
  expect(fireCommand(failedTick.ctx, "evening")).toMatchObject({ code: EXIT.failed, out: { error: "run-failed", outcome: "failed", ranBy: "scheduler", lastStatus: "error", paused: true } });
  pausedEvening();
  const live = stand({ run: () => update(ID, { fire_claim: { at: iso(Date.now() - 1000), by: "another-host:1" } }) }, [], "  Job is already running (a scheduler tick or another manual run is executing it); not started again.\n");
  expect(fireCommand(live.ctx, "evening")).toMatchObject({ code: EXIT.done, out: { outcome: "in-progress", ranBy: "scheduler", paused: true } });
});

// ── S7: an unreadable store never confirms a pause ──

test("S7: the store unreadable at the final pause: `pause-unconfirmed`, paused false, exit 1", () => {
  pausedEvening();
  const s = stand({ pause: () => writeFileSync(join(home, "cron/jobs.json"), "{broken") });
  expect(fireCommand(s.ctx, "evening")).toMatchObject({ code: EXIT.failed, out: { ok: false, error: "pause-unconfirmed", paused: false } });
  expect(s.calls.filter((c) => c.startsWith("pause"))).toHaveLength(2);
});

test("S7: the store unreadable right after the resume: paused back, `pause-unconfirmed` (never read as paused)", () => {
  pausedEvening();
  const s = stand({ resume: () => writeFileSync(join(home, "cron/jobs.json"), "{broken") });
  expect(fireCommand(s.ctx, "evening")).toMatchObject({ code: EXIT.failed, out: { error: "pause-unconfirmed", step: "resume", paused: false } });
  expect(s.runs).toBe(0);
});

test("S7: wake's sweep says an unreadable store, never zero jobs running", async () => {
  writeFileSync(join(home, "cron/jobs.json"), "{broken");
  expect(pauseRunningJobs(stand().ctx)).toBe("store-unreadable");
  const sync = async () => ({ status: "unchanged", reason: "etag", files: 0, bytes: 0, sha256: null, fetched_at: "" }) as const;
  const result = await wakeCommand(home, new Date(), sync, () => pauseRunningJobs(stand().ctx));
  expect(result.out).toMatchObject({ ok: true, pauseRunning: "store-unreadable" });
});

// ── S8: one deadline for the whole fire, the final pause's time kept ──

test("S8: every step at its timeout (slow resume and re-anchor, a run killed, a pause killed): the fire still ends paused within FIRE_WORST_CASE_MS", () => {
  pausedEvening();
  const start = Date.now();
  // Each Hermes step saves and is then killed at its timeout; the run is killed; the first pause does not take.
  const s = stand({
    edit: () => { throw new HermesTimeout(); },
    run: () => { throw new HermesTimeout(); },
    pause: (n) => { if (n === 1) { update(ID, { enabled: true, state: "scheduled", paused_at: null }); throw new HermesTimeout(); } },
  }, ["resume", "edit", "run", "pause"]);
  const result = fireCommand(s.ctx, "evening");
  const elapsed = s.now() - start;
  expect(result).toMatchObject({ code: EXIT.failed, out: { error: "hermes-timeout", step: "run", paused: true } });
  expect(elapsed).toBeLessThanOrEqual(FIRE_WORST_CASE_MS + 1000);
  // The run got only what the resume and re-anchor left above the cleanup reserve; both pauses got time.
  const budget = (step: string) => s.calls.filter((c) => c.startsWith(step)).map((c) => Number(c.split(":")[1]));
  expect(budget("resume")).toEqual([HERMES_TIMEOUT_MS]);
  expect(budget("edit")).toEqual([HERMES_TIMEOUT_MS]);
  expect(budget("run")).toEqual([FIRE_WORST_CASE_MS - FIRE_CLEANUP_RESERVE_MS - 2 * HERMES_TIMEOUT_MS]);
  expect(budget("pause")).toEqual([HERMES_TIMEOUT_MS, HERMES_TIMEOUT_MS]);
});

test("S8: a resume killed at its timeout still leaves the pause back its two attempts", () => {
  pausedEvening();
  const s = stand({ resume: () => { throw new HermesTimeout(); }, pause: (n) => { if (n === 1) { update(ID, { enabled: true, state: "scheduled", paused_at: null }); throw new HermesTimeout(); } } }, ["resume", "pause"]);
  const start = Date.now();
  expect(fireCommand(s.ctx, "evening")).toMatchObject({ code: EXIT.failed, out: { error: "hermes-timeout", step: "resume" } });
  expect(job().enabled).toBe(false);
  expect(s.now() - start).toBeLessThanOrEqual(FIRE_WORST_CASE_MS + 1000);
});

// ── S9: wake's sweep within its budget, under the lock ──

/** Every job `fire` can run, each found running on the ticker. */
function running(): string[] {
  const names = [...DIGEST_CRON_SPECS.map((spec) => spec.name), ...TEMPLATE_NAMES.map((name) => `${TEMPLATE_JOB_PREFIX}${name}`)].filter((name) => sleepJobKey(name) !== null);
  save(names.map((name, i) => ({ id: (0xa00000000000 + i).toString(16), name, enabled: true, state: "scheduled" })));
  return names;
}

test("S9: every pause hanging to its timeout: the sweep ends within its budget and counts the jobs it did not reach", () => {
  const names = running();
  expect(names).toHaveLength(12);
  let clock = Date.now();
  const start = clock;
  let calls = 0;
  const ctx: FireContext = { home, env: { AV_SLEEP_MODE: "1" }, clock: () => clock, run: () => "", hermes: (_args, timeoutMs = HERMES_TIMEOUT_MS) => { calls++; clock += timeoutMs; throw new HermesTimeout(); } };
  const result = pauseRunningJobs(ctx);
  if (typeof result !== "object") throw new Error(String(result));
  expect(clock - start).toBeLessThanOrEqual(WAKE_SWEEP_BUDGET_MS);
  expect(result.repaused + result.leftRunning + result.unconfirmed + result.notReached).toBe(names.length);
  expect(result.notReached).toBeGreaterThan(0);
  expect(calls).toBeLessThan(names.length);
  expect(WAKE_SWEEP_BUDGET_MS).toBeLessThan(LOCK_STALE_MS);
});

test("S9: the sweep stops changing jobs once the jobs lock is no longer its own", () => {
  running();
  const s = stand({ pause: (n) => { if (n === 1) writeFileSync(join(home, "av-events", "jobs.lock"), JSON.stringify({ token: "someone-else", pid: 1, at: new Date().toISOString() })); } });
  const result = pauseRunningJobs(s.ctx);
  expect(s.calls.filter((c) => c.startsWith("pause"))).toHaveLength(1);
  expect(result).toMatchObject({ repaused: 1, notReached: 11 });
});

test("S9: wake gives the knowledge sync what the sweep left of WAKE_BUDGET_MS (at most the sync's own 90 s)", async () => {
  let clock = Date.now();
  const budgets: number[] = [];
  const sync = async (_home: string, budgetMs: number) => { budgets.push(budgetMs); return { status: "unchanged", reason: "etag", files: 0, bytes: 0, sha256: null, fetched_at: "" } as const; };
  await wakeCommand(home, new Date(), sync, (budgetMs) => { clock += budgetMs; return { repaused: 0, leftRunning: 1, unconfirmed: 0, notReached: 0 }; }, () => clock);
  await wakeCommand(home, new Date(), sync, () => null, () => clock);
  expect(budgets).toEqual([WAKE_BUDGET_MS - WAKE_SWEEP_BUDGET_MS, 90_000]);
});

// ── Hermes's own claim functions (HERMES_AGENT_REF) ──

const REF = process.env.HERMES_AGENT_REF?.trim();
const PYTHON = process.env.HERMES_AGENT_PYTHON?.trim() || "python3";
test.skipIf(!REF)("S5 with Hermes's claim functions: a live ticker claim taken in the resume gap keeps `fire` from running; the ticker's own completion is the one run", () => {
  const bridge = join(import.meta.dir, "hermes_claim_bridge.py");
  const py = (...args: string[]) => execFileSync(PYTHON, [bridge, REF!, ...args], { env: { ...process.env, HERMES_HOME: home, PYTHONDONTWRITEBYTECODE: "1" }, encoding: "utf8", timeout: 30_000 }).trim();
  rmSync(join(home, "cron"), { recursive: true, force: true });
  const id = JSON.parse(py("init")).id as string;
  let ticker = "";
  const ctx: FireContext = {
    home,
    env: { AV_SLEEP_MODE: "1" },
    hermes: (args) => {
      py(args[1]!, args[2]!);
      // The ticker is a live gateway: an explicit machine id, so neither Hermes nor fire reads its claim as a dead pid's.
      if (args[1] === "resume") ticker = execFileSync(PYTHON, [bridge, REF!, "tick_claim", args[2]!], { env: { ...process.env, HERMES_HOME: home, PYTHONDONTWRITEBYTECODE: "1", HERMES_MACHINE_ID: "test-ticker" }, encoding: "utf8", timeout: 30_000 }).trim();
    },
    run: () => { throw new Error("fire must not run an occurrence the ticker holds"); },
  };
  const result = fireCommand(ctx, "evening");
  expect(result.out).toMatchObject({ ok: true, outcome: "in-progress", ranBy: "scheduler", paused: true });
  expect(JSON.parse(ticker).fire_claim).toBeTruthy();
  // The ticker finishes its run; Hermes refuses a second manual claim of nothing (the job is paused again).
  py("tick_finish", id, "true");
  expect(JSON.parse(py("manual_claim", id))).toBe(false);
  expect(existsSync(join(home, "cron/jobs.json"))).toBe(true);
}, 60_000);

// ── review S1 (#645): one run per slot, also across fires (`--slot`) ──
// `fire` had no occurrence key: the control plane retrying a slot whose reply it lost (the run done
// on the box) ran the job again, and a run past Hermes's 300 s claim lease was not seen as in
// progress by a second fire. With the slot's instant, a fire of a slot already run (last_run_at at
// or after it, last_status ok) or still being run by a live fire runs nothing.

const SLOT = () => iso(Date.now() - 60_000);

test("review S1: a fire repeated for the same slot after the first ran runs nothing: `skipped`, exit 0, no Hermes call", () => {
  pausedEvening();
  const slot = SLOT();
  const s = stand();
  expect(fireCommand(s.ctx, "evening", slot)).toMatchObject({ code: EXIT.done, out: { ok: true, outcome: "succeeded", paused: true } });
  const n = s.calls.length;
  const again = fireCommand(s.ctx, "evening", slot);
  expect(again).toEqual({ code: EXIT.done, out: { ok: true, job: "evening", id: ID, outcome: "skipped", ranBy: "earlier-run", lastRunAt: job().last_run_at, lastStatus: "ok", paused: true } });
  expect(s.runs).toBe(1);
  expect(s.calls.slice(n)).toEqual([]);
  // An older slot after a later run: not caught up either.
  expect(fireCommand(s.ctx, "evening", iso(Date.parse(slot) - 86_400_000)).out).toMatchObject({ outcome: "skipped" });
  expect(s.runs).toBe(1);
});

test("review S1: a second fire of the slot while the first's run is still under way (past Hermes's claim lease) runs nothing: `in-progress`", () => {
  pausedEvening();
  const slot = SLOT();
  let inner: ReturnType<typeof fireCommand> | undefined;
  const s = stand({
    run: (n) => {
      // The first fire's run, 330 s in: Hermes's claim (300 s) no longer counts, last_run_at not yet written.
      if (n === 1) inner = fireCommand(s.ctx, "evening", slot);
    },
  });
  expect(fireCommand(s.ctx, "evening", slot)).toMatchObject({ code: EXIT.done, out: { outcome: "succeeded", paused: true } });
  expect(inner).toMatchObject({ code: EXIT.done, out: { ok: true, job: "evening", id: ID, outcome: "in-progress", ranBy: "fire" } });
  expect(s.runs).toBe(1);
});

test("review S1: a slot whose run failed (last_status error) is fired again: a retry, one more run", () => {
  pausedEvening({ last_run_at: iso(Date.now() - 1000), last_status: "error" });
  const s = stand();
  expect(fireCommand(s.ctx, "evening", SLOT())).toMatchObject({ code: EXIT.done, out: { outcome: "succeeded" } });
  expect(s.runs).toBe(1);
});

test("review S1: a fire of the next slot after the last one ran runs, as before", () => {
  pausedEvening({ last_run_at: iso(Date.now() - 86_400_000), last_status: "ok" });
  const s = stand();
  expect(fireCommand(s.ctx, "evening", SLOT())).toMatchObject({ code: EXIT.done, out: { outcome: "succeeded" } });
  expect(s.runs).toBe(1);
});

test("review S1: a slot that is not an ISO instant with its zone is refused before anything changes", () => {
  for (const bad of ["", "yesterday", "2026-12-03", "2026-12-03T19:00:00", "2026-13-03T19:00:00Z", "1764788400000", `${SLOT()} `]) {
    pausedEvening();
    const s = stand();
    expect(fireCommand(s.ctx, "evening", bad)).toEqual({ code: EXIT.refused, out: { ok: false, error: "invalid-slot" } });
    expect(s.calls).toEqual([]);
  }
  for (const good of ["2026-12-03T19:00:00Z", "2026-12-03T19:00:00.123+05:30", "2026-12-03T19:00-08:00"]) {
    pausedEvening();
    expect(fireCommand(stand().ctx, "evening", good).out.error).not.toBe("invalid-slot");
  }
});
