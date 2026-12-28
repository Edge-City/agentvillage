import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { DIGEST_CRON_SPECS, KNOWLEDGE_SYNC_JOB, reconcileDigestCronJobs, storedJobEnabled, templateJobName } from "../install_index";
import { SLEEP_PAUSED_REASON, readSleepPaused, recordSleepPaused, resumeSleepPaused } from "../install_index";

// v3 sleep mode (AV_SLEEP_MODE): no Edge job may run on Hermes's ticker, which would fire it while
// the box is awake for a message and catch up missed slots at every wake. The knowledge sync is not
// installed at all (`bun install/sleep.ts wake` syncs only the pack the control plane names); every other job is installed,
// and kept, paused, for the control plane to fire (`bun install/sleep.ts fire`). Off, nothing changes.

const keys = ["HERMES_HOME", "HERMES_BIN", "INDEX_API_KEY", "TOKEN_USAGE_AUDIT_CRON", "FAKE_HERMES_FAIL", "FAKE_HERMES_NOOP", "FAKE_HERMES_PAUSED", "FAKE_HERMES_FAIL_AFTER", "FAKE_HERMES_HANG", "FAKE_HERMES_HANG_AFTER", "FAKE_HERMES_HANG_NTH", "PENDING_ALERT_ENABLED", "AV_SLEEP_MODE"];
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

