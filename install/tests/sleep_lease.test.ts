/**
 * The keep-awake lease (install/sleep_lease.ts) and `bun install/sleep.ts hold --for <s>` (docs/sleep-mode.md, "The
 * keep-awake lease"): touch Hermes's dashboard heartbeat, then read the gateway's state; a `draining` read is settled
 * (a live heartbeat goes on, else a 20 s wait and a second touch), never answered.
 * `fire`'s use of the lease is in sleep_fire_lease.test.ts.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, lstatSync, lutimesSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Worker } from "node:worker_threads";

import * as leaseModule from "../sleep_lease";
import { EXIT, holdCommand, runSleepCommand } from "../sleep";
import {
  DRAIN_SETTLE_MS,
  FIRE_LEASE_MS,
  GATEWAY_STATE_FILE,
  GATEWAY_STATE_RETRY_MS,
  HEARTBEAT_REL,
  KEEPER_STOP_WAIT_MS,
  LEASE_LIVE_MS,
  LEASE_LOCK_POLL_MS,
  LEASE_LOCK_REL,
  LEASE_LOCK_STALE_MS,
  LEASE_LOCK_WAIT_MS,
  LEASE_TOUCH_MS,
  LeaseError,
  heartbeatLive,
  heartbeatPath,
  keepLease,
  leaseLockPath,
  pauseMs,
  readDraining,
  touchLease,
  useEffectiveUidForTests,
  withLeaseLock,
} from "../sleep_lease";

const keys = ["HERMES_HOME", "AV_SLEEP_MODE"];
let saved: Record<string, string | undefined>;
let home: string;

beforeEach(() => {
  saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  home = mkdtempSync(join(tmpdir(), "av-test-sleep-lease-"));
  process.env.HERMES_HOME = home;
  process.env.AV_SLEEP_MODE = "1";
});
afterEach(() => {
  useEffectiveUidForTests();
  rmSync(home, { recursive: true, force: true });
  for (const key of keys) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
});

const mtime = () => statSync(heartbeatPath(home)).mtimeMs;
const gateway = (text: string) => writeFileSync(join(home, GATEWAY_STATE_FILE), text);
const hold = (...args: string[]) => runSleepCommand(["hold", ...args], home);

test("the constants: Hermes's heartbeat path under HERMES_HOME, its state file, fire's 60 s lease renewed every 20 s", () => {
  expect(HEARTBEAT_REL).toBe("state/dashboard_clients.heartbeat");
  expect(heartbeatPath("/home/hermes/.hermes")).toBe("/home/hermes/.hermes/state/dashboard_clients.heartbeat");
  expect(GATEWAY_STATE_FILE).toBe("gateway_state.json");
  expect(LEASE_TOUCH_MS).toBe(20_000);
  expect(FIRE_LEASE_MS).toBe(60_000);
  // A lease is never moved back, by anyone: there is no way to give one back early.
  expect(Object.keys(leaseModule).filter((name) => /release/i.test(name))).toEqual([]);
});

// ── touchLease / releaseLease ──

test("touch: makes state/ and the file when missing, its time the hold's end", () => {
  expect(existsSync(join(home, "state"))).toBe(false);
  const until = Date.now() + 900_000;
  touchLease(home, until);
  expect(lstatSync(join(home, "state")).isDirectory()).toBe(true);
  expect(lstatSync(heartbeatPath(home)).isFile()).toBe(true);
  expect(Math.abs(mtime() - until)).toBeLessThan(5);
  // Made by this process, as the agent: the file is the agent's by construction.
  expect(statSync(heartbeatPath(home)).uid).toBe(process.geteuid!());
});

test("touch never moves the time back; a later time moves it forward", () => {
  const far = Date.now() + 3_600_000;
  touchLease(home, far);
  touchLease(home, Date.now());
  expect(Math.abs(mtime() - far)).toBeLessThan(5);
  touchLease(home, Date.now() + 60_000);
  expect(Math.abs(mtime() - far)).toBeLessThan(5);
  touchLease(home, far + 30_000);
  expect(Math.abs(mtime() - (far + 30_000))).toBeLessThan(5);
});

test("a link at the heartbeat path is refused, and the link's target is not touched", () => {
  mkdirSync(join(home, "state"));
  const target = join(home, "elsewhere.txt");
  writeFileSync(target, "not the heartbeat\n");
  const old = new Date(Date.now() - 86_400_000);
  utimesSync(target, old, old);
  symlinkSync(target, heartbeatPath(home));
  let caught: unknown;
  try {
    touchLease(home, Date.now() + 60_000);
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(LeaseError);
  expect((caught as LeaseError).code).toBe("lease-not-file");
  expect(statSync(target).mtimeMs).toBe(old.getTime());
  expect(readFileSync(target, "utf8")).toBe("not the heartbeat\n");
  expect(lstatSync(heartbeatPath(home)).isSymbolicLink()).toBe(true);
});

test("a folder at the heartbeat path, or a link for state/, is refused", () => {
  mkdirSync(join(home, "state", "dashboard_clients.heartbeat"), { recursive: true });
  expect(() => touchLease(home, Date.now())).toThrow("lease-not-file");
  rmSync(join(home, "state"), { recursive: true });
  const other = join(home, "other-state");
  mkdirSync(other);
  symlinkSync(other, join(home, "state"));
  expect(() => touchLease(home, Date.now())).toThrow("lease-not-dir");
  expect(existsSync(join(other, "dashboard_clients.heartbeat"))).toBe(false);
});

// ── the lease's lock: the read of the time and the set are one step ──

const LEASE = join(import.meta.dir, "../sleep_lease.ts");
const lockPath = () => leaseLockPath(home);
/** A lock file as another holder leaves it: `body`, its time `ageMs` ago (negative: ahead). */
function plantLock(body: string, ageMs = 0): void {
  mkdirSync(join(home, "state"), { recursive: true });
  writeFileSync(lockPath(), body);
  const at = new Date(Date.now() - ageMs);
  utimesSync(lockPath(), at, at);
}
/** The pid of a process that has exited. */
async function deadPid(): Promise<number> {
  const child = Bun.spawn([process.execPath, "-e", ""], { stdout: "ignore", stderr: "ignore" });
  await child.exited;
  return child.pid;
}

