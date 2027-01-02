import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { hostname, tmpdir } from "node:os";

import { DIGEST_CRON_SPECS, reconcileDigestCronJobs } from "../install_index";
import { EXIT, FIRE_WORST_CASE_MS, NEXT_DUE_PAST_MS, QUIESCE_KILL_GRACE_MS, QUIESCE_STEP_TIMEOUT_EXIT, QUIESCE_TURN_FRESH_MS, fireSlotsPath, hermesJobCommand, jobsBusy, nextDue, quiesceCommand, runSleepCommand } from "../sleep";
import { defaultFireContext, pauseRunningJobs } from "../sleep";
import { tryAcquireLock } from "../../skills/index-network/scripts/state-lock";
import { installedJobsPath, jobsLockPath } from "../../skills/index-network/scripts/message-labels";

// spec v8 4.1 (S:206) and the Mox Fly path spec 2.4: quiesce answers busy while work runs, exit 4, and flushes
// nothing then; the caller suspends only on exit 0 with busy false; a failed flush is never exit 0.
// The Python step's own exits are in plugins/av-events/tests/test_quiesce.py.

const keys = ["HERMES_HOME", "HERMES_BIN", "INDEX_API_KEY", "TOKEN_USAGE_AUDIT_CRON", "FAKE_HERMES_NOOP", "AV_SLEEP_MODE", "AV_QUIESCE_PYTHON"];
let saved: Record<string, string | undefined>;
let home: string;
const repo = join(import.meta.dir, "../..");

beforeEach(() => {
  saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  home = mkdtempSync(join(tmpdir(), "av-test-sleep-quiesce-"));
  process.env.HERMES_HOME = home;
  process.env.INDEX_API_KEY = "synthetic-not-an-api-key";
  process.env.TOKEN_USAGE_AUDIT_CRON = "0 9 * * *";
  process.env.AV_SLEEP_MODE = "1";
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
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  for (const key of keys) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
});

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
const reconcile = () => quiet(() => reconcileDigestCronJobs({ ...process.env }, ["bun", "install.ts"]));
const jobs = (): any[] => JSON.parse(readFileSync(join(home, "cron/jobs.json"), "utf8")).jobs;
const save = (j: any[]) => writeFileSync(join(home, "cron/jobs.json"), JSON.stringify({ jobs: j }));
const iso = (ms: number) => new Date(ms).toISOString();
/** A flush step that records it ran and prints a finished line. */
function flushScript(body = "import json\nprint(json.dumps({'backup': 'unchanged', 'events': 'drained', 'sent': 0, 'left': 0, 'timedOut': False}))\n"): string {
  const script = join(home, "flush.py");
  writeFileSync(script, `open(${JSON.stringify(join(home, "flushed"))}, "w").write("1")\n${body}`);
  return script;
}
const flushed = () => existsSync(join(home, "flushed"));
const none = (): string[][] => [];
const defaultSweep: Parameters<typeof quiesceCommand>[4] = (budgetMs) => (process.env.AV_SLEEP_MODE ? pauseRunningJobs(defaultFireContext(home), budgetMs) : null);
const q = (script = flushScript(), sweep: Parameters<typeof quiesceCommand>[4] = defaultSweep, commands: () => string[][] = none) =>
  quiet(() => quiesceCommand(home, "python3", 5, script, sweep, Date.now, commands));
// Only the installer's own jobs are in these homes, so no reminder is due (next_due, below).
const done = { ok: true, busy: false, quiesce: "done", flush: "done", next_due: null };
const busy = (reason: string, extra: Record<string, unknown> = {}) => ({ code: EXIT.busy, out: { ok: false, busy: true, error: "busy", quiesce: "busy", reason, ...extra } });

test("nothing running: the flush runs and quiesce answers done, exit 0", () => {
  expect(reconcile()).toEqual([]);
  expect(q()).toEqual({ code: EXIT.done, out: { ...done, backup: "unchanged", events: "drained", sent: 0, left: 0, timedOut: false } });
  expect(flushed()).toBe(true);
});

