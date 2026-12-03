/**
 * `fire` under sleep mode holds the keep-awake lease (install/sleep_lease.ts; docs/sleep-mode.md, "The keep-awake
 * lease"): it sets the heartbeat to now plus 60 s and reads the gateway's state before the jobs lock and before any
 * Hermes step, answers exit 4 `draining` with nothing run, renews to now plus 60 s while it lives, and on every way out
 * stops renewing and moves nothing back. With sleep mode off it is today's `fire`. Hermes is the fake one (install/tests/fake_hermes.ts) behind the real FireContext, as
 * in sleep_commands.test.ts.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

import { DIGEST_CRON_SPECS, reconcileDigestCronJobs, storedJobEnabled } from "../install_index";
import { EXIT, type FireContext, defaultFireContext, fireCommand, runSleepCommand } from "../sleep";
import {
  FIRE_LEASE_MS,
  GATEWAY_STATE_FILE,
  LEASE_TOUCH_MS,
  type LeaseKeeper,
  heartbeatPath,
  keepLease,
  leaseLockPath,
  pauseMs,
  touchLease,
  useEffectiveUidForTests,
} from "../sleep_lease";
import { jobsLockPath } from "../../skills/index-network/scripts/message-labels";
import { tryAcquireLock } from "../../skills/index-network/scripts/state-lock";

const keys = ["HERMES_HOME", "HERMES_BIN", "INDEX_API_KEY", "TOKEN_USAGE_AUDIT_CRON", "PENDING_ALERT_ENABLED", "AV_SLEEP_MODE"];
let saved: Record<string, string | undefined>;
let home: string;
const repo = join(import.meta.dir, "../..");

function quiet<T>(fn: () => T): T {
  const log = console.log, warn = console.warn;
  console.log = console.warn = () => {};
  try {
    return fn();
  } finally {
    console.log = log;
    console.warn = warn;
  }
}

function setUp(sleep: boolean): void {
  if (sleep) process.env.AV_SLEEP_MODE = "1"; else delete process.env.AV_SLEEP_MODE;
  expect(quiet(() => reconcileDigestCronJobs({ ...process.env }, ["bun", "install.ts"]))).toEqual([]);
}

beforeEach(() => {
  saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  home = mkdtempSync(join(tmpdir(), "av-test-sleep-fire-lease-"));
  process.env.HERMES_HOME = home;
  process.env.INDEX_API_KEY = "synthetic-not-an-api-key";
  process.env.TOKEN_USAGE_AUDIT_CRON = "0 9 * * *";
  const bin = join(home, "hermes");
  writeFileSync(bin, `#!/usr/bin/env bash\nexec "${process.execPath}" "${join(repo, "install/tests/fake_hermes.ts")}" "$@"\n`);
  chmodSync(bin, 0o755);
  process.env.HERMES_BIN = bin;
  writeFileSync(join(home, "config.yaml"), "timezone: Asia/Kolkata\n");
  for (const spec of DIGEST_CRON_SPECS) for (const file of [spec.promptFile, spec.scriptFile]) if (file) {
    const target = join(home, "skills", file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(repo, "skills", file), target);
  }
  for (const file of ["post-village-policy.ts", "job-holds.ts", "post-village-runnable.ts", "post-village-runnable-pins.json", "proactive.ts", "send-daily-brief.ts", "drop-opportunity.ts", "pending-alert.ts", "summarize-negotiations.ts"]) {
    const target = join(home, "skills/index-network/scripts", file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(repo, "skills/index-network/scripts", file), target);
  }
});
afterEach(() => {
  useEffectiveUidForTests();
  rmSync(home, { recursive: true, force: true });
  for (const key of keys) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
});

const EVENING = "Edge — evening questions";
const jobsBytes = () => readFileSync(join(home, "cron/jobs.json"), "utf8");
const jobs = (): Record<string, any>[] => JSON.parse(jobsBytes()).jobs;
const byName = (name: string) => jobs().find((job) => job.name === name)!;
const callsText = () => (existsSync(join(home, "hermes-calls.jsonl")) ? readFileSync(join(home, "hermes-calls.jsonl"), "utf8") : "");
const runs = (): string[] => existsSync(join(home, "hermes-runs.jsonl")) ? readFileSync(join(home, "hermes-runs.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).id) : [];
const mtime = () => statSync(heartbeatPath(home)).mtimeMs;
const gateway = (value: unknown) => writeFileSync(join(home, GATEWAY_STATE_FILE), typeof value === "string" ? value : JSON.stringify(value));
const fire = (ctx: FireContext, job: string, slot?: string) => quiet(() => fireCommand(ctx, job, slot));

/** The real keeper, counted: how many were started and how many stops were called. */
function counted(ctx: FireContext): { ctx: FireContext; started: number; stopped: number } {
  const tally = { started: 0, stopped: 0 };
  const out = {
    ctx: {
      ...ctx,
      keepLease: (h: string, everyMs: number, aheadMs: number): LeaseKeeper => {
        tally.started++;
        expect(aheadMs).toBe(FIRE_LEASE_MS);
        const keeper = keepLease(h, everyMs, aheadMs);
        return { stop: () => { tally.stopped++; keeper.stop(); } };
      },
    },
    get started() { return tally.started; },
    get stopped() { return tally.stopped; },
  };
  return out;
}