test("the lock: its path beside the heartbeat, waits at most 2 s, stale after 3 s", () => {
  expect(LEASE_LOCK_REL).toBe("state/dashboard_clients.heartbeat.lock");
  expect(leaseLockPath("/h")).toBe("/h/state/dashboard_clients.heartbeat.lock");
  expect(LEASE_LOCK_WAIT_MS).toBe(2_000);
  expect(LEASE_LOCK_STALE_MS).toBe(3_000);
  expect(LEASE_LOCK_POLL_MS).toBe(1);
});

test("touch holds the lock while it sets the time: a regular 0600 file with this pid, removed after", () => {
  touchLease(home, Date.now());
  expect(existsSync(lockPath())).toBe(false);
  const inside = withLeaseLock(home, () => {
    const meta = lstatSync(lockPath());
    return { file: meta.isFile(), mode: meta.mode & 0o777, uid: meta.uid, body: readFileSync(lockPath(), "utf8") };
  });
  expect(inside).toMatchObject({ file: true, mode: 0o600, uid: process.geteuid!() });
  expect(inside.body).toMatch(new RegExp(`^${process.pid} [0-9a-f]{18}\\n$`));
  expect(existsSync(lockPath())).toBe(false);
  // A throw inside still removes it.
  expect(() => withLeaseLock(home, () => { throw new Error("synthetic"); })).toThrow("synthetic");
  expect(existsSync(lockPath())).toBe(false);
});

test("a lock a live holder keeps: hold waits about 2 s, then exit 1 lease-failed lease-locked; nothing set, the holder's lock kept", async () => {
  touchLease(home, Date.now());
  const past = new Date(Date.now() - 1_000_000);
  utimesSync(heartbeatPath(home), past, past);
  plantLock(`${process.pid} another-holder\n`);
  const started = Date.now();
  const result = await hold("--for", "60");
  const took = Date.now() - started;
  expect(result).toEqual({ code: EXIT.failed, out: { ok: false, error: "lease-failed", reason: "lease-locked" } });
  expect(took).toBeGreaterThanOrEqual(LEASE_LOCK_WAIT_MS - 50);
  expect(took).toBeLessThan(LEASE_LOCK_WAIT_MS + 1_000);
  expect(mtime()).toBe(past.getTime());
  expect(readFileSync(lockPath(), "utf8")).toBe(`${process.pid} another-holder\n`);
});

