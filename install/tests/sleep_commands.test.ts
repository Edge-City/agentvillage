import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

import { EXIT, KNOWLEDGE_STALE_MS, QUIESCE_KILL_GRACE_MS, quiesceCommand, runSleepCommand, staleWake } from "../sleep";

// install/sleep.ts, the control plane's commands on a sleeping box (docs/sleep-mode.md).
// The community pack arguments of `wake` are in sleep_wake_pack.test.ts. Since them, the
// staleness rule below (staleWake) is `wake` with sleep mode OFF; under sleep mode a bare
// wake syncs nothing.

const keys = ["HERMES_HOME", "AV_SLEEP_MODE"];
let saved: Record<string, string | undefined>;
let home: string;

beforeEach(() => {
  saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  home = mkdtempSync(join(tmpdir(), "av-test-sleep-commands-"));
  process.env.HERMES_HOME = home;
  process.env.AV_SLEEP_MODE = "1";
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  for (const key of keys) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
});

test("an unknown command is refused, exit 2; wake with an argument it does not know syncs nothing and still exits 0", async () => {
  expect(await runSleepCommand(["nope"], home)).toEqual({ code: EXIT.refused, out: { ok: false, error: "unknown-command" } });
  expect(await runSleepCommand(["wake", "now"], home)).toEqual({ code: EXIT.done, out: { ok: true, knowledgeSync: "refused", reason: "unknown-argument", pack: { status: "invalid", code: "unknown-argument", sha: null } } });
  expect(existsSync(join(home, "av-events/knowledge/sync.jsonl"))).toBe(false);
  expect((await runSleepCommand([], home)).code).toBe(EXIT.refused);
});

// ── wake ──

function stamp(ageMs: number): void {
  const log = join(home, "av-events", "knowledge", "sync.jsonl");
  mkdirSync(dirname(log), { recursive: true });
  writeFileSync(log, "{}\n");
  const at = (Date.now() - ageMs) / 1000;
  utimesSync(log, at, at);
}

test("wake, sleep mode off: the knowledge sync runs when it never ran or its last run is 30 minutes old, not when fresh", async () => {
  let ran = 0;
  const sync = async () => { ran++; return { status: "unchanged", reason: "etag", files: 0, bytes: 0, sha256: null, fetched_at: "" } as const; };
  expect((await staleWake(home, new Date(), sync)).out).toEqual({ ok: true, knowledgeSync: "unchanged", reason: "etag" });
  stamp(KNOWLEDGE_STALE_MS - 60_000);
  expect((await staleWake(home, new Date(), sync)).out).toMatchObject({ ok: true, knowledgeSync: "fresh" });
  stamp(KNOWLEDGE_STALE_MS + 1_000);
  await staleWake(home, new Date(), sync);
  stamp(-3_600_000); // a clock set back after a resume: a future stamp is not fresh
  await staleWake(home, new Date(), sync);
  expect(ran).toBe(3);
});

test("wake, sleep mode off: the copy's own checked_at counts as a run", async () => {
  let ran = 0;
  const sync = async () => { ran++; return { status: "unchanged", reason: "etag", files: 0, bytes: 0, sha256: null, fetched_at: "" } as const; };
  mkdirSync(join(home, "knowledge", "edge-india"), { recursive: true });
  writeFileSync(join(home, "knowledge", "edge-india", "_sync.json"), JSON.stringify({ checked_at: new Date(Date.now() - 60_000).toISOString() }));
  expect((await staleWake(home, new Date(), sync)).out).toMatchObject({ knowledgeSync: "fresh" });
  expect(ran).toBe(0);
});

test("wake, sleep mode off: a sync that throws is reported, exit 0", async () => {
  const result = await staleWake(home, new Date(), async () => { throw new Error("x"); });
  expect(result).toEqual({ code: 0, out: { ok: true, knowledgeSync: "failed", reason: "error" } });
});

test("wake, sleep mode off: the real sync, switched off by an empty KNOWLEDGE_SNAPSHOT_URL in .env, logs its run and the next wake is fresh", async () => {
  delete process.env.AV_SLEEP_MODE;
  writeFileSync(join(home, ".env"), "KNOWLEDGE_SNAPSHOT_URL=\n");
  expect((await runSleepCommand(["wake"], home)).out).toMatchObject({ ok: true, knowledgeSync: "unconfigured" });
  expect(existsSync(join(home, "av-events/knowledge/sync.jsonl"))).toBe(true);
  expect((await runSleepCommand(["wake"], home)).out).toMatchObject({ knowledgeSync: "fresh" });
});

test("the command line: one JSON line on stdout, exit 0", () => {
  writeFileSync(join(home, ".env"), "KNOWLEDGE_SNAPSHOT_URL=\n");
  const run = Bun.spawnSync([process.execPath, join(import.meta.dir, "..", "sleep.ts"), "wake"], { env: { ...process.env, HERMES_HOME: home } });
  expect(run.exitCode).toBe(0);
  const lines = run.stdout.toString().trim().split("\n");
  expect(lines).toHaveLength(1);
  // Under sleep mode (this file's default) a bare wake syncs nothing.
  expect(JSON.parse(lines[0]!)).toEqual({ ok: true, knowledgeSync: "no-pack", pack: { status: "none", sha: null } });
  const off = Bun.spawnSync([process.execPath, join(import.meta.dir, "..", "sleep.ts"), "wake"], { env: { ...process.env, HERMES_HOME: home, AV_SLEEP_MODE: "" } });
  expect(off.exitCode).toBe(0);
  expect(off.stdout.toString().trim().split("\n")).toHaveLength(1);
  expect(JSON.parse(off.stdout.toString())).toEqual({ ok: true, knowledgeSync: "unconfigured", reason: "unset" });
});

// ── quiesce (the wrapper; plugins/av-events/tests/test_quiesce.py tests the Python step) ──

test("quiesce: a Python step that hangs is killed at budget + grace and reported, exit 0", () => {
  const script = join(home, "hang.py");
  writeFileSync(script, "import time\ntime.sleep(60)\n");
  const started = Date.now();
  const result = quiesceCommand(home, "python3", 1, script);
  const took = Date.now() - started;
  expect(result).toEqual({ code: 0, out: { ok: true, quiesce: "timeout" } });
  expect(took).toBeGreaterThanOrEqual(1000);
  expect(took).toBeLessThan(1000 + QUIESCE_KILL_GRACE_MS + 3000);
}, 20_000);

test("quiesce: the step's JSON line is passed on; no Python or no script is reported, exit 0", () => {
  const script = join(home, "ok.py");
  writeFileSync(script, "import json, sys\nprint('noise')\nprint(json.dumps({'backup': 'unchanged', 'budget': sys.argv[2]}))\n");
  expect(quiesceCommand(home, "python3", 7, script)).toEqual({ code: 0, out: { ok: true, quiesce: "done", backup: "unchanged", budget: "7" } });
  expect(quiesceCommand(home, join(home, "no-python"), 1, script).out).toEqual({ ok: true, quiesce: "no-python" });
  expect(quiesceCommand(home, "python3", 1, join(home, "absent.py")).out).toEqual({ ok: true, quiesce: "no-script" });
});

test("quiesce: the real plugins/av-events/quiesce.py on a box with no events token is inactive, exit 0", () => {
  const result = quiesceCommand(home, "python3", 5);
  expect(result.code).toBe(0);
  expect(result.out).toMatchObject({ ok: true, quiesce: "done", events: "inactive", backup: "unconfigured", timedOut: false });
}, 30_000);