test("fire on a draining box: exit 4 with exactly the draining line; no lock, no Hermes step, jobs.json unchanged", () => {
  setUp(true);
  gateway({ pid: 9, gateway_state: "draining", active_agents: 0 });
  const store = jobsBytes();
  const calls = callsText();
  const before = Date.now();
  const tally = counted(defaultFireContext(home));
  const result = fire(tally.ctx, "evening-questions");
  expect(result.code).toBe(EXIT.busy);
  expect(JSON.stringify(result.out)).toBe('{"ok":false,"busy":true,"reason":"draining"}');
  expect(jobsBytes()).toBe(store);
  expect(callsText()).toBe(calls);
  expect(runs()).toEqual([]);
  expect(existsSync(jobsLockPath(home))).toBe(false);
  expect(tally.started).toBe(0);
  // The touch is the lease's first step (now plus 60 s) and stays, as `hold`'s does.
  expect(mtime()).toBeGreaterThanOrEqual(before + FIRE_LEASE_MS - 5);
  expect(mtime()).toBeLessThanOrEqual(Date.now() + FIRE_LEASE_MS + 5);
});

test("the lease comes before the jobs lock: with the lock held by another command, a draining box answers draining, not busy", () => {
  setUp(true);
  gateway({ gateway_state: "draining" });
  const lock = tryAcquireLock(jobsLockPath(home));
  expect(lock).not.toBeNull();
  try {
    const result = fire(defaultFireContext(home), "evening-questions");
    expect(result.code).toBe(EXIT.busy);
    expect(JSON.stringify(result.out)).toBe('{"ok":false,"busy":true,"reason":"draining"}');
  } finally {
    lock!.release();
  }
});

test("fire as root (effective uid 0): exit 2 lease-as-root, nothing made, no lock, no Hermes step", () => {
  setUp(true);
  useEffectiveUidForTests(0);
  const store = jobsBytes();
  const calls = callsText();
  const tally = counted(defaultFireContext(home));
  const result = fire(tally.ctx, "evening-questions");
  expect(result).toEqual({ code: EXIT.refused, out: { ok: false, error: "lease-as-root" } });
  expect(existsSync(join(home, "state"))).toBe(false);
  expect(existsSync(jobsLockPath(home))).toBe(false);
  expect(jobsBytes()).toBe(store);
  expect(callsText()).toBe(calls);
  expect(runs()).toEqual([]);
  expect(tally.started).toBe(0);
});

test("fire on an unreadable gateway file: exit 4 state-unreadable, nothing run", () => {
  setUp(true);
  gateway("{\"gateway_state\":");
  const store = jobsBytes();
  const calls = callsText();
  const result = fire(defaultFireContext(home), "evening-questions");
  expect(result.code).toBe(EXIT.busy);
  expect(JSON.stringify(result.out)).toBe('{"ok":false,"busy":true,"reason":"state-unreadable"}');
  expect(jobsBytes()).toBe(store);
  expect(callsText()).toBe(calls);
  expect(existsSync(jobsLockPath(home))).toBe(false);
});

test("fire whose first touch fails: exit 1 lease-failed, nothing run, no lock", () => {
  setUp(true);
  mkdirSync(join(home, "state"));
  const target = join(home, "target");
  writeFileSync(target, "x");
  symlinkSync(target, heartbeatPath(home));
  const calls = callsText();
  const store = jobsBytes();
  const result = fire(defaultFireContext(home), "evening-questions");
  expect(result).toEqual({ code: EXIT.failed, out: { ok: false, error: "lease-failed", reason: "lease-not-file" } });
  expect(callsText()).toBe(calls);
  expect(jobsBytes()).toBe(store);
  expect(existsSync(jobsLockPath(home))).toBe(false);
});

