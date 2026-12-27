import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";

import { DIGEST_CRON_SPECS, SLEEP_PAUSED_REASON, readSleepPaused, reconcileDigestCronJobs, storedJobEnabled, templateJobName } from "../install_index";
import { EXIT, type JobsContext, jobsLockPath, runJobsCommand } from "../jobs";
import { runPauseJob } from "../../skills/index-network/scripts/pause-job";

// v3 sleep mode (docs/sleep-mode.md): no path the overlay offers may put an Edge job back on Hermes's
// ticker. `jobs.ts set --enabled true` is refused (`sleep-mode`); `jobs.ts add` creates the template
// job paused and lists it for the switch back; a resident's resume (pause-job.ts) clears the hold only.
// Off, each behaves as before.

const keys = ["HERMES_HOME", "HERMES_BIN", "INDEX_API_KEY", "TOKEN_USAGE_AUDIT_CRON", "FAKE_HERMES_PAUSED", "AV_SLEEP_MODE"];
let saved: Record<string, string | undefined>;
let home: string;
let bin: string;
const repo = join(import.meta.dir, "../..");

beforeEach(() => {
  saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  home = mkdtempSync(join(tmpdir(), "av-test-sleep-jobs-"));
  process.env.HERMES_HOME = home;
  process.env.INDEX_API_KEY = "synthetic-not-an-api-key";
  bin = join(home, "hermes");
  writeFileSync(bin, `#!/usr/bin/env bash\nexec "${process.execPath}" "${join(repo, "install/tests/fake_hermes.ts")}" "$@"\n`);
  chmodSync(bin, 0o755);
  process.env.HERMES_BIN = bin;
  writeFileSync(join(home, "config.yaml"), "timezone: Asia/Kolkata\n");
  const files = DIGEST_CRON_SPECS.flatMap((spec) => [spec.promptFile, spec.scriptFile]).filter((file): file is string => Boolean(file));
  for (const file of [...files, "index-network/prompts/ask-questions.md"]) {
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
const byName = (name: string) => jobs().find((job) => job.name === name);
const calls = (): string[][] => readFileSync(join(home, "hermes-calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
const ctx = (): JobsContext => ({
  home,
  hermes: (args) => { execFileSync(bin, args, { stdio: ["ignore", "ignore", "ignore"], env: process.env }); },
  hermesReady: () => true,
  now: new Date(),
});
const jobsCmd = (...argv: string[]) => quiet(() => runJobsCommand(argv, ctx()));
const pauseJob = (...argv: string[]) => quiet(() => runPauseJob([...argv, "--home", home]));

test("set --enabled true: refused under sleep mode before anything changes; off, it resumes as before", () => {
  process.env.AV_SLEEP_MODE = "1";
  expect(reconcile()).toEqual([]);
  const n = calls().length;
  expect(jobsCmd("set", "--job", "evening", "--enabled", "true")).toEqual({ code: EXIT.refused, out: { ok: false, error: "sleep-mode" } });
  expect(calls()).toHaveLength(n);
  expect(storedJobEnabled(byName("Edge — evening questions"))).toBe(false);
  // Pausing is still allowed.
  expect(jobsCmd("set", "--job", "evening", "--enabled", "false").code).toBe(EXIT.done);
  delete process.env.AV_SLEEP_MODE;
  expect(jobsCmd("set", "--job", "evening", "--enabled", "true")).toMatchObject({ code: EXIT.done, out: { ok: true, enabled: true } });
  expect(storedJobEnabled(byName("Edge — evening questions"))).toBe(true);
});

test("add: under sleep mode the template job is created paused, with sleep mode's reason, and listed; off, created running", () => {
  process.env.AV_SLEEP_MODE = "1";
  expect(reconcile()).toEqual([]);
  expect(jobsCmd("add", "--template", "evening-ask", "--schedule", "0 19 * * *")).toMatchObject({ code: EXIT.done, out: { ok: true, result: "created" } });
  const job = byName(templateJobName("evening-ask"));
  expect(storedJobEnabled(job)).toBe(false);
  expect(job.paused_reason).toBe(SLEEP_PAUSED_REASON);
  expect(readSleepPaused(home)).toContain(job.id);

  delete process.env.AV_SLEEP_MODE;
  rmSync(join(home, "cron/jobs.json"));
  rmSync(join(home, "av-events/sleep-paused.json"), { force: true });
  expect(reconcile()).toEqual([]);
  expect(jobsCmd("add", "--template", "evening-ask", "--schedule", "0 19 * * *")).toMatchObject({ code: EXIT.done });
  expect(storedJobEnabled(byName(templateJobName("evening-ask")))).toBe(true);
  expect(existsSync(join(home, "av-events/sleep-paused.json"))).toBe(false);
});

test("add: the jobs lock lost while Hermes creates the job: the list of paused jobs is left as the new holder has it; switched off, the job runs", () => {
  process.env.AV_SLEEP_MODE = "1";
  expect(reconcile()).toEqual([]);
  const list = join(home, "av-events/sleep-paused.json");
  const held = readFileSync(list, "utf8");
  const base = ctx();
  const takeover: JobsContext = { ...base, hermes: (args) => {
    base.hermes(args);
    if (args[1] === "create") writeFileSync(jobsLockPath(home), JSON.stringify({ token: "another-command", pid: 1, at: new Date().toISOString() }));
  } };
  expect(quiet(() => runJobsCommand(["add", "--template", "evening-ask", "--schedule", "0 19 * * *"], takeover)))
    .toMatchObject({ code: EXIT.failed, out: { ok: false, error: "lock-lost", applied: ["create"] } });
  expect(readFileSync(list, "utf8")).toBe(held);
  // The job still carries sleep mode's reason, so the switch back finds it without the list.
  delete process.env.AV_SLEEP_MODE;
  expect(reconcile()).toEqual([]);
  expect(storedJobEnabled(byName(templateJobName("evening-ask")))).toBe(true);
});

test("add: a Hermes that ignores --paused under sleep mode is a named failure", () => {
  process.env.AV_SLEEP_MODE = "1";
  expect(reconcile()).toEqual([]);
  process.env.FAKE_HERMES_PAUSED = "ignore";
  expect(jobsCmd("add", "--template", "evening-ask", "--schedule", "0 19 * * *")).toMatchObject({ code: EXIT.failed, out: { ok: false, error: "sleep-paused-readback-mismatch" } });
});

test("a resident's resume under sleep mode clears the hold only: the job stays paused for the control plane to fire", () => {
  process.env.AV_SLEEP_MODE = "1";
  expect(reconcile()).toEqual([]);
  const id = byName("Edge — evening questions").id;
  expect(pauseJob("pause", "--label", "Evening questions").out.ok).toBe(true);
  const holds = () => JSON.parse(readFileSync(join(home, "av-events/job-holds.json"), "utf8")).holds;
  expect(holds()[id]).toBe("paused");
  const n = calls().length;
  const resumed = pauseJob("resume", "--label", "Evening questions");
  expect(resumed.out).toMatchObject({ ok: true, action: "resume", sleepMode: true });
  expect(holds()[id]).toBe("active"); // a contact-style job holds `active` (pause-job.ts targetWord); fire honours it
  expect(storedJobEnabled(byName("Edge — evening questions"))).toBe(false);
  expect(calls().slice(n).some((a) => a[1] === "resume")).toBe(false);
});

test("a resident's resume with sleep mode off resumes the job on Hermes, as before", () => {
  expect(reconcile()).toEqual([]);
  expect(pauseJob("pause", "--label", "Evening questions").out.ok).toBe(true);
  expect(storedJobEnabled(byName("Edge — evening questions"))).toBe(false);
  const resumed = pauseJob("resume", "--label", "Evening questions");
  expect(resumed.out.ok).toBe(true);
  expect(resumed.out.sleepMode).toBeUndefined();
  expect(storedJobEnabled(byName("Edge — evening questions"))).toBe(true);
});

// Codex integ-overlay S2: under sleep mode every job is already paused on Hermes, so an admin's
// `set --enabled false` changed nothing and was lost: `fire` still ran the job and switching sleep
// mode off resumed it. The disable is now an admin hold, which both honour.
const holdsFile = () => JSON.parse(readFileSync(join(home, "av-events/job-holds.json"), "utf8"));

test("set --enabled false under sleep mode keeps the admin's intent as an admin hold; switching off leaves the job paused (review S2)", () => {
  process.env.AV_SLEEP_MODE = "1";
  expect(reconcile()).toEqual([]);
  const id = byName("Edge — evening questions").id;
  expect(readSleepPaused(home)).toContain(id);
  const n = calls().length;
  expect(jobsCmd("set", "--job", "evening", "--enabled", "false")).toMatchObject({ code: EXIT.done, out: { ok: true, enabled: false, held: true, sleepMode: true, changed: ["hold"] } });
  expect(calls()).toHaveLength(n); // already paused on Hermes: no Hermes call
  expect(holdsFile().holds[id]).toBe("paused");
  expect(holdsFile().by[id]).toBe("admin");
  // Again: nothing more to write.
  expect(jobsCmd("set", "--job", "evening", "--enabled", "false")).toMatchObject({ code: EXIT.done, out: { held: true, changed: [] } });

  delete process.env.AV_SLEEP_MODE;
  expect(reconcile()).toEqual([]);
  expect(storedJobEnabled(byName("Edge — evening questions"))).toBe(false);
  expect(storedJobEnabled(byName("Edge — memory signal sync"))).toBe(true);
  expect(readSleepPaused(home)).not.toContain(id);
});

test("set --enabled false under sleep mode with the holds file unreadable: refused as a failure, nothing written", () => {
  process.env.AV_SLEEP_MODE = "1";
  expect(reconcile()).toEqual([]);
  mkdirSync(join(home, "av-events"), { recursive: true });
  writeFileSync(join(home, "av-events/job-holds.json"), "{broken");
  expect(jobsCmd("set", "--job", "evening", "--enabled", "false")).toMatchObject({ code: EXIT.failed, out: { ok: false, error: "holds-unreadable", applied: [] } });
  expect(readFileSync(join(home, "av-events/job-holds.json"), "utf8")).toBe("{broken");
});

test("set --enabled false with sleep mode off pauses on Hermes and writes no hold, as before", () => {
  expect(reconcile()).toEqual([]);
  const out = jobsCmd("set", "--job", "evening", "--enabled", "false");
  expect(out).toMatchObject({ code: EXIT.done, out: { ok: true, enabled: false, changed: ["enabled"] } });
  expect(out.out.held).toBeUndefined();
  expect(existsSync(join(home, "av-events/job-holds.json"))).toBe(false);
  expect(storedJobEnabled(byName("Edge — evening questions"))).toBe(false);
});

for (const by of ["resident", "desired"] as const) {
  test(`set --enabled false under sleep mode over a pause placed by ${by} makes the hold the admin's: the agent's resume is refused`, () => {
    process.env.AV_SLEEP_MODE = "1";
    expect(reconcile()).toEqual([]);
    const id = byName("Edge — evening questions").id;
    if (by === "resident") expect(pauseJob("pause", "--label", "Evening questions").out.ok).toBe(true);
    else {
      mkdirSync(join(home, "av-events"), { recursive: true });
      writeFileSync(join(home, "av-events/job-holds.json"), JSON.stringify({ version: 1, holds: { [id]: "paused" }, at: { [id]: "2026-12-01T00:00:00.000Z" }, by: { [id]: by } }));
    }
    expect(holdsFile().by[id]).toBe(by);
    const n = calls().length;
    expect(jobsCmd("set", "--job", "evening", "--enabled", "false")).toMatchObject({ code: EXIT.done, out: { ok: true, enabled: false, held: true, changed: ["hold"] } });
    const after = holdsFile();
    expect(after).toMatchObject({ holds: { [id]: "paused" }, by: { [id]: "admin" } });
    expect(pauseJob("resume", "--label", "Evening questions")).toMatchObject({ code: EXIT.refused, out: { ok: false, error: "held-by-admin" } });
    expect(holdsFile()).toEqual(after);
    expect(calls().slice(n).some((a) => a[1] === "resume")).toBe(false);
    expect(storedJobEnabled(byName("Edge — evening questions"))).toBe(false);
  });
}

test("set --enabled false under sleep mode leaves an admin's own pause as it is, also one that names nobody", () => {
  process.env.AV_SLEEP_MODE = "1";
  expect(reconcile()).toEqual([]);
  const id = byName("Edge — evening questions").id;
  mkdirSync(join(home, "av-events"), { recursive: true });
  for (const by of [{ [id]: "admin" }, {}]) {
    const text = JSON.stringify({ version: 1, holds: { [id]: "paused" }, at: { [id]: "2026-12-01T00:00:00.000Z" }, by });
    writeFileSync(join(home, "av-events/job-holds.json"), text);
    expect(jobsCmd("set", "--job", "evening", "--enabled", "false")).toMatchObject({ code: EXIT.done, out: { held: true, changed: [] } });
    expect(readFileSync(join(home, "av-events/job-holds.json"), "utf8")).toBe(text);
  }
});

/** `set --enabled false` with a new time and window for the evening questions. */
const OFF_AND_MOVE = ["set", "--job", "evening", "--schedule", "15 20 * * *", "--window", "19:00-21:00", "--enabled", "false"];
const EVENING_ROW = () => byName("Edge — evening questions");
const settingsPath = () => join(home, "av-events/job-settings.json");

test("set --enabled false with a new time and window under sleep mode, the holds file unreadable: nothing changed, no Hermes edit", () => {
  process.env.AV_SLEEP_MODE = "1";
  expect(reconcile()).toEqual([]);
  mkdirSync(join(home, "av-events"), { recursive: true });
  writeFileSync(join(home, "av-events/job-holds.json"), "{broken");
  const row = EVENING_ROW();
  const n = calls().length;
  expect(jobsCmd(...OFF_AND_MOVE)).toEqual({ code: EXIT.failed, out: { ok: false, error: "holds-unreadable", applied: [] } });
  expect(EVENING_ROW()).toEqual(row);
  expect(existsSync(settingsPath())).toBe(false);
  expect(readFileSync(join(home, "av-events/job-holds.json"), "utf8")).toBe("{broken");
  expect(calls().slice(n).filter((a) => a[0] === "cron")).toEqual([]);
});

test("set --enabled false with a new time and window under sleep mode, the hold not writable: nothing changed", () => {
  process.env.AV_SLEEP_MODE = "1";
  expect(reconcile()).toEqual([]);
  // A folder that holds something at the holds file's place appears as the hold is written: the rename fails.
  const path = join(home, "av-events/job-holds.json");
  const row = EVENING_ROW();
  const now = new Date();
  now.toISOString = () => { mkdirSync(join(path, "x"), { recursive: true }); return "2026-12-01T00:00:00.000Z"; };
  expect(quiet(() => runJobsCommand(OFF_AND_MOVE, { ...ctx(), now }))).toEqual({ code: EXIT.failed, out: { ok: false, error: "hold-write-failed", applied: [] } });
  expect(EVENING_ROW()).toEqual(row);
  expect(existsSync(settingsPath())).toBe(false);
});

test("set --enabled false with a new time and window under sleep mode: the hold first, then the time and the window", () => {
  process.env.AV_SLEEP_MODE = "1";
  expect(reconcile()).toEqual([]);
  const id = EVENING_ROW().id;
  expect(jobsCmd(...OFF_AND_MOVE)).toMatchObject({ code: EXIT.done, out: { ok: true, enabled: false, held: true, schedule: "15 20 * * *", window: "19:00-21:00", changed: ["hold", "schedule", "settings"] } });
  expect(holdsFile()).toMatchObject({ holds: { [id]: "paused" }, by: { [id]: "admin" } });
  expect(storedJobEnabled(EVENING_ROW())).toBe(false);
});

test("a Hermes that refuses the new time leaves the job off, and the reply says what was applied", () => {
  process.env.AV_SLEEP_MODE = "1";
  expect(reconcile()).toEqual([]);
  const id = EVENING_ROW().id;
  process.env.FAKE_HERMES_FAIL = "edit";
  try {
    expect(jobsCmd(...OFF_AND_MOVE)).toMatchObject({ code: EXIT.failed, out: { ok: false, error: "hermes-failed", step: "schedule", applied: ["hold"] } });
  } finally {
    delete process.env.FAKE_HERMES_FAIL;
  }
  expect(holdsFile().by[id]).toBe("admin");
  expect(existsSync(settingsPath())).toBe(false);
});

test("a time outside the job's window is refused before the hold: nothing changed", () => {
  process.env.AV_SLEEP_MODE = "1";
  expect(reconcile()).toEqual([]);
  expect(jobsCmd("set", "--job", "evening", "--schedule", "15 9 * * *", "--window", "19:00-21:00", "--enabled", "false")).toMatchObject({ code: EXIT.refused, out: { ok: false, error: "schedule-outside-window" } });
  expect(existsSync(join(home, "av-events/job-holds.json"))).toBe(false);
  expect(existsSync(settingsPath())).toBe(false);
});