test("a live Hermes claim on any job (fire_claim or pending_slot) is busy, exit 4, and nothing is flushed; a claim past its lease is not", () => {
  expect(reconcile()).toEqual([]);
  const rows = jobs();
  const id = rows[0].id;
  rows[0].fire_claim = { at: iso(Date.now() - 1000), by: "another-host:4242" };
  save(rows);
  expect(q()).toEqual(busy("scheduler", { id }));
  expect(flushed()).toBe(false);
  // The scheduler's dispatched, not yet claimed slot.
  rows[0].fire_claim = null;
  rows[0].pending_slot = { scheduled_at: iso(Date.now() - 2000), at: iso(Date.now() - 1000), by: "another-host:4242" };
  save(rows);
  expect(q().out).toMatchObject({ busy: true, reason: "scheduler", id });
  // Not only the overlay's own jobs: an installer's job outside `fire` (a ZZZ runner) running on the ticker.
  rows[0].pending_slot = null;
  save([...rows, { id: "abcdefabcdef", name: "Edge — zzz pairs", enabled: false, fire_claim: { at: iso(Date.now() - 1000), by: "another-host:7" } }]);
  expect(q().out).toMatchObject({ busy: true, reason: "scheduler", id: "abcdefabcdef" });
  // A claim older than Hermes's lease, or its owner a dead pid on this host, is not live (cron/jobs.py _claim_is_live).
  save([...rows, { id: "abcdefabcdef", name: "Edge — zzz pairs", enabled: false, fire_claim: { at: iso(Date.now() - 301_000), by: "another-host:7" } }]);
  expect(q().code).toBe(EXIT.done);
  save([...rows, { id: "abcdefabcdef", name: "Edge — zzz pairs", enabled: false, fire_claim: { at: iso(Date.now() - 1000), by: `${hostname()}:999999` } }]);
  expect(q().code).toBe(EXIT.done);
});

test("a live `fire --slot` run is busy, exit 4; a recorded fire whose process is gone, or past the fire's bound, is not", () => {
  expect(reconcile()).toEqual([]);
  const id = jobs()[0].id;
  const record = (at: number, by: string) => writeFileSync(fireSlotsPath(home), JSON.stringify({ version: 1, jobs: { [id]: { slot: iso(at), at: iso(at), by } } }));
  record(Date.now() - 1000, "another-host:1");
  expect(q()).toEqual(busy("fire", { id }));
  expect(flushed()).toBe(false);
  record(Date.now() - 1000, `${hostname()}:999999`);
  expect(q().code).toBe(EXIT.done);
  record(Date.now() - FIRE_WORST_CASE_MS - 61_000, "another-host:1");
  expect(q().code).toBe(EXIT.done);
});

test("another job command holding the jobs lock is busy (a fire before its run), exit 4; the lock is free again after", () => {
  expect(reconcile()).toEqual([]);
  const lock = tryAcquireLock(jobsLockPath(home))!;
  try {
    expect(q()).toEqual(busy("jobs_lock"));
    expect(flushed()).toBe(false);
    // Sleep mode off (no sweep): the lock is still read.
    delete process.env.AV_SLEEP_MODE;
    expect(q().out).toMatchObject({ busy: true, reason: "jobs_lock" });
  } finally {
    lock.release();
  }
  expect(q().code).toBe(EXIT.done);
  // quiesce leaves no lock behind.
  expect(existsSync(jobsLockPath(home))).toBe(false);
});

test("an unreadable jobs store rules nothing out: busy, exit 4", () => {
  expect(reconcile()).toEqual([]);
  writeFileSync(join(home, "cron/jobs.json"), "{not json");
  expect(q()).toEqual(busy("store_unreadable"));
  delete process.env.AV_SLEEP_MODE;
  expect(q().out).toMatchObject({ busy: true, reason: "store_unreadable" });
  expect(flushed()).toBe(false);
});

