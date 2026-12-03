/**
 * The keep-awake lease (install/sleep_lease.ts) and `bun install/sleep.ts hold --for <s>` (docs/sleep-mode.md, "The
 * keep-awake lease"): touch Hermes's dashboard heartbeat, then read the gateway's state; `draining` answers exit 4.
 * `fire`'s use of the lease is in sleep_fire_lease.test.ts.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import * as leaseModule from "../sleep_lease";
import { EXIT, runSleepCommand } from "../sleep";
import {
  FIRE_LEASE_MS,
  GATEWAY_STATE_FILE,
  GATEWAY_STATE_RETRY_MS,
  HEARTBEAT_REL,
  LEASE_TOUCH_MS,
  LeaseError,
  heartbeatPath,
  keepLease,
  pauseMs,
  readDraining,
  touchLease,
  useEffectiveUidForTests,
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

test("hold on a draining box: exit 4 with exactly the draining line, and the touch stays", async () => {
  gateway(JSON.stringify({ pid: 7, gateway_state: "draining", active_agents: 0 }));
  const before = Date.now();
  const result = await hold("--for", "60");
  expect(result.code).toBe(EXIT.busy);
  expect(JSON.stringify(result.out)).toBe('{"ok":false,"busy":true,"reason":"draining"}');
  expect(mtime()).toBeGreaterThanOrEqual(before + 60_000 - 5);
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