test("a stale lock is taken over at once: older than 3 s, dated more than 3 s ahead, or its holder's pid dead", async () => {
  const dead = await deadPid();
  for (const [body, ageMs] of [[`${process.pid} old\n`, LEASE_LOCK_STALE_MS + 1_000], [`${process.pid} ahead\n`, -(LEASE_LOCK_STALE_MS + 1_000)], [`${dead} dead\n`, 0], [`${dead}\n`, 0]] as const) {
    plantLock(body, ageMs);
    const until = Date.now() + 600_000;
    const started = Date.now();
    touchLease(home, until);
    expect({ body, took: Date.now() - started < 1_000 }).toEqual({ body, took: true });
    expect(Math.abs(mtime() - until)).toBeLessThan(5);
    expect(existsSync(lockPath())).toBe(false);
    rmSync(heartbeatPath(home));
  }
});

test("a link at the lock path is never followed: when stale the link itself is removed, its target untouched", () => {
  mkdirSync(join(home, "state"));
  const target = join(home, "elsewhere.txt");
  writeFileSync(target, `${process.pid} not-a-lock\n`);
  const old = new Date(Date.now() - 86_400_000);
  utimesSync(target, old, old);
  symlinkSync(target, lockPath());
  const aged = new Date(Date.now() - LEASE_LOCK_STALE_MS - 1_000);
  lutimesSync(lockPath(), aged, aged);
  const until = Date.now() + 600_000;
  touchLease(home, until);
  expect(Math.abs(mtime() - until)).toBeLessThan(5);
  expect(existsSync(lockPath())).toBe(false);
  expect(readFileSync(target, "utf8")).toBe(`${process.pid} not-a-lock\n`);
  expect(statSync(target).mtimeMs).toBe(old.getTime());
});

test("a stale lock that cannot be removed (a folder) still ends the wait at about 2 s: lease-locked, nothing set", () => {
  touchLease(home, Date.now());
  const past = new Date(Date.now() - 1_000_000);
  utimesSync(heartbeatPath(home), past, past);
  mkdirSync(join(lockPath(), "inner"), { recursive: true });
  const aged = new Date(Date.now() - LEASE_LOCK_STALE_MS - 1_000);
  utimesSync(lockPath(), aged, aged);
  const started = Date.now();
  expect(() => touchLease(home, Date.now() + 60_000)).toThrow("lease-locked");
  expect(Date.now() - started).toBeLessThan(LEASE_LOCK_WAIT_MS + 1_000);
  expect(mtime()).toBe(past.getTime());
  expect(lstatSync(lockPath()).isDirectory()).toBe(true);
});

test("race, processes: 4 processes each set their own time 5 times a round; every one of 200 rounds ends at the largest", async () => {
  const sync = mkdtempSync(join(tmpdir(), "av-test-sleep-lease-race-"));
  const N = 4, ROUNDS = 200, REPS = 5;
  const script = join(sync, "racer.ts");
  writeFileSync(script, `import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { touchLease } from ${JSON.stringify(LEASE)};
const [home, sync, index, rounds, reps] = process.argv.slice(2);
const quit = Date.now() + 60_000;
writeFileSync(sync + "/ready-" + index, "");
for (let r = 1; r <= Number(rounds); r++) {
  const go = sync + "/go-" + r;
  while (!existsSync(go)) if (Date.now() > quit) process.exit(3);
  const base = Number(readFileSync(go, "utf8"));
  for (let k = 0; k < Number(reps); k++) touchLease(home, base + (Number(index) + 1) * 1000);
  writeFileSync(sync + "/done-" + r + "-" + index, "");
}
`);
  touchLease(home, Date.now());
  const children = Array.from({ length: N }, (_, i) =>
    Bun.spawn([process.execPath, script, home, sync, String(i), String(ROUNDS), String(REPS)], { stdout: "ignore", stderr: "pipe" }));
  try {
    const until = (paths: string[]) => {
      const quit = Date.now() + 30_000;
      while (!paths.every((p) => existsSync(p))) if (Date.now() > quit) throw new Error("race: a racer stopped");
    };
    until(children.map((_, i) => join(sync, `ready-${i}`)));
    const wrong: number[] = [];
    const past = new Date(Date.now() - 1_000_000);
    for (let r = 1; r <= ROUNDS; r++) {
      utimesSync(heartbeatPath(home), past, past);
      const base = Date.now() + 100_000;
      writeFileSync(join(sync, "go.tmp"), String(base));
      renameSync(join(sync, "go.tmp"), join(sync, `go-${r}`));
      until(children.map((_, i) => join(sync, `done-${r}-${i}`)));
      if (Math.abs(mtime() - (base + N * 1000)) >= 1) wrong.push(r);
    }
    expect(await Promise.all(children.map((c) => c.exited))).toEqual(Array(N).fill(0));
    expect({ rounds: ROUNDS, wrong }).toEqual({ rounds: ROUNDS, wrong: [] });
    expect(existsSync(lockPath())).toBe(false);
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill("SIGTERM");
    await Promise.all(children.map((c) => c.exited));
    rmSync(sync, { recursive: true, force: true });
  }
});