test("sleep mode: a fireable job left on the ticker is paused before the flush (repaused); one that cannot be paused is busy, left-running", () => {
  expect(reconcile()).toEqual([]);
  const rows = jobs();
  const evening = rows.find((job) => job.name === "Edge — evening questions");
  Object.assign(evening, { enabled: true, state: "scheduled", paused_at: null, paused_reason: null });
  save(rows);
  expect(q()).toMatchObject({ code: EXIT.done, out: { ...done, repaused: 1 } });
  expect(jobs().find((job) => job.id === evening.id).enabled).toBe(false);
  // A Hermes that says done and saves nothing: the job stays running, so a suspend would leave it on the ticker.
  rmSync(join(home, "flushed"));
  save(rows);
  process.env.FAKE_HERMES_NOOP = "pause";
  expect(q()).toEqual(busy("left_running", { repaused: 0, leftRunning: 1, unconfirmed: 0, notReached: 0 }));
  expect(flushed()).toBe(false);
});

test("sleep mode off (today's boxes): no sweep, no Hermes call; a job running on the ticker is today's normal and not busy", () => {
  delete process.env.AV_SLEEP_MODE;
  expect(reconcile()).toEqual([]);
  const enabled = jobs().filter((job) => job.enabled === true).length;
  expect(enabled).toBeGreaterThan(0);
  const before = readFileSync(join(home, "hermes-calls.jsonl"), "utf8");
  expect(q()).toMatchObject({ code: EXIT.done, out: done });
  expect(readFileSync(join(home, "hermes-calls.jsonl"), "utf8")).toBe(before);
  expect(jobs().filter((job) => job.enabled === true).length).toBe(enabled);
});

test("a job that starts during the flush: busy, exit 4, with the flush's own word", () => {
  expect(reconcile()).toEqual([]);
  const rows = jobs();
  rows[0].fire_claim = { at: iso(Date.now()), by: "another-host:4242" };
  const plant = `import json\nopen(${JSON.stringify(join(home, "cron/jobs.json"))}, "w").write(${JSON.stringify(JSON.stringify({ jobs: rows }))})\nprint(json.dumps({'backup': 'unconfigured', 'events': 'drained', 'sent': 0, 'left': 0, 'timedOut': False}))\n`;
  expect(q(flushScript(plant))).toEqual(busy("scheduler", { id: rows[0].id, flush: "done", backup: "unconfigured", events: "drained", sent: 0, left: 0, timedOut: false }));
  expect(flushed()).toBe(true);
});

test("a check that throws answers busy (check_failed), never done: the sweep, or a process list that cannot be read", () => {
  expect(reconcile()).toEqual([]);
  expect(q(flushScript(), () => { throw new Error("boom"); })).toEqual(busy("check_failed"));
  expect(q(flushScript(), defaultSweep, () => { throw new Error("processes-unreadable"); })).toEqual(busy("check_failed"));
  expect(flushed()).toBe(false);
});

test("ov#652 N1: a process list that cannot be read after the flush is busy (check_failed), with the flush's word", () => {
  expect(reconcile()).toEqual([]);
  let calls = 0;
  const secondThrows = (): string[][] => { if (++calls > 1) throw new Error("processes-unreadable"); return []; };
  expect(q(flushScript(), defaultSweep, secondThrows)).toEqual(busy("check_failed", { flush: "done", backup: "unchanged", events: "drained", sent: 0, left: 0, timedOut: false }));
  expect(flushed()).toBe(true);
});

test("a `hermes ... cron run` or `hermes ... chat` process is busy (process), and the gateway is not", () => {
  expect(reconcile()).toEqual([]);
  const run = [["/usr/bin/python3", "/opt/hermes/hermes_cli/main.py", "cron", "run", "abcdefabcdef"]];
  expect(q(flushScript(), defaultSweep, () => run)).toEqual(busy("process"));
  expect(flushed()).toBe(false);
  expect(q(flushScript(), defaultSweep, () => [["/opt/hermes/venv/bin/hermes", "gateway", "run"], ["bun", "install/sleep.ts", "quiesce"]]).code).toBe(EXIT.done);
  for (const words of [["hermes", "cron", "run", "x"], ["/usr/local/bin/hermes", "--profile", "p", "chat"], ["python3", "-m", "hermes_cli.main", "-q", "cron", "run", "x"], ["hermes", "--hermes-home", "/h", "chat", "-q", "hi"]]) expect(hermesJobCommand(words)).toBe(true);
  for (const words of [["hermes", "gateway", "run"], ["hermes", "cron", "list"], ["hermes"], ["grep", "hermes", "cron", "run"].slice(0, 1), ["vim", "chat"], ["hermes", "cron"]]) expect(hermesJobCommand(words)).toBe(false);
});