test("fire through the command line on a draining box answers the same line", async () => {
  setUp(true);
  gateway({ gateway_state: "draining" });
  const result = await quiet(() => runSleepCommand(["fire", "--job", "evening-questions"], home));
  expect(result.code).toBe(EXIT.busy);
  expect(JSON.stringify(result.out)).toBe('{"ok":false,"busy":true,"reason":"draining"}');
});

test("fire renews to now + 60 s while the run blocks this thread, and stops renewing at its end", () => {
  setUp(true);
  const past = Date.now() - 1_000_000;
  let seen = 0;
  let seenAt = 0;
  const base = defaultFireContext(home);
  const tally = counted({
    ...base,
    leaseTouchMs: 25,
    run: (id, timeoutMs) => {
      // The fire's own lease came first; put the time back, then block this thread as `hermes cron run` does.
      utimesSync(heartbeatPath(home), new Date(past), new Date(past));
      pauseMs(400);
      seen = mtime();
      seenAt = Date.now();
      return base.run(id, timeoutMs);
    },
  });
  const started = Date.now();
  const result = fire(tally.ctx, "evening-questions");
  expect(result.code).toBe(EXIT.done);
  expect(result.out).toMatchObject({ ok: true, outcome: "succeeded", paused: true });
  // Renewed during the run, to now plus 60 s (not just now).
  expect(seen).toBeGreaterThan(seenAt + FIRE_LEASE_MS - 1_000);
  expect(seen).toBeLessThanOrEqual(seenAt + FIRE_LEASE_MS);
  expect(tally.started).toBe(1);
  expect(tally.stopped).toBe(1);
  // At its end nothing moves the time back: it is still the last renewal's, at most 60 s ahead.
  expect(mtime()).toBeGreaterThan(started + FIRE_LEASE_MS - 1_000);
  expect(mtime()).toBeLessThanOrEqual(Date.now() + FIRE_LEASE_MS);
  // And no renewal happens after the end.
  utimesSync(heartbeatPath(home), new Date(past), new Date(past));
  pauseMs(200);
  expect(mtime()).toBe(past);
});

test("no way out of a fire moves the time back, and every one stops the renewals: success, a refusal, an error answer, the deadline, a thrown error", () => {
  setUp(true);
  let far = 0;
  const longHold = () => { far = Date.now() + 3_600_000; touchLease(home, far); };
  const kept = () => expect(Math.abs(mtime() - far)).toBeLessThan(5);
  const noRenewAfter = () => {
    // A renewal after the end would set now + 60 s over a time put back here.
    const past = Date.now() - 1_000_000;
    utimesSync(heartbeatPath(home), new Date(past), new Date(past));
    pauseMs(150);
    expect(mtime()).toBe(past);
  };
  const ctx = (extra: Partial<FireContext> = {}) => counted({ ...defaultFireContext(home), leaseTouchMs: 25, ...extra });

  // Success.
  longHold();
  let tally = ctx();
  expect(fire(tally.ctx, "evening-questions").code).toBe(EXIT.done);
  kept();
  expect([tally.started, tally.stopped]).toEqual([1, 1]);
  noRenewAfter();

  // A refusal after the lease (the brief is a covered job and no policy allows it).
  longHold();
  tally = ctx();
  const refusedResult = fire(tally.ctx, "daily-digest");
  expect(refusedResult.out).toMatchObject({ ok: false, error: "post-village-disabled" });
  expect(refusedResult.code).toBe(EXIT.refused);
  kept();
  expect([tally.started, tally.stopped]).toEqual([1, 1]);
  noRenewAfter();

  // An error answer (the run fails).
  longHold();
  tally = ctx({ run: () => { throw new Error("synthetic run failure"); } });
  const failedResult = fire(tally.ctx, "evening-questions");
  expect(failedResult.code).toBe(EXIT.failed);
  expect(failedResult.out).toMatchObject({ error: "hermes-failed", paused: true });
  kept();
  expect([tally.started, tally.stopped]).toEqual([1, 1]);
  noRenewAfter();

  // The deadline: the clock runs out before the run.
  longHold();
  let t = Date.now();
  tally = ctx({ clock: () => (t += 200_000) });
  expect(fire(tally.ctx, "evening-questions").code).toBe(EXIT.failed);
  kept();
  expect([tally.started, tally.stopped]).toEqual([1, 1]);
  noRenewAfter();

  // A thrown error out of fire itself (here its clock).
  longHold();
  let n = 0;
  tally = ctx({ clock: () => { if (++n > 2) throw new Error("synthetic clock fault"); return Date.now(); } });
  expect(() => fire(tally.ctx, "evening-questions")).toThrow("synthetic clock fault");
  kept();
  expect([tally.started, tally.stopped]).toEqual([1, 1]);
  noRenewAfter();
});