test("race, the review's reproduction: a 3600 s hold and a 60 s renewal from two threads at once; the 3600 s time stays, 1000 rounds", async () => {
  const dir = mkdtempSync(join(tmpdir(), "av-test-sleep-lease-threads-"));
  const script = join(dir, "racer.ts");
  writeFileSync(script, `import { workerData } from "node:worker_threads";
import { touchLease } from ${JSON.stringify(LEASE)};
const { home, role, sab } = workerData;
let seen = 0;
for (;;) {
  while (Atomics.load(sab, 0) === seen) Atomics.wait(sab, 0, seen, 50);
  seen = Atomics.load(sab, 0);
  if (seen < 0) break;
  touchLease(home, Date.now() + (role === "long" ? 3_600_000 : 60_000));
  Atomics.store(sab, role === "long" ? 1 : 2, seen);
  Atomics.notify(sab, 1);
}
`);
  touchLease(home, Date.now());
  const sab = new Int32Array(new SharedArrayBuffer(16));
  const workers = ["long", "short"].map((role) => new Worker(script, { workerData: { home, role, sab } }));
  try {
    let back = 0;
    const past = new Date(Date.now() - 1_000_000);
    const ROUNDS = 1000;
    for (let i = 1; i <= ROUNDS; i++) {
      utimesSync(heartbeatPath(home), past, past);
      Atomics.store(sab, 1, 0);
      Atomics.store(sab, 2, 0);
      Atomics.store(sab, 0, i);
      Atomics.notify(sab, 0);
      const quit = Date.now() + 10_000;
      while (Atomics.load(sab, 1) !== i || Atomics.load(sab, 2) !== i) {
        if (Date.now() > quit) throw new Error("race: a thread stopped");
        Atomics.wait(sab, 1, Atomics.load(sab, 1), 5);
      }
      if (mtime() < Date.now() + 3_000_000) back++;
    }
    expect({ rounds: ROUNDS, moved_back: back }).toEqual({ rounds: ROUNDS, moved_back: 0 });
  } finally {
    Atomics.store(sab, 0, -1);
    Atomics.notify(sab, 0);
    await Promise.all(workers.map((w) => w.terminate()));
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── readDraining ──

test("draining: missing file is not draining; draining, running and other words read as such", () => {
  const pauses: number[] = [];
  const pause = (ms: number) => void pauses.push(ms);
  expect(readDraining(home, pause)).toBe("not-draining");
  gateway(JSON.stringify({ pid: 1, gateway_state: "draining", active_agents: 0 }));
  expect(readDraining(home, pause)).toBe("draining");
  for (const word of ["running", "starting", "stopped", "degraded", "DRAINING", 1, null]) {
    gateway(JSON.stringify({ gateway_state: word }));
    expect(readDraining(home, pause)).toBe("not-draining");
  }
  gateway("{}");
  expect(readDraining(home, pause)).toBe("not-draining");
  expect(pauses).toEqual([]);
});

test("draining: unreadable or not an object is read once more after 200 ms, then state-unreadable", () => {
  const pauses: number[] = [];
  const pause = (ms: number) => void pauses.push(ms);
  for (const text of ["{not json", "[]", "\"draining\"", "null", "", "{\"gateway_state\":\"draining\"", `{"pad":"${"x".repeat(64 * 1024)}"}`]) {
    gateway(text);
    expect(readDraining(home, pause)).toBe("state-unreadable");
  }
  expect(pauses).toEqual(Array(7).fill(GATEWAY_STATE_RETRY_MS));
  // A folder, or a link, at the path is unreadable too.
  rmSync(join(home, GATEWAY_STATE_FILE));
  const real = join(home, "real.json");
  writeFileSync(real, JSON.stringify({ gateway_state: "running" }));
  symlinkSync(real, join(home, GATEWAY_STATE_FILE));
  expect(readDraining(home, pause)).toBe("state-unreadable");
  rmSync(join(home, GATEWAY_STATE_FILE));
  mkdirSync(join(home, GATEWAY_STATE_FILE));
  expect(readDraining(home, pause)).toBe("state-unreadable");
});

test("draining: a file that reads whole on the second try is taken (Hermes replaces it whole)", () => {
  gateway("{\"gateway_sta");
  expect(readDraining(home, () => gateway(JSON.stringify({ gateway_state: "draining" })))).toBe("draining");
  gateway("{\"gateway_sta");
  expect(readDraining(home, () => gateway(JSON.stringify({ gateway_state: "running" })))).toBe("not-draining");
  gateway("{\"gateway_sta");
  expect(readDraining(home, () => rmSync(join(home, GATEWAY_STATE_FILE)))).toBe("not-draining");
});

test("pauseMs blocks for about its time", () => {
  const start = Date.now();
  pauseMs(50);
  expect(Date.now() - start).toBeGreaterThanOrEqual(45);
});

// ── hold ──

test("hold: refused before anything is touched unless its argument is exactly --for <1..3600>", async () => {
  for (const args of [[], ["--for"], ["--for", "0"], ["--for", "3601"], ["--for", "1.5"], ["--for", "-1"], ["--for", "abc"], ["--for", "0060"],
    ["--for", ""], ["--for", " 60"], ["--for", "60", "--for", "60"], ["--for", "60", "x"], ["--hold", "60"], ["--for=60"], ["60"], ["--for", "1e3"]]) {
    const result = await hold(...args);
    expect({ args, code: result.code, out: result.out }).toEqual({ args, code: EXIT.refused, out: { ok: false, error: "usage" } });
  }
  expect(existsSync(join(home, "state"))).toBe(false);
});

test("hold: without sleep mode it is refused, exit 2 sleep-mode-off, nothing touched", async () => {
  for (const value of [undefined, "", "0", "off"]) {
    if (value === undefined) delete process.env.AV_SLEEP_MODE; else process.env.AV_SLEEP_MODE = value;
    gateway(JSON.stringify({ gateway_state: "draining" }));
    const result = await hold("--for", "900");
    expect(result).toEqual({ code: EXIT.refused, out: { ok: false, error: "sleep-mode-off" } });
    expect(existsSync(join(home, "state"))).toBe(false);
  }
});

test("hold: touches to now + s, then answers held, the gateway file missing or running", async () => {
  const before = Date.now();
  const result = await hold("--for", "900");
  expect(result.code).toBe(EXIT.done);
  expect(result.out).toMatchObject({ ok: true, held_s: 900 });
  expect(mtime()).toBeGreaterThanOrEqual(before + 900_000 - 5);
  expect(mtime()).toBeLessThanOrEqual(Date.now() + 900_000 + 5);
  expect(Math.abs(Date.parse(String(result.out.until)) - mtime())).toBeLessThan(5);
  gateway(JSON.stringify({ gateway_state: "running", active_agents: 0 }));
  expect((await hold("--for", "1")).out).toMatchObject({ ok: true, held_s: 1 });
  expect((await hold("--for", "3600")).out).toMatchObject({ ok: true, held_s: 3600 });
});

test("hold: a second hold with a smaller s does not move the time back", async () => {
  await hold("--for", "3600");
  const far = mtime();
  await hold("--for", "60");
  expect(mtime()).toBe(far);
});

// ── a `draining` read is settled by the lease, never answered ──

/** A fake clock from a whole millisecond, and a pause that records its wait, the heartbeat's time then, and advances the clock. */
function timing() {
  const t0 = Date.now();
  let t = t0;
  const pauses: { ms: number; mtimeThen: number | null }[] = [];
  return {
    t0,
    pauses,
    clock: () => t,
    pause: (ms: number) => {
      pauses.push({ ms, mtimeThen: existsSync(heartbeatPath(home)) ? mtime() : null });
      t += ms;
    },
  };
}
const setHeartbeat = (atMs: number) => {
  if (!existsSync(heartbeatPath(home))) touchLease(home, 0);
  utimesSync(heartbeatPath(home), new Date(atMs), new Date(atMs));
};

test("the draining rule's constants: live within 40 s, a settle wait of 20 s", () => {
  expect(LEASE_LIVE_MS).toBe(40_000);
  expect(DRAIN_SETTLE_MS).toBe(20_000);
});

test("touch answers the heartbeat's time before it, read in the same step: null when there was none", () => {
  expect(touchLease(home, Date.now() + 60_000)).toBeNull();
  const earlier = Date.now() - 600_000;
  setHeartbeat(earlier);
  expect(Math.round(touchLease(home, Date.now() + 60_000)!)).toBe(earlier);
  const far = Date.now() + 3_600_000;
  setHeartbeat(far);
  expect(Math.round(touchLease(home, Date.now())!)).toBe(far);
  expect(Math.abs(mtime() - far)).toBeLessThan(1);
});

test("heartbeatLive: at or after now - 40 s, or ahead of now, is live; none, or 40 s + 1 ms old, is not", () => {
  const now = 1_800_000_000_000;
  expect(heartbeatLive(null, now)).toBe(false);
  expect(heartbeatLive(now - 40_000, now)).toBe(true);
  expect(heartbeatLive(now - 40_001, now)).toBe(false);
  expect(heartbeatLive(now + 3_600_000, now)).toBe(true);
  expect(heartbeatLive(now, now)).toBe(true);
});

test("hold on a stale draining with a live heartbeat goes on at once: no wait, no settled, one touch", () => {
  gateway(JSON.stringify({ pid: 7, gateway_state: "draining", active_agents: 0 }));
  for (const priorAgo of [0, 39_999, 40_000, -3_600_000]) {
    rmSync(heartbeatPath(home), { force: true });
    const time = timing();
    setHeartbeat(time.t0 - priorAgo);
    const result = holdCommand(home, 60, time);
    expect({ priorAgo, code: result.code, out: result.out }).toEqual({
      priorAgo,
      code: EXIT.done,
      out: { ok: true, held_s: 60, until: new Date(time.t0 + 60_000).toISOString() },
    });
    expect(time.pauses).toEqual([]);
    expect(Math.abs(mtime() - Math.max(time.t0 + 60_000, time.t0 - priorAgo))).toBeLessThan(1);
  }
});

test("hold on draining with no heartbeat, or one older than 40 s: waits 20 s once, then a second touch from the clock after the wait; settled", () => {
  gateway(JSON.stringify({ pid: 7, gateway_state: "draining", active_agents: 0 }));
  for (const priorAgo of [null, 40_001, 600_000]) {
    rmSync(heartbeatPath(home), { force: true });
    const time = timing();
    if (priorAgo !== null) setHeartbeat(time.t0 - priorAgo);
    const result = holdCommand(home, 60, time);
    const second = time.t0 + DRAIN_SETTLE_MS + 60_000;
    expect({ priorAgo, code: result.code, out: result.out }).toEqual({
      priorAgo,
      code: EXIT.done,
      out: { ok: true, held_s: 60, until: new Date(second).toISOString(), settled: true },
    });
    // One wait, after the first touch (to the clock before it plus 60 s) ...
    expect(time.pauses.map((p) => p.ms)).toEqual([DRAIN_SETTLE_MS]);
    expect(Math.abs(time.pauses[0]!.mtimeThen! - (time.t0 + 60_000))).toBeLessThan(1);
    // ... and a second touch, from the clock after it.
    expect(Math.abs(mtime() - second)).toBeLessThan(1);
  }
});

test("hold for 1 s on a cold draining box: the second touch is what holds it after the wait (the first has run out)", () => {
  gateway(JSON.stringify({ gateway_state: "draining" }));
  const time = timing();
  const result = holdCommand(home, 1, time);
  expect(result.out).toEqual({ ok: true, held_s: 1, until: new Date(time.t0 + DRAIN_SETTLE_MS + 1_000).toISOString(), settled: true });
  expect(Math.abs(mtime() - (time.t0 + DRAIN_SETTLE_MS + 1_000))).toBeLessThan(1);
});

test("hold through the command line on a stale draining with a live heartbeat: exit 0 at once, no settled", async () => {
  gateway(JSON.stringify({ gateway_state: "draining" }));
  touchLease(home, Date.now());
  const started = Date.now();
  const result = await hold("--for", "60");
  expect(result.code).toBe(EXIT.done);
  expect(Object.keys(result.out).sort()).toEqual(["held_s", "ok", "until"]);
  expect(Date.now() - started).toBeLessThan(1_000);
});

/**
 * The lease's order (touch, THEN read the gateway's state) seen from outside: another holder keeps the lease's lock, and
 * a helper process writes `draining` and only then frees the lock. The touch cannot finish before that, so a read after
 * the touch sees `draining` (and, the heartbeat not live, settles); a read before the touch would see the `running`
 * that was there when the command started, and go on at once.
 */
async function drainingDuringTheTouch<R>(run: () => R): Promise<R> {
  touchLease(home, Date.now());
  setHeartbeat(Date.now() - 600_000);
  gateway(JSON.stringify({ gateway_state: "running" }));
  const ready = join(home, "helper-ready");
  const script = `import { rmSync, writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(ready)}, "");
await Bun.sleep(300);
writeFileSync(${JSON.stringify(join(home, GATEWAY_STATE_FILE))}, JSON.stringify({ gateway_state: "draining" }));
rmSync(${JSON.stringify(lockPath())});`;
  plantLock(`${process.pid} helper\n`);
  const child = Bun.spawn([process.execPath, "-e", script], { stdout: "ignore", stderr: "ignore" });
  try {
    const quit = Date.now() + 10_000;
    while (!existsSync(ready)) {
      if (Date.now() > quit) throw new Error("helper did not start");
      await Bun.sleep(5);
    }
    const now = new Date();
    utimesSync(lockPath(), now, now);
    return run();
  } finally {
    await child.exited;
  }
}

test("hold reads the gateway's state AFTER its touch: a draining written while the touch waits for the lock is seen (and settled)", async () => {
  const pauses: number[] = [];
  const result = await drainingDuringTheTouch(() => holdCommand(home, 60, { pause: (ms) => void pauses.push(ms) }));
  expect(result.code).toBe(EXIT.done);
  expect(result.out).toMatchObject({ ok: true, held_s: 60, settled: true });
  expect(pauses).toEqual([DRAIN_SETTLE_MS]);
  expect(mtime()).toBeGreaterThan(Date.now() + 55_000);
});

test("hold on an unreadable gateway file: exit 4 state-unreadable (busy), touched", async () => {
  gateway("{\"gateway_state\":");
  const result = await hold("--for", "60");
  expect(result.code).toBe(EXIT.busy);
  expect(JSON.stringify(result.out)).toBe('{"ok":false,"busy":true,"reason":"state-unreadable"}');
  expect(existsSync(heartbeatPath(home))).toBe(true);
});

test("hold with a link at the heartbeat path: exit 1 lease-failed, the target untouched, nothing read", async () => {
  mkdirSync(join(home, "state"));
  const target = join(home, "target");
  writeFileSync(target, "x");
  const old = new Date(Date.now() - 86_400_000);
  utimesSync(target, old, old);
  symlinkSync(target, heartbeatPath(home));
  gateway(JSON.stringify({ gateway_state: "draining" }));
  const result = await hold("--for", "60");
  expect(result).toEqual({ code: EXIT.failed, out: { ok: false, error: "lease-failed", reason: "lease-not-file" } });
  expect(statSync(target).mtimeMs).toBe(old.getTime());
});

test("as root (effective uid 0) the lease is refused before anything is made or opened: touch throws, hold answers exit 2", async () => {
  useEffectiveUidForTests(0);
  let caught: unknown;
  try {
    touchLease(home, Date.now() + 60_000);
  } catch (err) {
    caught = err;
  }
  expect((caught as LeaseError).code).toBe("lease-as-root");
  expect(existsSync(join(home, "state"))).toBe(false);
  gateway(JSON.stringify({ gateway_state: "running" }));
  const result = await hold("--for", "900");
  expect(result).toEqual({ code: EXIT.refused, out: { ok: false, error: "lease-as-root" } });
  expect(existsSync(join(home, "state"))).toBe(false);
  // An existing heartbeat is not opened either: its time stays.
  useEffectiveUidForTests();
  touchLease(home, Date.now());
  const before = mtime();
  useEffectiveUidForTests(0);
  expect((await hold("--for", "900")).out).toEqual({ ok: false, error: "lease-as-root" });
  expect(mtime()).toBe(before);
  // Any other uid takes the lease.
  useEffectiveUidForTests(10001);
  expect((await hold("--for", "60")).code).toBe(EXIT.done);
});

// ── the keeper ──

test("keepLease: renews to now plus its length from its own thread while this one is blocked, and stops on stop", () => {
  touchLease(home, Date.now());
  const past = new Date(Date.now() - 1_000_000);
  utimesSync(heartbeatPath(home), past, past);
  const keeper = keepLease(home, 25, 60_000);
  pauseMs(400);
  expect(mtime()).toBeGreaterThan(Date.now() + 59_000);
  expect(mtime()).toBeLessThanOrEqual(Date.now() + 60_000);
  keeper.stop();
  keeper.stop();
  pauseMs(60);
  utimesSync(heartbeatPath(home), past, past);
  pauseMs(200);
  expect(mtime()).toBe(past.getTime());
});

test("a stopped keeper leaves no lock behind: stopped while its renewal holds the lock, 20 times, and the next touch goes on at once", () => {
  touchLease(home, Date.now());
  const TRIES = 20;
  let left = 0;
  let refused: string | null = null;
  for (let i = 0; i < TRIES; i++) {
    const keeper = keepLease(home, 1, FIRE_LEASE_MS);
    // The lock is there: a renewal is under way.
    const quit = Date.now() + 10_000;
    while (!existsSync(lockPath())) if (Date.now() > quit) throw new Error("no renewal seen");
    keeper.stop();
    pauseMs(20);
    if (!existsSync(lockPath())) continue;
    left++;
    try {
      if (refused === null) touchLease(home, Date.now());
    } catch (err) {
      refused = (err as Error).message;
    }
    rmSync(lockPath(), { force: true });
  }
  expect({ tries: TRIES, left, refused }).toEqual({ tries: TRIES, left: 0, refused: null });
}, 30_000);

test("a stopped keeper leaves no lock behind: the next process takes the lease at once, after each of 10 commands that ended during a renewal", () => {
  const script = `import { existsSync } from "node:fs";
import { FIRE_LEASE_MS, keepLease, leaseLockPath, pauseMs, touchLease } from ${JSON.stringify(LEASE)};
const home = ${JSON.stringify(home)};
touchLease(home, Date.now() + FIRE_LEASE_MS);
const keeper = keepLease(home, 1, FIRE_LEASE_MS);
const quit = Date.now() + 10_000;
while (!existsSync(leaseLockPath(home))) if (Date.now() > quit) process.exit(3);
keeper.stop();
pauseMs(20);
process.exit(0);`;
  for (let command = 1; command <= 10; command++) {
    expect({ command, exit: Bun.spawnSync([process.execPath, "-e", script], { stdout: "ignore", stderr: "ignore" }).exitCode }).toEqual({ command, exit: 0 });
    const lockLeft = existsSync(lockPath());
    let refused: string | null = null;
    try {
      touchLease(home, Date.now());
    } catch (err) {
      refused = (err as Error).message;
    }
    expect({ command, lockLeft, refused }).toEqual({ command, lockLeft: false, refused: null });
  }
}, 30_000);

test("a stopped keeper: stop waits for a renewal that waits for another holder's lock, within its bound, and that lock is kept", () => {
  expect(KEEPER_STOP_WAIT_MS).toBe(3_000);
  touchLease(home, Date.now());
  const past = new Date(Date.now() - 1_000_000);
  utimesSync(heartbeatPath(home), past, past);
  plantLock(`${process.pid} another-holder\n`);
  const keeper = keepLease(home, 1, 60_000);
  pauseMs(500); // the thread is up, its first renewal waiting for the lock
  const started = Date.now();
  keeper.stop();
  const took = Date.now() - started;
  expect(took).toBeGreaterThan(200);
  expect(took).toBeLessThan(KEEPER_STOP_WAIT_MS + 1_000);
  expect(readFileSync(lockPath(), "utf8")).toBe(`${process.pid} another-holder\n`);
  // The wait ran out as any touch's does: nothing set, then or after.
  rmSync(lockPath());
  pauseMs(100);
  expect(mtime()).toBe(past.getTime());
}, 30_000);

test("keepLease: a process killed outright stops touching", async () => {
  touchLease(home, Date.now());
  const past = new Date(Date.now() - 1_000_000);
  utimesSync(heartbeatPath(home), past, past);
  const script = `import { keepLease, pauseMs } from ${JSON.stringify(join(import.meta.dir, "../sleep_lease.ts"))};
keepLease(${JSON.stringify(home)}, 25, 1000);
for (;;) pauseMs(1000);`;
  const child = Bun.spawn([process.execPath, "-e", script], { stdout: "ignore", stderr: "ignore" });
  const pid = child.pid;
  try {
    const deadline = Date.now() + 10_000;
    while (mtime() < past.getTime() + 900_000 && Date.now() < deadline) await Bun.sleep(20);
    expect(mtime()).toBeGreaterThan(past.getTime() + 900_000);
  } finally {
    process.kill(pid, "SIGKILL");
    await child.exited;
  }
  utimesSync(heartbeatPath(home), past, past);
  await Bun.sleep(300);
  expect(mtime()).toBe(past.getTime());
});
