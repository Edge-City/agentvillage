import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { DIGEST_CRON_SPECS, KNOWLEDGE_SYNC_JOB, reconcileDigestCronJobs, storedJobEnabled, templateJobName } from "../install_index";
import { SLEEP_PAUSED_REASON, readSleepPaused, recordSleepPaused, resumeSleepPaused } from "../install_index";

// v3 sleep mode (AV_SLEEP_MODE): no Edge job may run on Hermes's ticker, which would fire it while
// the box is awake for a message and catch up missed slots at every wake. The knowledge sync is not
// installed at all (`bun install/sleep.ts wake` runs it when stale); every other job is installed,
// and kept, paused, for the control plane to fire (`bun install/sleep.ts fire`). Off, nothing changes.

const keys = ["HERMES_HOME", "HERMES_BIN", "INDEX_API_KEY", "TOKEN_USAGE_AUDIT_CRON", "FAKE_HERMES_FAIL", "FAKE_HERMES_NOOP", "FAKE_HERMES_PAUSED", "PENDING_ALERT_ENABLED", "AV_SLEEP_MODE"];
let saved: Record<string, string | undefined>;
let home: string;
const repo = join(import.meta.dir, "../..");

beforeEach(() => {
  saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  home = mkdtempSync(join(tmpdir(), "av-test-sleep-reconcile-"));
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
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  for (const key of keys) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
});

