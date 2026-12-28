import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { DIGEST_CRON_SPECS, reconcileDigestCronJobs, storedJobEnabled } from "../install_index";
import { auditPostVillageJobs } from "../post_village_audit";
import { ZZZ_UPDATING_REASON, zzzJobRuns } from "../zzz_managed_job";
import { readJobsStore } from "../../skills/index-network/scripts/message-labels";
import { postVillageKeyForJob } from "../../skills/index-network/scripts/post-village-policy";
const keys = ["HERMES_HOME", "HERMES_BIN", "INDEX_API_KEY", "TOKEN_USAGE_AUDIT_CRON", "FAKE_HERMES_FAIL", "FAKE_HERMES_NOOP", "FAKE_HERMES_PAUSED", "PENDING_ALERT_ENABLED", "AV_SLEEP_MODE", "FAKE_HERMES_HANG"];
let saved: Record<string, string | undefined>;
let home: string;
const repo = join(import.meta.dir, "../..");
beforeEach(() => {
  saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  home = mkdtempSync(join(tmpdir(), "av-test-policy-reconcile-")); process.env.HERMES_HOME = home; process.env.INDEX_API_KEY = "synthetic-not-an-api-key";
  const bin = join(home, "hermes"); writeFileSync(bin, `#!/usr/bin/env bash\nexec "${process.execPath}" "${join(repo, "install/tests/fake_hermes.ts")}" "$@"\n`); chmodSync(bin, 0o755); process.env.HERMES_BIN = bin;
  writeFileSync(join(home, "config.yaml"), "timezone: Asia/Kolkata\n");
  for (const spec of DIGEST_CRON_SPECS) for (const file of [spec.promptFile, spec.scriptFile]) if (file) {
    const target = join(home, "skills", file); mkdirSync(dirname(target), { recursive: true }); copyFileSync(join(repo, "skills", file), target);
  }
});
afterEach(() => { rmSync(home, { recursive: true, force: true }); for (const key of keys) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; });
function reconcile() { const log = console.log, warn = console.warn; console.log = console.warn = () => {}; try { return reconcileDigestCronJobs({ ...process.env }, ["bun", "install.ts"]); } finally { console.log = log; console.warn = warn; } }
function jobs(): any[] { return JSON.parse(readFileSync(join(home, "cron/jobs.json"), "utf8")).jobs; }
function calls(): string[][] { return readFileSync(join(home, "hermes-calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)); }
function save(j: any[]) { writeFileSync(join(home, "cron/jobs.json"), JSON.stringify({ jobs: j })); }
test("fresh covered jobs are atomically paused even with the legacy enable flag", () => {
  process.env.PENDING_ALERT_ENABLED = "true"; expect(reconcile()).toEqual([]);
  const covered = jobs().filter((job) => postVillageKeyForJob(job.name)); expect(covered).toHaveLength(6);
  for (const job of covered) expect(storedJobEnabled(job)).toBe(false);
  for (const args of calls().filter((args) => args[1] === "create" && postVillageKeyForJob(args[args.indexOf("--name") + 1]!))) expect(args).toContain("--paused");
  expect(jobs().find((job) => job.name === "Edge — knowledge sync").enabled).toBe(true);
});
test("OFF reconciliation preserves existing ID, schedule and holds while pausing", () => {
  expect(reconcile()).toEqual([]); const before = jobs(); const job = before.find((job) => job.name === "Edge — daily digest");
  Object.assign(job, { enabled: true, state: "scheduled", paused_at: null, schedule: { kind: "cron", expr: "17 10 * * *" } }); save(before);
  mkdirSync(join(home, "av-events"), { recursive: true }); const holds = JSON.stringify({ holds: { [job.id]: "paused" }, by: { [job.id]: "admin" } }); writeFileSync(join(home, "av-events/job-holds.json"), holds);
  expect(reconcile()).toEqual([]); const after = jobs().find((entry) => entry.id === job.id); expect(after.enabled).toBe(false); expect(after.schedule).toEqual(job.schedule);
  expect(readFileSync(join(home, "av-events/job-holds.json"), "utf8")).toBe(holds); expect(calls().some((args) => args[1] === "remove")).toBe(false);
});
test("explicit policy survives reinstall and never resumes an already paused job", () => {
  mkdirSync(join(home, "av-events")); const raw = '{"version":1,"enabled":["daily_digest"]}\n'; writeFileSync(join(home, "av-events/post-village-policy.json"), raw);
  expect(reconcile()).toEqual([]); expect(jobs().find((job) => job.name === "Edge — daily digest").enabled).toBe(false);
  expect(reconcile()).toEqual([]); expect(calls().some((args) => args[1] === "resume")).toBe(false); expect(readFileSync(join(home, "av-events/post-village-policy.json"), "utf8")).toBe(raw);
  const current = jobs(); Object.assign(current.find((job) => job.name === "Edge — daily digest"), { enabled: true, state: "scheduled", paused_at: null }); save(current);
  expect(reconcile()).toEqual([]); expect(jobs().find((job) => job.name === "Edge — daily digest").enabled).toBe(true);
});
test("lying pause readback reports failure and preserves the existing job without delete", () => {
  expect(reconcile()).toEqual([]); const current = jobs(); const job = current.find((entry) => entry.name === "Edge — daily digest"); Object.assign(job, { enabled: true, state: "scheduled", paused_at: null }); save(current);
  process.env.FAKE_HERMES_NOOP = "pause"; expect(reconcile()).toContain(job.name); expect(jobs().find((entry) => entry.id === job.id).enabled).toBe(true); expect(calls().some((args) => args[1] === "remove")).toBe(false);
});
test("ignored atomic paused create cannot claim success or delete the job", () => {
  process.env.FAKE_HERMES_PAUSED = "ignore"; const failed = reconcile(); for (const job of jobs().filter((entry) => postVillageKeyForJob(entry.name))) expect(failed).toContain(job.name); expect(calls().some((args) => args[1] === "remove")).toBe(false);
});

test("explicit operator allow never overrides the existing pending-alert OFF switch", () => {
  expect(reconcile()).toEqual([]); mkdirSync(join(home, "av-events"), { recursive: true });
  const policy = '{"version":1,"enabled":["pending_alert"]}'; writeFileSync(join(home, "av-events/post-village-policy.json"), policy);
  const current = jobs(); const pending = current.find((entry) => entry.name === "Edge — pending opportunity"); Object.assign(pending, { enabled: true, state: "scheduled", paused_at: null }); save(current);
  process.env.PENDING_ALERT_ENABLED = "false"; expect(reconcile()).toEqual([]);
  expect(jobs().find((entry) => entry.id === pending.id).enabled).toBe(false); expect(calls().some((args) => args[1] === "remove")).toBe(false);
  expect(readFileSync(join(home, "av-events/post-village-policy.json"), "utf8")).toBe(policy);
});
test("legacy pending ON plus operator allow preserves current state and never resumes a pause", () => {
  expect(reconcile()).toEqual([]); mkdirSync(join(home, "av-events"), { recursive: true }); writeFileSync(join(home, "av-events/post-village-policy.json"), '{"version":1,"enabled":["pending_alert"]}');
  process.env.PENDING_ALERT_ENABLED = "true"; expect(reconcile()).toEqual([]); expect(jobs().find((entry) => entry.name === "Edge — pending opportunity").enabled).toBe(false);
  const current = jobs(); const pending = current.find((entry) => entry.name === "Edge — pending opportunity"); Object.assign(pending, { enabled: true, state: "scheduled", paused_at: null }); save(current);
  expect(reconcile()).toEqual([]); expect(jobs().find((entry) => entry.id === pending.id).enabled).toBe(true); expect(calls().some((args) => args[1] === "resume")).toBe(false);
});

test("Index preserves only the two reserved ZZZ families, pauses OFF rows in place, and never adopts them", () => {
  expect(reconcile()).toEqual([]);
  const reserved = [
    { id: "a11111111111", name: "Edge — zzz pairs", enabled: true, state: "scheduled", script: "legacy-pairs.sh", schedule: { kind: "cron", expr: "17 10 * * *" } },
    { id: "b11111111111", name: "Edge — zzz event autonomy", enabled: true, state: "scheduled", script: "zzz_autonomy_runner.py", no_agent: true, enabled_toolsets: ["no_mcp"], deliver: "local", failure_deliver: "local", repeat: { times: null }, schedule: { kind: "cron", expr: "2-59/5 * * * *" } },
  ];
  save([...jobs(), ...reserved, { id: "c11111111111", name: "Edge — retired unrelated", enabled: false }]);
  expect(reconcile()).toEqual([]);
  for (const job of reserved) {
    const after = jobs().find((entry) => entry.id === job.id);
    expect(after).toMatchObject({ id: job.id, enabled: false, script: job.script, schedule: job.schedule });
  }
  expect(calls().filter((args) => args[1] === "remove")).toEqual([["cron", "remove", "c11111111111"]]);
  expect(JSON.parse(readFileSync(join(home, "av-events/installed_jobs.json"), "utf8")).zzzJobId).toBeUndefined();
  const policy = '{"version":1,"enabled":["zzz_pairs","zzz_event_autonomy"]}';
  writeFileSync(join(home, "av-events/post-village-policy.json"), policy);
  const allowed = jobs(); allowed.find((entry) => entry.id === reserved[0]!.id).enabled = true; save(allowed);
  const before = readFileSync(join(home, "cron/jobs.json"), "utf8");
  expect(reconcile()).toEqual([]); expect(readFileSync(join(home, "cron/jobs.json"), "utf8")).toBe(before);
  expect(calls().some((args) => args[1] === "resume")).toBe(false);
  expect(JSON.parse(readFileSync(join(home, "av-events/installed_jobs.json"), "utf8")).zzzJobId).toBeUndefined();
});
test("reserved ZZZ OFF pause failure or lying readback reports failure and preserves IDs without removal", () => {
  expect(reconcile()).toEqual([]);
  const reserved = [
    { id: "d11111111111", name: "Edge — zzz pairs", enabled: true, state: "scheduled", script: "legacy-pairs.sh", schedule: { kind: "cron", expr: "17 10 * * *" } },
    { id: "e11111111111", name: "Edge — zzz event autonomy", enabled: true, state: "scheduled", script: "zzz_autonomy_runner.py", schedule: { kind: "cron", expr: "2-59/5 * * * *" } },
  ];
  save([...jobs(), ...reserved]);
  for (const mode of ["FAKE_HERMES_FAIL", "FAKE_HERMES_NOOP"] as const) {
    process.env[mode] = "pause";
    const failed = reconcile(); for (const job of reserved) { expect(failed).toContain(job.name); expect(jobs().find((entry) => entry.id === job.id)).toEqual(job); }
    delete process.env[mode];
  }
  expect(calls().some((args) => args[1] === "remove")).toBe(false);
});
test("two jobs of one covered name: both are paused when the policy has it off, ids and schedules kept", () => {
  expect(reconcile()).toEqual([]);
  const first = jobs().find((job) => job.name === "Edge — daily digest");
  const twin = { ...first, id: "f22222222222", enabled: true, state: "scheduled", paused_at: null, schedule: { kind: "cron", expr: "17 10 * * *" } };
  save([...jobs(), twin]);
  expect(reconcile()).toEqual([]);
  expect(jobs().find((job) => job.id === twin.id)).toMatchObject({ enabled: false, schedule: twin.schedule });
  expect(jobs().find((job) => job.id === first.id).enabled).toBe(false);
  expect(calls().some((args) => args[1] === "remove" || args[1] === "resume")).toBe(false);
});
test("a row with no name in jobs.json is passed over: the install reconciles every job of its own and leaves the row as it is", () => {
  expect(reconcile()).toEqual([]);
  const before = jobs();
  const odd = [{ id: "a33333333333", enabled: true, schedule: { kind: "cron", expr: "0 9 * * *" }, prompt: "mine" }, null, { id: "b33333333333", name: 7 }];
  save([odd[0], ...before.filter((job) => job.name !== "Edge — evening questions"), odd[1], odd[2]]);
  expect(reconcile()).toEqual([]);
  const after = jobs();
  for (const row of odd) expect(after).toContainEqual(row);
  expect(after.filter((job) => job?.name === "Edge — evening questions")).toHaveLength(1);
  expect(after).toHaveLength(before.length + odd.length);
});

const UNREADABLE_LINE = "  warning: cron/jobs.json is there and cannot be read: no cron job was created or changed; run the install again once Hermes reads the file";
const byId = (a: any, b: any) => a.id.localeCompare(b.id);
function spoken(run: () => string[]): { failed: string[]; said: string[] } {
  const log = console.log, warn = console.warn, said: string[] = [];
  console.log = console.warn = (line: string) => { said.push(line); };
  try { return { failed: run(), said }; } finally { console.log = log; console.warn = warn; }
}
// The forms of cron/jobs.json that Hermes's load_jobs reads beside its own {"jobs": [...]}.
function keyedById(rows: any[]): Record<string, unknown> { return Object.fromEntries(rows.map(({ id, ...rest }) => [id, rest])); }
const readForms: [string, (rows: any[]) => string][] = [
  ["a bare list", (rows) => JSON.stringify(rows)],
  ["a map keyed by job id", (rows) => JSON.stringify({ jobs: keyedById(rows) })],
  ["a raw line break inside a string", (rows) => JSON.stringify({ jobs: [...rows, { id: "a44444444444", name: "mine", prompt: "one@@two" }] }).replace("@@", "\n")],
];
const listed = (since: number) => calls().slice(since).filter((args) => args[0] === "cron" && args[1] === "list");
for (const [form, write] of readForms) for (const sleep of [false, true]) test(`the default jobs in ${form}${sleep ? ", sleep mode on" : ""}: Hermes repairs the file once before the install, which creates no job`, () => {
  if (sleep) process.env.AV_SLEEP_MODE = "1";
  expect(reconcile()).toEqual([]);
  const ids = JSON.parse(readFileSync(join(home, "av-events/installed_jobs.json"), "utf8")).ids;
  const before = jobs();
  writeFileSync(join(home, "cron/jobs.json"), write(before));
  expect(readJobsStore(home)).toEqual({ unreadable: true });
  const seen = calls().length;
  expect(reconcile()).toEqual([]);
  expect(calls().slice(seen).filter((args) => args[0] === "cron")).toEqual([["cron", "list"]]);
  const store = readJobsStore(home) as { jobs: any[] };
  expect(store.jobs.filter((job) => job.name !== "mine").sort(byId)).toEqual(before.sort(byId));
  expect(auditPostVillageJobs(home).reasons).not.toContain("jobs-store-unreadable");
  expect(JSON.parse(readFileSync(join(home, "av-events/installed_jobs.json"), "utf8")).ids).toEqual(ids);
  expect(reconcile()).toEqual([]); expect(listed(seen)).toHaveLength(1);
});
for (const [form, write] of readForms) for (const how of ["FAKE_HERMES_FAIL", "FAKE_HERMES_NOOP", "FAKE_HERMES_HANG"]) test(`the default jobs in ${form}, and Hermes does not repair the file (${how}): nothing is created or changed, and the run fails`, () => {
  expect(reconcile()).toEqual([]);
  const ids = readFileSync(join(home, "av-events/installed_jobs.json"), "utf8");
  // One default job is missing and one is out of shape: an install would create and edit.
  const rows = jobs().filter((job) => job.name !== "Edge — evening questions"); rows[0].prompt = "an old prompt";
  const text = write(rows); writeFileSync(join(home, "cron/jobs.json"), text);
  const seen = calls().length; process.env[how] = "list";
  const { failed, said } = spoken(() => reconcileDigestCronJobs({ ...process.env }, ["bun", "install.ts"], 3_000));
  expect(failed).toEqual(["Hermes job file"]);
  expect(said).toEqual([UNREADABLE_LINE]);
  expect(calls().slice(seen).filter((args) => args[0] === "cron")).toEqual([["cron", "list"]]);
  expect(readFileSync(join(home, "cron/jobs.json"), "utf8")).toBe(text);
  expect(readFileSync(join(home, "av-events/installed_jobs.json"), "utf8")).toBe(ids);
});
for (const text of ["[]", '{"jobs": {}}']) test(`a jobs file that holds no job in another form (${text}): the defaults are created once, by Hermes, and the file is in its own form`, () => {
  mkdirSync(join(home, "cron")); writeFileSync(join(home, "cron/jobs.json"), text);
  expect(reconcile()).toEqual([]);
  expect(listed(0)).toEqual([]);
  const names = (readJobsStore(home) as { jobs: any[] }).jobs.map((job) => job.name);
  expect(names.length).toBeGreaterThan(6); expect(new Set(names).size).toBe(names.length);
  expect(auditPostVillageJobs(home).reasons).not.toContain("jobs-store-unreadable");
});
test("a jobs file in Hermes's own form: the install makes no extra call", () => {
  expect(reconcile()).toEqual([]); expect(reconcile()).toEqual([]);
  expect(listed(0)).toEqual([]);
});
const unreadable: [string, string | Uint8Array][] = [
  ["is cut short", '{"jobs": [{"id": "a55555555555", "name": "Edge'],
  ["is empty", ""],
  ["holds another shape", '{"jobs": 7}'],
  ["is not UTF-8", Buffer.concat([Buffer.from('{"jobs": [{"id": "a55555555555", "name": "'), Buffer.from([0xff]), Buffer.from('"}]}')])],
];
for (const [what, bytes] of unreadable) test(`a jobs file that ${what} is not "no jobs": nothing is created or changed, one line says so, and the run fails`, () => {
  expect(reconcile()).toEqual([]);
  const ids = readFileSync(join(home, "av-events/installed_jobs.json"), "utf8");
  writeFileSync(join(home, "cron/jobs.json"), bytes);
  const seen = calls().length;
  const done = Bun.spawnSync([process.execPath, "--no-env-file", join(repo, "install/reconcile_digest_crons.ts")], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  expect(calls().slice(seen).filter((args) => args[0] === "cron")).toEqual([]);
  expect(done.exitCode).toBe(1);
  expect(done.stderr.toString()).toContain("1 Index cron job(s) failed to update (Hermes job file)");
  expect((done.stdout.toString() + done.stderr.toString()).split("\n").filter((line) => line.includes("cron/jobs.json"))).toEqual([UNREADABLE_LINE]);
  expect(Buffer.from(readFileSync(join(home, "cron/jobs.json"))).equals(Buffer.from(bytes))).toBe(true);
  expect(readFileSync(join(home, "av-events/installed_jobs.json"), "utf8")).toBe(ids);
});
test("no jobs file is no jobs: each default job is created once, and the next install creates none", () => {
  expect(existsSync(join(home, "cron/jobs.json"))).toBe(false);
  expect(reconcile()).toEqual([]);
  const names = jobs().map((job) => job.name);
  expect(names.length).toBeGreaterThan(6); expect(new Set(names).size).toBe(names.length);
  const created = () => calls().filter((args) => args[1] === "create").length;
  expect(created()).toBe(names.length);
  expect(reconcile()).toEqual([]); expect(created()).toBe(names.length);
});
// The two ZZZ jobs as an install leaves them when it is cut off between their pause and their resume.
const HALF_UPDATED = [["a11111111111", "Edge — zzz pairs", "*/10 * * * *"], ["b11111111111", "Edge — zzz event autonomy", "2-59/5 * * * *"]]
  .map(([id, name, expr]) => ({ id, name, enabled: false, state: "paused", paused_at: "2026-12-01T00:00:00Z", paused_reason: ZZZ_UPDATING_REASON, schedule: { kind: "cron", expr } }));
const zzz = () => jobs().filter((job) => HALF_UPDATED.some((entry) => entry.id === job.id));
for (const sleep of [false, true]) test(`a half-updated ZZZ job that the ${sleep ? "sleep mode" : "policy"} has off is paused for that reason, so no later install runs it by itself`, () => {
  if (sleep) process.env.AV_SLEEP_MODE = "1";
  expect(reconcile()).toEqual([]); save([...jobs(), ...HALF_UPDATED]); expect(zzz().map(zzzJobRuns)).toEqual([true, true]);
  expect(reconcile()).toEqual([]);
  expect(zzz().map((job) => [job.id, job.enabled, job.paused_reason])).toEqual(HALF_UPDATED.map((job) => [job.id, false, null]));
  expect(zzz().map(zzzJobRuns)).toEqual([false, false]);
  const paused = calls().filter((args) => args[1] === "pause").length; expect(reconcile()).toEqual([]);
  expect(calls().filter((args) => args[1] === "pause")).toHaveLength(paused); expect(calls().some((args) => args[1] === "resume")).toBe(false);
});
test("a half-updated ZZZ job that is allowed keeps the install's reason, and a pause Hermes did not store is named", () => {
  expect(reconcile()).toEqual([]); save([...jobs(), ...HALF_UPDATED]); mkdirSync(join(home, "av-events"), { recursive: true });
  const policy = join(home, "av-events/post-village-policy.json"); writeFileSync(policy, '{"version":1,"enabled":["zzz_pairs","zzz_event_autonomy"]}');
  expect(reconcile()).toEqual([]); expect(zzz()).toEqual(HALF_UPDATED);
  rmSync(policy); process.env.FAKE_HERMES_NOOP = "pause"; expect(reconcile().sort()).toEqual(HALF_UPDATED.map((job) => job.name).sort()); expect(zzz()).toEqual(HALF_UPDATED);
});