test("Hermes's gateway counting a turn in flight, freshly, is busy (turn); a zero, stale or absent count is not", () => {
  expect(reconcile()).toEqual([]);
  const state = join(home, "gateway_state.json");
  writeFileSync(state, JSON.stringify({ active_agents: 1 }));
  expect(q()).toEqual(busy("turn"));
  expect(flushed()).toBe(false);
  writeFileSync(state, JSON.stringify({ active_agents: 0 }));
  expect(q().code).toBe(EXIT.done);
  writeFileSync(state, JSON.stringify({ active_agents: 2 }));
  const old = (Date.now() - QUIESCE_TURN_FRESH_MS - 60_000) / 1000;
  utimesSync(state, old, old);
  expect(q().code).toBe(EXIT.done);
  rmSync(state);
  expect(q().code).toBe(EXIT.done);
});

test("the flush's outcomes: its timeout is exit 0, flush partial (busy false); its failure exit 1, never 0", () => {
  expect(reconcile()).toEqual([]);
  const line = "{'backup': 'unconfigured', 'events': 'left', 'sent': 0, 'left': 2, 'timedOut': True}";
  const exitWith = (code: number, out = line) => flushScript(`import json, os, sys\nsys.stdout.write(json.dumps(${out}) + "\\n")\nsys.stdout.flush()\nos._exit(${code})\n`);
  expect(q(exitWith(QUIESCE_STEP_TIMEOUT_EXIT))).toEqual({ code: EXIT.done, out: { ok: true, busy: false, quiesce: "partial", flush: "partial", backup: "unconfigured", events: "left", sent: 0, left: 2, timedOut: true, next_due: null } });
  const errLine = "{'backup': 'failed', 'events': 'drained', 'sent': 1, 'left': 0, 'timedOut': False}";
  expect(q(exitWith(1, errLine))).toEqual({ code: EXIT.failed, out: { ok: false, busy: false, error: "flush-failed", quiesce: "error", flush: "failed", reason: "step-failed", exit: 1, backup: "failed", events: "drained", sent: 1, left: 0, timedOut: false } });
  // ov#652 S1: an error wins over a timeout. quiesce.py exits 1 for a failed send with events left and its time spent
  // (its own outcome(); plugins/av-events/tests/test_quiesce.py), and that is flush-failed, exit 1, never partial.
  const failedLeft = "{'backup': 'failed', 'events': 'failed', 'sendFailed': True, 'sent': 0, 'left': 2, 'timedOut': True}";
  expect(q(exitWith(1, failedLeft))).toEqual({ code: EXIT.failed, out: { ok: false, busy: false, error: "flush-failed", quiesce: "error", flush: "failed", reason: "step-failed", exit: 1, backup: "failed", events: "failed", sendFailed: true, sent: 0, left: 2, timedOut: true } });
  expect(q(flushScript("print('not json')\n"))).toEqual({ code: EXIT.failed, out: { ok: false, busy: false, error: "flush-failed", quiesce: "error", flush: "failed", reason: "unreadable", exit: 0 } });
  expect(quiet(() => quiesceCommand(home, join(home, "no-python"), 1, flushScript(), defaultSweep, Date.now, none))).toEqual({ code: EXIT.failed, out: { ok: false, busy: false, error: "flush-failed", quiesce: "error", flush: "failed", reason: "no-python" } });
  expect(quiet(() => quiesceCommand(home, "python3", 1, join(home, "absent.py"), defaultSweep, Date.now, none))).toEqual({ code: EXIT.failed, out: { ok: false, busy: false, error: "flush-failed", quiesce: "error", flush: "failed", reason: "no-script" } });
  // The words the control plane reads (box-sleeper.js word(): [a-z][a-z0-9_]{0,40}) need no hyphen.
  for (const word of ["done", "partial", "busy", "error", "scheduler", "fire", "jobs_lock", "store_unreadable", "left_running", "check_failed", "process", "turn"]) expect(word).toMatch(/^[a-z][a-z0-9_]{0,40}$/);
});