function reconcile(): string[] {
  const log = console.log, warn = console.warn;
  console.log = console.warn = () => {};
  try {
    return reconcileDigestCronJobs({ ...process.env }, ["bun", "install.ts"]);
  } finally {
    console.log = log;
    console.warn = warn;
  }
}
function jobs(): any[] { return JSON.parse(readFileSync(join(home, "cron/jobs.json"), "utf8")).jobs; }
function save(j: any[]): void { writeFileSync(join(home, "cron/jobs.json"), JSON.stringify({ jobs: j })); }
function calls(): string[][] { return readFileSync(join(home, "hermes-calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)); }

test("off (the default): the knowledge sync and the uncovered jobs are created running, as today", () => {
  expect(reconcile()).toEqual([]);
  expect(jobs().find((job) => job.name === KNOWLEDGE_SYNC_JOB)?.enabled).toBe(true);
  expect(jobs().find((job) => job.name === "Edge — evening questions")?.enabled).toBe(true);
  expect(calls().flat()).not.toContain(SLEEP_PAUSED_REASON);
});

test("on, fresh box: no knowledge sync job, every other job created paused in its one write", () => {
  process.env.AV_SLEEP_MODE = "1";
  expect(reconcile()).toEqual([]);
  const all = jobs();
  expect(all.some((job) => job.name === KNOWLEDGE_SYNC_JOB)).toBe(false);
  expect(all).toHaveLength(DIGEST_CRON_SPECS.length - 1);
  for (const job of all) expect(storedJobEnabled(job)).toBe(false);
  for (const args of calls().filter((a) => a[1] === "create")) expect(args).toContain("--paused");
  // Covered jobs keep their post-village reason; the others carry sleep mode's.
  expect(all.find((job) => job.name === "Edge — evening questions").paused_reason).toBe(SLEEP_PAUSED_REASON);
  expect(all.find((job) => job.name === "Edge — daily digest").paused_reason).toBe("Post-village operator opt-in required");
  expect(calls().some((a) => a[1] === "resume")).toBe(false);
});

test("on, read from $HERMES_HOME/.env as the control plane writes it", () => {
  writeFileSync(join(home, ".env"), "AV_SLEEP_MODE=true\n");
  expect(reconcile()).toEqual([]);
  expect(jobs().some((job) => job.name === KNOWLEDGE_SYNC_JOB)).toBe(false);
  for (const job of jobs()) expect(storedJobEnabled(job)).toBe(false);
});

test("on, a box installed awake: running jobs are paused in place (ids and schedules kept), the knowledge sync removed", () => {
  expect(reconcile()).toEqual([]);
  const before = jobs();
  const template = { id: "f11111111111", name: templateJobName("brief"), enabled: true, state: "scheduled", schedule: { kind: "cron", expr: "5 7 * * *" }, prompt: "x" };
  save([...before, template]);
  process.env.AV_SLEEP_MODE = "on";
  expect(reconcile()).toEqual([]);
  const after = jobs();
  expect(after.some((job) => job.name === KNOWLEDGE_SYNC_JOB)).toBe(false);
  for (const job of after) expect(storedJobEnabled(job)).toBe(false);
  for (const job of before.filter((j) => j.name !== KNOWLEDGE_SYNC_JOB)) {
    const now = after.find((entry) => entry.id === job.id);
    expect(now?.schedule).toEqual(job.schedule);
  }
  expect(after.find((job) => job.id === template.id)?.schedule).toEqual(template.schedule);
  expect(calls().filter((a) => a[1] === "remove").map((a) => a[2])).toEqual([before.find((j) => j.name === KNOWLEDGE_SYNC_JOB).id]);
  // A second roll changes nothing.
  const bytes = readFileSync(join(home, "cron/jobs.json"), "utf8");
  expect(reconcile()).toEqual([]);
  expect(readFileSync(join(home, "cron/jobs.json"), "utf8")).toBe(bytes);
});

test("on, PENDING_ALERT_ENABLED=true never resumes the pending alert", () => {
  process.env.AV_SLEEP_MODE = "1";
  process.env.PENDING_ALERT_ENABLED = "true";
  expect(reconcile()).toEqual([]);
  expect(reconcile()).toEqual([]);
  expect(storedJobEnabled(jobs().find((job) => job.name === "Edge — pending opportunity"))).toBe(false);
  expect(calls().some((a) => a[1] === "resume")).toBe(false);
});

test("on, a pause that does not read back is a named failure and the job is not removed", () => {
  expect(reconcile()).toEqual([]);
  process.env.AV_SLEEP_MODE = "1";
  process.env.FAKE_HERMES_NOOP = "pause";
  const failed = reconcile();
  expect(failed).toContain("Edge — evening questions");
  expect(failed).toContain("Edge — memory signal sync");
  expect(calls().filter((a) => a[1] === "remove")).toHaveLength(1); // the knowledge sync only
});

test("on, a Hermes that ignores --paused: the new job is paused right after, or named failed", () => {
  process.env.AV_SLEEP_MODE = "1";
  process.env.FAKE_HERMES_PAUSED = "ignore";
  const failed = reconcile();
  const uncovered = jobs().filter((job) => ["Edge — evening questions", "Edge — memory signal sync", "Edge — token usage audit"].includes(job.name));
  expect(uncovered).toHaveLength(3);
  for (const job of uncovered) expect(storedJobEnabled(job)).toBe(false);
  for (const job of uncovered) expect(failed).not.toContain(job.name);
  process.env.FAKE_HERMES_NOOP = "pause";
  rmSync(join(home, "cron/jobs.json"));
  const again = reconcile();
  expect(again).toContain("Edge — evening questions");
});

// ── switching sleep mode off again (review S5) ──

test("on: the jobs sleep mode pauses that would run without it are listed (not the covered ones, not the pending alert)", () => {
  process.env.AV_SLEEP_MODE = "1";
  expect(reconcile()).toEqual([]);
  const listed = readSleepPaused(home).map((id) => jobs().find((job) => job.id === id)?.name).sort();
  expect(listed).toEqual(["Edge — evening questions", "Edge — memory signal sync", "Edge — token usage audit"]);
});

test("off again: the listed jobs are resumed (read back, a passed slot re-anchored); a held one, covered ones and the pending alert stay paused; the list goes", () => {
  expect(reconcile()).toEqual([]);
  const template = { id: "f11111111111", name: templateJobName("evening-ask"), enabled: true, state: "scheduled", schedule: { kind: "cron", expr: "5 19 * * *" }, prompt: "x" };
  save([...jobs(), template]);
  process.env.AV_SLEEP_MODE = "1";
  expect(reconcile()).toEqual([]);
  for (const job of jobs()) expect(storedJobEnabled(job)).toBe(false);
  expect(readSleepPaused(home)).toContain(template.id);
  const memory = jobs().find((job) => job.name === "Edge — memory signal sync");
  mkdirSync(join(home, "av-events"), { recursive: true });
  writeFileSync(join(home, "av-events/job-holds.json"), JSON.stringify({ version: 1, holds: { [memory.id]: "paused" } }));
  // A slot passed while paused: the evening job's stored next run is in the past.
  const all = jobs();
  all.find((job) => job.name === "Edge — evening questions").next_run_at = new Date(Date.now() - 3_600_000).toISOString();
  save(all);

  delete process.env.AV_SLEEP_MODE;
  expect(reconcile()).toEqual([]);
  const now = jobs();
  const enabled = (name: string) => storedJobEnabled(now.find((job) => job.name === name));
  expect(enabled("Edge — evening questions")).toBe(true);
  expect(enabled("Edge — token usage audit")).toBe(true);
  expect(enabled(template.name)).toBe(true);
  expect(enabled("Edge — memory signal sync")).toBe(false);
  expect(enabled("Edge — daily digest")).toBe(false);
  expect(enabled("Edge — pending opportunity")).toBe(false);
  expect(enabled(KNOWLEDGE_SYNC_JOB)).toBe(true);
  expect(Date.parse(now.find((job) => job.name === "Edge — evening questions").next_run_at)).toBeGreaterThan(Date.now());
  expect(existsSync(join(home, "av-events/sleep-paused.json"))).toBe(false);
  // Nothing more on the next roll.
  const n = calls().length;
  expect(reconcile()).toEqual([]);
  expect(calls().slice(n).some((a) => a[1] === "resume")).toBe(false);
});

test("off again: a resume that does not read back keeps the job listed and named failed", () => {
  process.env.AV_SLEEP_MODE = "1";
  expect(reconcile()).toEqual([]);
  delete process.env.AV_SLEEP_MODE;
  process.env.FAKE_HERMES_NOOP = "resume";
  const failed = reconcile();
  expect(failed).toContain("Edge — evening questions");
  expect(readSleepPaused(home)).toContain(jobs().find((job) => job.name === "Edge — evening questions").id);
});

// Codex integ-overlay S3: a resume Hermes saved, then a failed re-anchor, left the job running with its
// passed slot due, while the warning said it stayed paused; the next roll then dropped it from the list
// without re-anchoring. Here the job is one record in memory; `hermes` applies each call to it.
function switchOff(job: Record<string, unknown>, fail: Partial<Record<"resume" | "edit" | "pause", true>>): { failed: string[]; calls: string[] } {
  const failed: string[] = [];
  const seen: string[] = [];
  const hermes = (args: string[]) => {
    const step = args[1] as "resume" | "edit" | "pause";
    seen.push(step);
    if (step === "resume") Object.assign(job, { enabled: true, state: "scheduled", paused_at: null });
    if (step === "pause" && !fail.pause) Object.assign(job, { enabled: false, state: "paused", paused_at: "2026-12-01T00:00:00Z" });
    if (step === "edit" && !fail.edit) job.next_run_at = new Date(Date.now() + 3_600_000).toISOString();
    if (fail[step]) throw new Error(`synthetic ${step} failure`);
  };
  const log = console.log, warn = console.warn;
  console.log = console.warn = () => {};
  try {
    resumeSleepPaused(home, hermes, () => [job as any], failed);
  } finally {
    console.log = log;
    console.warn = warn;
  }
  return { failed, calls: seen };
}
const overdue = () => ({ id: "f22222222222", name: "Edge — evening questions", enabled: false, state: "paused", paused_at: "2026-12-01T00:00:00Z", next_run_at: "2026-01-01T00:00:00Z", schedule: { kind: "cron", expr: "0 19 * * *" } });

test("off again (review S3): a re-anchor that fails after the resume pauses the job back, keeps it listed, and the next roll finishes it", () => {
  const job: Record<string, unknown> = overdue();
  recordSleepPaused(home, [job.id as string]);
  const first = switchOff(job, { edit: true });
  expect(first.calls).toEqual(["resume", "edit", "pause"]);
  expect(first.failed).toEqual(["Edge — evening questions"]);
  expect(storedJobEnabled(job)).toBe(false);
  expect(readSleepPaused(home)).toEqual([job.id as string]);
  const second = switchOff(job, {});
  expect(second.calls).toEqual(["resume", "edit"]);
  expect(second.failed).toEqual([]);
  expect(storedJobEnabled(job)).toBe(true);
  expect(Date.parse(job.next_run_at as string)).toBeGreaterThan(Date.now());
  expect(readSleepPaused(home)).toEqual([]);
});

test("off again (review S3): a job left running (its pause back failed too) is re-anchored at the next roll, not dropped with its slot due", () => {
  const job: Record<string, unknown> = overdue();
  recordSleepPaused(home, [job.id as string]);
  const first = switchOff(job, { edit: true, pause: true });
  expect(first.failed).toEqual(["Edge — evening questions"]);
  expect(storedJobEnabled(job)).toBe(true);
  expect(readSleepPaused(home)).toEqual([job.id as string]);
  const second = switchOff(job, {});
  expect(second.calls).toEqual(["edit"]);
  expect(Date.parse(job.next_run_at as string)).toBeGreaterThan(Date.now());
  expect(readSleepPaused(home)).toEqual([]);
});

test("off again: unreadable jobs keep the whole list, with no Hermes call", () => {
  const job: Record<string, unknown> = overdue();
  recordSleepPaused(home, [job.id as string]);
  mkdirSync(join(home, "cron"), { recursive: true });
  writeFileSync(join(home, "cron/jobs.json"), "{broken");
  const result = switchOff(job, {});
  expect(result.calls).toEqual([]);
  expect(result.failed).toEqual(["sleep-paused jobs"]);
  expect(readSleepPaused(home)).toEqual([job.id as string]);
});