test("on, two jobs of one name: each running one is listed and paused, one a member paused stays paused and unlisted; off again, only the listed run", () => {
  expect(reconcile()).toEqual([]);
  const evening = jobs().find((job) => job.name === "Edge — evening questions");
  const running = { ...evening, id: "f33333333333", schedule: { kind: "cron", expr: "5 21 * * *" } };
  const paused = { ...evening, id: "f44444444444", enabled: false, state: "paused", paused_at: "2026-12-01T00:00:00Z", paused_reason: null };
  save([...jobs(), running, paused]);
  process.env.AV_SLEEP_MODE = "1";
  expect(reconcile()).toEqual([]);
  for (const job of jobs()) expect(storedJobEnabled(job)).toBe(false);
  expect(readSleepPaused(home)).toEqual(expect.arrayContaining([evening.id, running.id]));
  expect(readSleepPaused(home)).not.toContain(paused.id);

  delete process.env.AV_SLEEP_MODE;
  expect(reconcile()).toEqual([]);
  expect([evening, running, paused].map(({ id }) => storedJobEnabled(jobs().find((job) => job.id === id)))).toEqual([true, true, false]);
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

test("a job's name goes into the install's lines only when it is one of the installer's own", () => {
  const lines: string[] = [];
  const log = console.log, warn = console.warn;
  const said = () => {
    console.log = console.warn = (line: string) => void lines.push(line);
    try { return reconcileDigestCronJobs({ ...process.env }, ["bun", "install.ts"]); } finally { console.log = log; console.warn = warn; }
  };
  process.env.AV_SLEEP_MODE = "1";
  expect(reconcile()).toEqual([]);
  const own = { id: "f55555555555", name: "Edge — mine\nanother line", enabled: false, state: "paused", schedule: { kind: "cron", expr: "5 21 * * *" } };
  save([...jobs(), own]);
  recordSleepPaused(home, [own.id]);
  delete process.env.AV_SLEEP_MODE;
  process.env.FAKE_HERMES_FAIL = "remove"; // the row is resumed, then retired as no job of ours: that fails, and is named
  const failed = said();
  expect(failed).toEqual(["(name withheld)"]);
  expect(lines).toContain('→ sleep mode off: resumed cron "(name withheld)"');
  expect(lines).toContain('→ sleep mode off: resumed cron "Edge — evening questions"');
  expect(lines.join("|")).not.toContain("another line");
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

test("off again: a jobs file that stops being readable part-way keeps the job on the list, with no Hermes call", () => {
  const job = overdue();
  recordSleepPaused(home, [job.id]);
  const failed: string[] = [], seen: string[][] = [];
  const reads: (any[] | null)[] = [[job], null];
  const warn = console.warn;
  console.warn = () => {};
  try {
    resumeSleepPaused(home, (args) => { seen.push(args); }, () => reads.shift() ?? null, failed);
  } finally {
    console.warn = warn;
  }
  expect(seen).toEqual([]);
  expect(failed).toEqual(["sleep-paused jobs"]);
  expect(readSleepPaused(home)).toEqual([job.id]);
});

// ── review S1 (#644): the list must survive an install killed part-way ──
// The list was written once, after every pause and create: an install the control plane's exec limit
// killed in between left jobs paused and unlisted, and switching sleep mode off never resumed them.
// Here the reconcile runs in a child process, as the installer does, so it can be killed while a
// Hermes call hangs; the hung fake Hermes is then killed by the pid it wrote.
const CHILD = `import { reconcileDigestCronJobs } from ${JSON.stringify(join(repo, "install/install_index.ts"))};
console.log = console.warn = () => {};
reconcileDigestCronJobs({ ...process.env }, ["bun", "install.ts"]);`;
async function killedRoll(extra: Record<string, string>): Promise<void> {
  const pidFile = join(home, "hermes-hang.pid");
  const child = Bun.spawn([process.execPath, "-e", CHILD], { env: { ...process.env, ...extra }, stdout: "ignore", stderr: "ignore" });
  const start = Date.now();
  while (!existsSync(pidFile) && child.exitCode === null && Date.now() - start < 60_000) await Bun.sleep(50);
  child.kill("SIGKILL");
  await child.exited;
  const hung = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8").trim()) : NaN;
  if (Number.isInteger(hung) && hung > 0) {
    try {
      process.kill(hung, "SIGKILL");
    } catch {
      // already gone
    }
  }
  rmSync(pidFile, { force: true });
  expect(Number.isInteger(hung)).toBe(true); // it hung where it was asked to, and was killed there
}
const running = () => jobs().filter((job) => storedJobEnabled(job)).map((job) => job.name).sort();

// [what hangs, how many of the three the killed run paused, another sleep-on install before the switch-off]
test.each([
  ["pause 2 of 3, before it saves", { FAKE_HERMES_HANG_NTH: "pause:2" }, 1, false],
  ["pause 3 of 3, before it saves", { FAKE_HERMES_HANG_NTH: "pause:3" }, 2, false],
  ["pause 3 of 3, before it saves", { FAKE_HERMES_HANG_NTH: "pause:3" }, 2, true],
  // Hermes saved the pause, and the install died before its next step: the job must already be listed.
  ["pause 1 of 3, after it saved", { FAKE_HERMES_HANG_AFTER: "pause" }, 1, false],
] as const)("review S1: an install killed at %s (%o), %i of 3 paused, another sleep-on install after it: %p; then switched off: every job that ran awake runs again", async (_what, hang, paused, between) => {
  expect(reconcile()).toEqual([]);
  const ranAwake = running();
  await killedRoll({ AV_SLEEP_MODE: "1", ...hang });
  expect(jobs().filter((job) => ranAwake.includes(job.name) && !storedJobEnabled(job))).toHaveLength(paused);
  if (between) {
    process.env.AV_SLEEP_MODE = "1";
    expect(reconcile()).toEqual([]);
    delete process.env.AV_SLEEP_MODE;
  }
  expect(reconcile()).toEqual([]);
  expect(running()).toEqual(ranAwake);
  expect(existsSync(join(home, "av-events/sleep-paused.json"))).toBe(false);
}, 120_000);

test("review S1: a sleep-mode create Hermes saved, the install killed before it read it back, then switched off: the job runs", async () => {
  expect(reconcile()).toEqual([]);
  const ranAwake = running();
  save(jobs().filter((job) => job.name !== "Edge — evening questions"));
  await killedRoll({ AV_SLEEP_MODE: "1", FAKE_HERMES_HANG_AFTER: "create" });
  const created = jobs().find((job) => job.name === "Edge — evening questions");
  expect(storedJobEnabled(created)).toBe(false);
  expect(created.paused_reason).toBe(SLEEP_PAUSED_REASON);
  expect(readSleepPaused(home)).not.toContain(created.id); // killed before its read-back: only its reason says sleep mode paused it
  expect(reconcile()).toEqual([]);
  expect(running()).toEqual(ranAwake);
}, 120_000);

test("review S1: a sleep-mode create that Hermes saved and then failed is listed (and named failed); switched off, it runs", () => {
  process.env.AV_SLEEP_MODE = "1";
  process.env.FAKE_HERMES_FAIL_AFTER = "create";
  expect(reconcile()).toContain("Edge — evening questions");
  const listed = readSleepPaused(home).map((id) => jobs().find((job) => job.id === id)?.name).sort();
  expect(listed).toEqual(["Edge — evening questions", "Edge — memory signal sync", "Edge — token usage audit"]);
  delete process.env.FAKE_HERMES_FAIL_AFTER;
  delete process.env.AV_SLEEP_MODE;
  expect(reconcile()).toEqual([]);
  for (const name of listed) expect(storedJobEnabled(jobs().find((job) => job.name === name))).toBe(true);
});

test("review S1: switched off with no list, only a job still carrying sleep mode's reason is resumed: not one paused since (reason cleared), not a held one", () => {
  process.env.AV_SLEEP_MODE = "1";
  expect(reconcile()).toEqual([]);
  rmSync(join(home, "av-events/sleep-paused.json"));
  const all = jobs();
  // A CLI pause stores no reason (Hermes pause_job), so a job paused since is not sleep mode's to resume.
  all.find((job) => job.name === "Edge — memory signal sync").paused_reason = null;
  save(all);
  const audit = all.find((job) => job.name === "Edge — token usage audit");
  writeFileSync(join(home, "av-events/job-holds.json"), JSON.stringify({ version: 1, holds: { [audit.id]: "paused" } }));
  delete process.env.AV_SLEEP_MODE;
  expect(reconcile()).toEqual([]);
  const enabled = (name: string) => storedJobEnabled(jobs().find((job) => job.name === name));
  expect(enabled("Edge — evening questions")).toBe(true);
  expect(enabled("Edge — memory signal sync")).toBe(false);
  expect(enabled("Edge — token usage audit")).toBe(false);
  expect(enabled("Edge — daily digest")).toBe(false);
  expect(enabled("Edge — pending opportunity")).toBe(false);
});