test("the step gets the budget left after the checks as --budget, and its JSON line is passed on", () => {
  const script = flushScript("import json, sys\nprint('noise')\nprint(json.dumps({'backup': 'unchanged', 'budget': sys.argv[2]}))\n");
  expect(quiet(() => quiesceCommand(home, "python3", 7, script, defaultSweep, Date.now, none))).toEqual({ code: EXIT.done, out: { ...done, backup: "unchanged", budget: "7" } });
});

test("a Python step that hangs is killed at budget + grace: exit 0, flush partial", () => {
  const script = join(home, "hang.py");
  writeFileSync(script, "import time\ntime.sleep(60)\n");
  const started = Date.now();
  const result = quiet(() => quiesceCommand(home, "python3", 1, script, defaultSweep, Date.now, none));
  const took = Date.now() - started;
  expect(result).toEqual({ code: EXIT.done, out: { ok: true, busy: false, quiesce: "partial", flush: "partial", next_due: null } });
  expect(took).toBeGreaterThanOrEqual(1000);
  expect(took).toBeLessThan(1000 + QUIESCE_KILL_GRACE_MS + 3000);
}, 20_000);

test("the real plugins/av-events/quiesce.py on a box with no events token is inactive: done, exit 0", () => {
  expect(reconcile()).toEqual([]);
  const result = quiet(() => quiesceCommand(home, "python3", 5, undefined, defaultSweep, Date.now, none));
  expect(result.code).toBe(EXIT.done);
  expect(result.out).toMatchObject({ ...done, events: "inactive", backup: "unconfigured", timedOut: false });
}, 30_000);

test("jobsBusy is read-only: no Hermes call, no file left", () => {
  expect(reconcile()).toEqual([]);
  const before = readFileSync(join(home, "hermes-calls.jsonl"), "utf8");
  expect(jobsBusy(home, Date.now(), none)).toBeNull();
  expect(readFileSync(join(home, "hermes-calls.jsonl"), "utf8")).toBe(before);
  expect(existsSync(jobsLockPath(home))).toBe(false);
});

test("the command line: busy is the process's own exit 4 with one JSON line, as the control plane execs it", () => {
  expect(reconcile()).toEqual([]);
  const lock = tryAcquireLock(jobsLockPath(home))!;
  try {
    const run = spawnSync(process.execPath, [join(repo, "install/sleep.ts"), "quiesce"], { env: { ...process.env, HERMES_HOME: home }, encoding: "utf8", timeout: 60_000 });
    expect(run.status).toBe(EXIT.busy);
    expect(run.stdout.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(run.stdout)).toEqual({ ok: false, busy: true, error: "busy", quiesce: "busy", reason: "jobs_lock" });
  } finally {
    lock.release();
  }
}, 60_000);

test("quiesce with an argument is refused, exit 2", async () => {
  expect(await runSleepCommand(["quiesce", "now"], home)).toEqual({ code: EXIT.refused, out: { ok: false, error: "unknown-command" } });
});

test("the real process list (ps here, /proc on a box) sees a running `hermes cron run`", async () => {
  expect(reconcile()).toEqual([]);
  const fake = join(home, "bin", "hermes");
  mkdirSync(dirname(fake), { recursive: true });
  writeFileSync(fake, "#!/bin/sh\nexec sleep 30\n");
  chmodSync(fake, 0o755);
  // A Python stands in for Hermes's entrypoint so the process keeps its arguments (`sleep` would replace them).
  const child = Bun.spawn(["python3", "-c", "import time; time.sleep(30)", fake, "cron", "run", "abcdefabcdef"], { stdout: "ignore", stderr: "ignore" });
  try {
    await Bun.sleep(300);
    expect(jobsBusy(home, Date.now())).toEqual({ reason: "process" });
  } finally {
    child.kill();
    await child.exited;
  }
  expect(jobsBusy(home, Date.now())?.reason === "process" ? "a hermes job runs on this machine" : null).toBeNull();
}, 30_000);

// ── next_due: when the box must be awake again for its member ──