test("fire's renewals run every 20 s (LEASE_TOUCH_MS) to now plus 60 s when the context sets no interval", () => {
  setUp(true);
  const asked: number[][] = [];
  const ctx: FireContext = {
    ...defaultFireContext(home),
    keepLease: (_h, everyMs, aheadMs) => {
      asked.push([everyMs, aheadMs]);
      return { stop() {} };
    },
  };
  expect(ctx.leaseTouchMs).toBeUndefined();
  expect(fire(ctx, "evening-questions").code).toBe(EXIT.done);
  expect(asked).toEqual([[LEASE_TOUCH_MS, FIRE_LEASE_MS]]);
  expect(LEASE_TOUCH_MS).toBe(20_000);
});

test("fire reads the gateway's state AFTER its touch: a draining written while the touch waits for the lock is seen, nothing run", async () => {
  setUp(true);
  touchLease(home, Date.now());
  gateway({ gateway_state: "running" });
  const lock = leaseLockPath(home);
  const ready = join(home, "helper-ready");
  // Another holder keeps the lease's lock; the helper writes draining, and only then frees the lock. A read before the
  // touch would see `running` and run the job.
  writeFileSync(lock, `${process.pid} helper\n`);
  const child = Bun.spawn([process.execPath, "-e", `import { rmSync, writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(ready)}, "");
await Bun.sleep(300);
writeFileSync(${JSON.stringify(join(home, GATEWAY_STATE_FILE))}, JSON.stringify({ gateway_state: "draining" }));
rmSync(${JSON.stringify(lock)});`], { stdout: "ignore", stderr: "ignore" });
  try {
    const quit = Date.now() + 10_000;
    while (!existsSync(ready)) {
      if (Date.now() > quit) throw new Error("helper did not start");
      await Bun.sleep(5);
    }
    const now = new Date();
    utimesSync(lock, now, now);
    const calls = callsText();
    const result = fire(defaultFireContext(home), "evening-questions");
    expect(JSON.stringify(result.out)).toBe('{"ok":false,"busy":true,"reason":"draining"}');
    expect(callsText()).toBe(calls);
    expect(runs()).toEqual([]);
  } finally {
    await child.exited;
  }
});

test("fire whose lease lock stays held: exit 1 lease-failed lease-locked after about 2 s, nothing run, no jobs lock", () => {
  setUp(true);
  touchLease(home, Date.now());
  writeFileSync(leaseLockPath(home), `${process.pid} another-holder\n`);
  const calls = callsText();
  const store = jobsBytes();
  const tally = counted(defaultFireContext(home));
  const started = Date.now();
  const result = fire(tally.ctx, "evening-questions");
  expect(result).toEqual({ code: EXIT.failed, out: { ok: false, error: "lease-failed", reason: "lease-locked" } });
  expect(Date.now() - started).toBeLessThan(3_000);
  expect(callsText()).toBe(calls);
  expect(jobsBytes()).toBe(store);
  expect(runs()).toEqual([]);
  expect(existsSync(jobsLockPath(home))).toBe(false);
  expect(tally.started).toBe(0);
});

test("refusals before the lease (a bad job or slot) touch nothing", () => {
  setUp(true);
  expect(fire(defaultFireContext(home), "no-such-job").out).toMatchObject({ error: "invalid-job" });
  expect(fire(defaultFireContext(home), "evening-questions", "tomorrow").out).toMatchObject({ error: "invalid-slot" });
  expect(existsSync(join(home, "state"))).toBe(false);
});

test("sleep mode off: fire is today's, with no lease: no heartbeat, and a draining word is not read", () => {
  setUp(false);
  expect(storedJobEnabled(byName(EVENING))).toBe(true);
  gateway({ gateway_state: "draining" });
  const tally = counted(defaultFireContext(home));
  const result = fire(tally.ctx, "evening-questions");
  expect(result.code).toBe(EXIT.done);
  expect(result.out).toMatchObject({ ok: true, outcome: "succeeded", paused: false });
  expect(runs()).toEqual([byName(EVENING).id]);
  expect(existsSync(join(home, "state"))).toBe(false);
  expect(tally.started).toBe(0);
});