/** A job the agent made for its member, as Hermes stores it. */
const reminder = (id: string, at: number | string, extra: Record<string, unknown> = {}) => ({
  id, name: "Call the dentist", prompt: "Remind me to call the dentist", enabled: true, state: "scheduled", paused_at: null,
  schedule: { kind: "once", run_at: typeof at === "string" ? at : iso(at) }, next_run_at: typeof at === "string" ? at : iso(at), ...extra,
});
const NOW = Date.parse("2027-01-02T09:00:00Z");
const S = NOW / 1000;
const due = (...rows: unknown[]) => {
  mkdirSync(join(home, "cron"), { recursive: true });
  save(rows);
  return nextDue(home, NOW);
};

test("next_due is the earliest next run of the member's jobs, in whole unix seconds, whatever zone it is stored in", () => {
  expect(due(reminder("aaaaaaaaaaaa", NOW + 7200_000), reminder("bbbbbbbbbbbb", NOW + 3600_000), reminder("cccccccccccc", NOW + 9000_000))).toBe(S + 3600);
  // As Python's isoformat() writes it: a zone's offset, and microseconds (the second it falls in, never the one after).
  expect(due(reminder("aaaaaaaaaaaa", "2027-01-02T19:30:00.987654+09:00"))).toBe(Date.parse("2027-01-02T10:30:00Z") / 1000);
  // No zone: the box's local time, as Hermes reads it.
  expect(due(reminder("aaaaaaaaaaaa", "2027-01-02T23:00:00"))).toBe(new Date(2027, 0, 2, 23).getTime() / 1000);
  // A repeating job counts like a one-time one, and the id's or the name's shape decides nothing.
  expect(due({ id: 7, name: null, schedule: { kind: "interval", minutes: 30 }, next_run_at: iso(NOW + 1800_000) })).toBe(S + 1800);
});

test("next_due is null when no counted job is due: none at all, or switched off, paused, finished, past, or with no readable time", () => {
  expect(nextDue(home, NOW)).toBeNull(); // no cron/jobs.json: no jobs, as Hermes reads it
  expect(due()).toBeNull();
  const at = NOW + 3600_000;
  for (const extra of [{ enabled: false }, { state: "paused" }, { paused_at: iso(NOW) }, { state: "completed" }, { state: "error" }, { next_run_at: null }, { next_run_at: undefined },
    { next_run_at: 1798880400 }, { next_run_at: "tomorrow" }, { next_run_at: "5" }, { next_run_at: "2027-13-45T99:00:00+00:00" }]) expect(due(reminder("aaaaaaaaaaaa", at, extra))).toBeNull();
  expect(due(null, "text", 3, [reminder("aaaaaaaaaaaa", at)])).toBeNull();
  // A repeating job in `error` still has runs (Hermes repairs it at its next tick).
  expect(due(reminder("aaaaaaaaaaaa", at, { state: "error", schedule: { kind: "cron", expr: "0 9 * * *" } }))).toBe(S + 3600);
  // One odd row does not hide the others.
  expect(due(null, reminder("aaaaaaaaaaaa", at, { next_run_at: "soon" }), reminder("bbbbbbbbbbbb", at))).toBe(S + 3600);
});

test("next_due counts a run up to 120 s past its time, which Hermes's next tick still takes, and none older", () => {
  expect(NEXT_DUE_PAST_MS).toBe(120_000);
  expect(due(reminder("aaaaaaaaaaaa", NOW))).toBe(S);
  expect(due(reminder("aaaaaaaaaaaa", NOW - 120_000))).toBe(S - 120);
  expect(due(reminder("aaaaaaaaaaaa", NOW - 120_001))).toBeNull();
  expect(due(reminder("aaaaaaaaaaaa", NOW - 120_001), reminder("bbbbbbbbbbbb", NOW + 60_000))).toBe(S + 60);
});

test("next_due leaves out what the installer made: its jobs, its template jobs, its preview, the ZZZ jobs, and any id it recorded", () => {
  const at = NOW + 60_000;
  const names = [...DIGEST_CRON_SPECS.map((spec) => spec.name), "Edge — template: brief", "Edge — template: no-longer-shipped", "Edge — preview", "Edge — zzz pairs", "Edge — zzz event autonomy"];
  for (const name of names) expect(due(reminder("aaaaaaaaaaaa", at, { name }))).toBeNull();
  // Recorded by the installer under another name (renamed since): still the installer's.
  mkdirSync(dirname(installedJobsPath(home)), { recursive: true });
  writeFileSync(installedJobsPath(home), JSON.stringify({ ids: ["aaaaaaaaaaaa"] }));
  expect(due(reminder("aaaaaaaaaaaa", at))).toBeNull();
  expect(due(reminder("aaaaaaaaaaaa", at), reminder("bbbbbbbbbbbb", at + 60_000))).toBe(S + 120);
  // A member's job that only starts like one of the installer's is the member's; so is one on a box whose record is broken.
  expect(due(reminder("bbbbbbbbbbbb", at, { name: "Edge — call the venue" }))).toBe(S + 60);
  writeFileSync(installedJobsPath(home), "{not json");
  expect(due(reminder("bbbbbbbbbbbb", at), reminder("cccccccccccc", NOW, { name: "Edge — zzz event autonomy" }))).toBe(S + 60);
});

test("a job file that cannot be read gives no next_due at all, never null", () => {
  mkdirSync(join(home, "cron"), { recursive: true });
  for (const text of ["{not json", "[]", '{"jobs": {"a": {}}}', '"jobs"']) {
    writeFileSync(join(home, "cron/jobs.json"), text);
    expect(nextDue(home, NOW)).toBeUndefined();
  }
  rmSync(join(home, "cron/jobs.json"));
  mkdirSync(join(home, "cron/jobs.json"));
  expect(nextDue(home, NOW)).toBeUndefined();
});

test("quiesce names the time, done or partial, and only the time: no name, id or text of the job", () => {
  expect(reconcile()).toEqual([]);
  const at = Math.floor(Date.now() / 1000) + 3600;
  save([...jobs(), reminder("abcdefabcdef", at * 1000)]);
  const result = q();
  expect(result).toEqual({ code: EXIT.done, out: { ...done, backup: "unchanged", events: "drained", sent: 0, left: 0, timedOut: false, next_due: at } });
  expect(JSON.stringify(result.out)).not.toMatch(/dentist|abcdefabcdef/i);
  expect(q(flushScript(`import os\nos._exit(${QUIESCE_STEP_TIMEOUT_EXIT})\n`)).out.next_due).toBeUndefined(); // no JSON line: the flush failed, exit 1
  expect(q(flushScript(`import os, sys\nsys.stdout.write("{}\\n")\nsys.stdout.flush()\nos._exit(${QUIESCE_STEP_TIMEOUT_EXIT})\n`)).out).toEqual({ ok: true, busy: false, quiesce: "partial", flush: "partial", next_due: at });
  // Sleep mode off: the same field.
  delete process.env.AV_SLEEP_MODE;
  expect(q().out.next_due).toBe(at);
});

test("next_due is read after the flush: a reminder made, moved or removed meanwhile is what the answer says", () => {
  expect(reconcile()).toEqual([]);
  const at = Math.floor(Date.now() / 1000) + 3600;
  const rows = jobs();
  const plant = (after: unknown[]) => flushScript(`import json\nopen(${JSON.stringify(join(home, "cron/jobs.json"))}, "w").write(${JSON.stringify(JSON.stringify({ jobs: after }))})\nprint("{}")\n`);
  expect(q(plant([...rows, reminder("abcdefabcdef", at * 1000)])).out.next_due).toBe(at);
  expect(q(plant([...rows, reminder("abcdefabcdef", at * 1000 + 60_000)])).out.next_due).toBe(at + 60);
  expect(q(plant(rows)).out.next_due).toBeNull();
});

test("a busy answer and a failed flush carry no next_due", () => {
  expect(reconcile()).toEqual([]);
  save([...jobs(), reminder("abcdefabcdef", Date.now() + 3600_000)]);
  expect(q(flushScript("import sys\nprint('{}')\nsys.exit(1)\n"))).toMatchObject({ code: EXIT.failed, out: { busy: false } });
  expect("next_due" in q(flushScript("import sys\nprint('{}')\nsys.exit(1)\n")).out).toBe(false);
  const lock = tryAcquireLock(jobsLockPath(home))!;
  try {
    expect(q()).toEqual(busy("jobs_lock"));
  } finally {
    lock.release();
  }
});
