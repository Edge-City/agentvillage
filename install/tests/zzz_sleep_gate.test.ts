import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

import { DIGEST_CRON_SPECS, reconcileDigestCronJobs } from "../install_index";
import { defaultFireContext, pauseRunningJobs, quiesceCommand, runSleepCommand, wakeCommand } from "../sleep";
import { zzzJobKey, zzzSleepOptIn, zzzTickerAllowed, type ZzzKey } from "../zzz_sleep_gate";
import { INDIA_END_MS, postVillageRuntimeAllowed, usePostVillageImageFileForTests } from "../../skills/index-network/scripts/post-village-policy";

// spec v8 section 5 (S:294-295): under sleep mode every job is paused; ZZZ is not a default job on a sleeping box.
// The ZZZ reconcilers' own cases are in zzz_managed_job.test.ts and zzz_autonomy_job.test.ts.
//
// Two policy modes. The box image's policy file (/opt/av-box/post-village-policy.json), when it exists, is the only
// policy and the home file is never opened (post-village-policy.ts readPostVillagePolicy). Every test here points the
// image path at a file under its own temporary home: by default one that does not exist, so the home-file tests read
// the home file on any host, a box with an image policy included; the image-policy tests write one there, owned by
// this process (the seam's owner, standing for root). /opt/av-box itself is never read or written.

const keys = ["HERMES_HOME", "HERMES_BIN", "INDEX_API_KEY", "TOKEN_USAGE_AUDIT_CRON", "AV_SLEEP_MODE"];
let saved: Record<string, string | undefined>;
let home: string;
const repo = join(import.meta.dir, "../..");
const BEFORE_END = new Date(INDIA_END_MS - 86_400_000);
const AFTER_END = new Date(INDIA_END_MS + 86_400_000);
const PAIRS = "Edge — zzz pairs";
const AUTONOMY = "Edge — zzz event autonomy";
const me = process.geteuid!();

beforeEach(() => {
  saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  home = mkdtempSync(join(tmpdir(), "av-test-zzz-sleep-"));
  // Home-policy mode unless a test writes an image policy (imagePolicy below): no image file, whatever the host has.
  usePostVillageImageFileForTests(join(home, "opt-av-box", "post-village-policy.json"), me);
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
  mkdirSync(join(home, "av-events"), { recursive: true });
});
afterEach(() => {
  usePostVillageImageFileForTests();
  setSystemTime();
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
const policy = (...enabled: string[]) => writeFileSync(join(home, "av-events/post-village-policy.json"), JSON.stringify({ version: 1, enabled }));
const noPolicy = () => rmSync(join(home, "av-events/post-village-policy.json"), { force: true });
/** The image's policy file at the path beforeEach gave the seam: this process's regular file, mode 0644, as root's is on a box. */
const imageFile = () => join(home, "opt-av-box", "post-village-policy.json");
const imagePolicy = (...enabled: string[]) => {
  mkdirSync(dirname(imageFile()), { recursive: true });
  writeFileSync(imageFile(), JSON.stringify({ version: 1, enabled }));
  chmodSync(imageFile(), 0o644);
};
const jobs = (): any[] => JSON.parse(readFileSync(join(home, "cron/jobs.json"), "utf8")).jobs;
const save = (j: any[]) => {
  mkdirSync(join(home, "cron"), { recursive: true });
  writeFileSync(join(home, "cron/jobs.json"), JSON.stringify({ jobs: j }));
};
const calls = (): string[][] => existsSync(join(home, "hermes-calls.jsonl")) ? readFileSync(join(home, "hermes-calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
/** The two installer-owned ZZZ rows, running on the ticker, beside the Edge jobs an install made. */
function zzzRunning(): { pairs: string; autonomy: string } {
  const rows = jobs().filter((job) => job.name !== PAIRS && job.name !== AUTONOMY);
  const running = { enabled: true, state: "scheduled", paused_at: null, paused_reason: null, schedule: { kind: "cron", expr: "*/10 * * * *" }, no_agent: true };
  save([...rows, { id: "a1a1a1a1a1a1", name: PAIRS, ...running }, { id: "b2b2b2b2b2b2", name: AUTONOMY, ...running }]);
  return { pairs: "a1a1a1a1a1a1", autonomy: "b2b2b2b2b2b2" };
}
const enabledOf = (id: string) => jobs().find((job) => job.id === id)?.enabled;
const reconcile = () => quiet(() => reconcileDigestCronJobs({ ...process.env }, ["bun", "install.ts"]));

test("the gate: sleep mode off is postVillageRuntimeAllowed exactly, before and after the village's end, every policy shape", () => {
  const shapes: Array<() => void> = [
    noPolicy,
    () => policy("zzz_pairs"),
    () => policy("zzz_event_autonomy"),
    () => policy("zzz_pairs", "zzz_event_autonomy"),
    () => policy("daily_digest"),
    () => writeFileSync(join(home, "av-events/post-village-policy.json"), "{not json"),
  ];
  for (const at of [BEFORE_END, AFTER_END]) {
    setSystemTime(at);
    for (const shape of shapes) {
      shape();
      for (const key of ["zzz_pairs", "zzz_event_autonomy"] as ZzzKey[]) {
        expect(zzzTickerAllowed(home, key, {})).toBe(postVillageRuntimeAllowed(home, key));
        expect(zzzTickerAllowed(home, key, { AV_SLEEP_MODE: "0" })).toBe(postVillageRuntimeAllowed(home, key));
      }
    }
  }
});

test("the gate: sleep mode on allows only the key itself in the policy, whatever the clock; holds still bind", () => {
  const on = { AV_SLEEP_MODE: "1" };
  for (const at of [BEFORE_END, AFTER_END]) {
    setSystemTime(at);
    noPolicy();
    // Before the end the village default allows every key; under sleep mode it does not count.
    expect(zzzTickerAllowed(home, "zzz_pairs", on)).toBe(false);
    policy("zzz_event_autonomy");
    expect(zzzTickerAllowed(home, "zzz_pairs", on)).toBe(false);
    expect(zzzTickerAllowed(home, "zzz_event_autonomy", on)).toBe(true);
    policy("zzz_pairs");
    expect(zzzTickerAllowed(home, "zzz_pairs", on)).toBe(true);
  }
  // A resident's hold on the job keeps it off even with the key (postVillageRuntimeAllowed).
  save([{ id: "a1a1a1a1a1a1", name: PAIRS, enabled: false }]);
  writeFileSync(join(home, "av-events/job-holds.json"), JSON.stringify({ holds: { a1a1a1a1a1a1: "paused" } }));
  expect(postVillageRuntimeAllowed(home, "zzz_pairs")).toBe(false);
  expect(zzzSleepOptIn(home, "zzz_pairs")).toBe(false);
  // The switch is read from .env too, as everywhere else.
  writeFileSync(join(home, ".env"), "AV_SLEEP_MODE=1\n");
  rmSync(join(home, "av-events/job-holds.json"));
  setSystemTime(BEFORE_END);
  noPolicy();
  expect(zzzTickerAllowed(home, "zzz_pairs", {})).toBe(false);
  expect(zzzJobKey(PAIRS)).toBe("zzz_pairs");
  expect(zzzJobKey(AUTONOMY)).toBe("zzz_event_autonomy");
  for (const other of ["Edge — daily digest", "Edge — zzz pairs (resident copy)", "__proto__", "constructor", 7, null]) expect(zzzJobKey(other)).toBeNull();
});

test("the installer, sleep mode on: a ZZZ job the policy does not name is paused, whatever the clock; one it names is left running", () => {
  process.env.AV_SLEEP_MODE = "1";
  expect(reconcile()).toEqual([]);
  setSystemTime(BEFORE_END);
  const ids = zzzRunning();
  policy("zzz_event_autonomy");
  expect(reconcile()).toEqual([]);
  expect(enabledOf(ids.pairs)).toBe(false);
  expect(enabledOf(ids.autonomy)).toBe(true);
  // Paused, never resumed, retired or edited by the Index installer: only `cron pause` on it.
  expect(calls().filter((call) => call.includes(ids.pairs) || call.includes(ids.autonomy))).toEqual([["cron", "pause", ids.pairs]]);
});

test("the installer, sleep mode off (today's boxes): ZZZ jobs exactly as before, before the end and after it", () => {
  expect(reconcile()).toEqual([]);
  // Before the end: the village default allows ZZZ, so nothing touches it.
  setSystemTime(BEFORE_END);
  let ids = zzzRunning();
  const before = calls().length;
  expect(reconcile()).toEqual([]);
  expect([enabledOf(ids.pairs), enabledOf(ids.autonomy)]).toEqual([true, true]);
  expect(calls().slice(before).filter((call) => call.includes(ids.pairs) || call.includes(ids.autonomy))).toEqual([]);
  // After the end: the post-village policy, as before: a named key keeps its job, an unnamed one is paused.
  setSystemTime(AFTER_END);
  ids = zzzRunning();
  policy("zzz_pairs");
  expect(reconcile()).toEqual([]);
  expect([enabledOf(ids.pairs), enabledOf(ids.autonomy)]).toEqual([true, false]);
});

test("the sweep (wake, quiesce), sleep mode on: a ZZZ job found running without the opt-in is paused; an opted-in one is left running", () => {
  process.env.AV_SLEEP_MODE = "1";
  expect(reconcile()).toEqual([]);
  const ids = zzzRunning();
  policy("zzz_event_autonomy");
  expect(quiet(() => pauseRunningJobs(defaultFireContext(home)))).toEqual({ repaused: 1, leftRunning: 0, unconfirmed: 0, notReached: 0 });
  expect(enabledOf(ids.pairs)).toBe(false);
  expect(enabledOf(ids.autonomy)).toBe(true);
  // Opted out later: the next sweep takes it off the ticker too.
  noPolicy();
  expect(quiet(() => pauseRunningJobs(defaultFireContext(home)))).toEqual({ repaused: 1, leftRunning: 0, unconfirmed: 0, notReached: 0 });
  expect(enabledOf(ids.autonomy)).toBe(false);
  // A row that only looks like one (another name) is not the installer's and is left alone.
  save([...jobs(), { id: "c3c3c3c3c3c3", name: `${PAIRS} (resident copy)`, enabled: true, state: "scheduled", paused_at: null }]);
  expect(quiet(() => pauseRunningJobs(defaultFireContext(home)))).toEqual({ repaused: 0, leftRunning: 0, unconfirmed: 0, notReached: 0 });
  expect(enabledOf("c3c3c3c3c3c3")).toBe(true);
});

// Spec v2 2.10, the review's case (ov#652, from the reviewer's probe): a ZZZ job enabled BEFORE sleep mode came on,
// on a box whose policy does not name its key, reads paused after the install, after `wake` and after `quiesce`, and
// `fire` refuses it. Switching AV_SLEEP_MODE on runs nothing by itself: the job stays on the ticker until the first
// install, wake or quiesce (every cp wake runs `wake`).
for (const [label, clock] of [["before the village's end", BEFORE_END], ["after it, a policy naming another key", AFTER_END]] as const) {
  test(`a ZZZ job enabled before sleep mode came on (${label}): fire refuses it; wake, quiesce and the install pause it`, async () => {
    setSystemTime(clock);
    expect(reconcile()).toEqual([]);
    let ids = zzzRunning();
    if (clock === AFTER_END) policy("daily_digest");
    process.env.AV_SLEEP_MODE = "1";
    expect(zzzTickerAllowed(home, "zzz_pairs")).toBe(false);
    expect([enabledOf(ids.pairs), enabledOf(ids.autonomy)]).toEqual([true, true]);
    // fire by any of its names: refused before any Hermes call, the rows untouched.
    const before = calls().length;
    for (const job of [PAIRS, AUTONOMY, "zzz_pairs", "zzz-pairs", "zzz_event_autonomy"]) {
      const r = await runSleepCommand(["fire", "--job", job], home);
      expect([r.code, r.out.error]).toEqual([2, "invalid-job"]);
    }
    expect(calls().length).toBe(before);
    // wake: both paused (with the Edge jobs the sleep-off install left running).
    const w = await quiet(() => wakeCommand(home));
    expect(w.code).toBe(0);
    expect(w.out.repaused).toBeGreaterThanOrEqual(2);
    expect([enabledOf(ids.pairs), enabledOf(ids.autonomy)]).toEqual([false, false]);
    // quiesce on the rows enabled again: both paused, exit 0, busy false.
    ids = zzzRunning();
    const flush = join(home, "ok_flush.py");
    writeFileSync(flush, "import json,sys\nsys.stdout.write(json.dumps({'backup':'unconfigured','events':'inactive','sent':0,'left':0,'timedOut':False})+'\\n')\n");
    const q = quiet(() => quiesceCommand(home, "python3", 5, flush, undefined, Date.now, () => []));
    expect([q.code, q.out.repaused, q.out.busy]).toEqual([0, 2, false]);
    expect([enabledOf(ids.pairs), enabledOf(ids.autonomy)]).toEqual([false, false]);
    // The install under sleep mode, on the rows enabled again: both paused.
    ids = zzzRunning();
    expect(reconcile()).toEqual([]);
    expect([enabledOf(ids.pairs), enabledOf(ids.autonomy)]).toEqual([false, false]);
  }, 60_000);
}

// The image's policy mode: the file the box image's supervisor writes (here a file of this process's, through the seam).
const zzzCalls = (ids: { pairs: string; autonomy: string }, from: number) =>
  calls().slice(from).filter((call) => call.includes(ids.pairs) || call.includes(ids.autonomy)).sort();

test("the image's policy, naming only daily_digest, beats a home file that opts both ZZZ keys in: both rows end paused", () => {
  process.env.AV_SLEEP_MODE = "1";
  expect(reconcile()).toEqual([]);
  let ids = zzzRunning();
  policy("zzz_pairs", "zzz_event_autonomy");
  // The control: with no image file the home file alone opts both in.
  for (const key of ["zzz_pairs", "zzz_event_autonomy"] as ZzzKey[]) expect(zzzTickerAllowed(home, key)).toBe(true);
  imagePolicy("daily_digest");
  for (const at of [BEFORE_END, AFTER_END]) {
    setSystemTime(at);
    for (const key of ["zzz_pairs", "zzz_event_autonomy"] as ZzzKey[]) {
      expect(zzzSleepOptIn(home, key)).toBe(false);
      expect(zzzTickerAllowed(home, key)).toBe(false);
    }
  }
  // The sweep (wake, quiesce): both found running, both paused.
  expect(quiet(() => pauseRunningJobs(defaultFireContext(home)))).toEqual({ repaused: 2, leftRunning: 0, unconfirmed: 0, notReached: 0 });
  expect([enabledOf(ids.pairs), enabledOf(ids.autonomy)]).toEqual([false, false]);
  // The installer under sleep mode, on the rows enabled again: both paused, by `cron pause` only.
  ids = zzzRunning();
  let before = calls().length;
  expect(reconcile()).toEqual([]);
  expect([enabledOf(ids.pairs), enabledOf(ids.autonomy)]).toEqual([false, false]);
  expect(zzzCalls(ids, before)).toEqual([["cron", "pause", ids.autonomy], ["cron", "pause", ids.pairs]].sort());
  // Sleep mode off, after the village's end: the image's policy decides there too.
  delete process.env.AV_SLEEP_MODE;
  setSystemTime(AFTER_END);
  ids = zzzRunning();
  before = calls().length;
  expect(reconcile()).toEqual([]);
  expect([enabledOf(ids.pairs), enabledOf(ids.autonomy)]).toEqual([false, false]);
  expect(zzzCalls(ids, before)).toEqual([["cron", "pause", ids.autonomy], ["cron", "pause", ids.pairs]].sort());
});

test("the image's policy naming a ZZZ key is honoured over the home file; an image file that does not pass refuses both", () => {
  process.env.AV_SLEEP_MODE = "1";
  expect(reconcile()).toEqual([]);
  let ids = zzzRunning();
  policy("zzz_pairs");
  imagePolicy("daily_digest", "zzz_event_autonomy");
  for (const at of [BEFORE_END, AFTER_END]) {
    setSystemTime(at);
    expect(zzzTickerAllowed(home, "zzz_pairs")).toBe(false);
    expect(zzzTickerAllowed(home, "zzz_event_autonomy")).toBe(true);
  }
  // The sweep: the one the image names is left running, the one only the home file names is paused.
  expect(quiet(() => pauseRunningJobs(defaultFireContext(home)))).toEqual({ repaused: 1, leftRunning: 0, unconfirmed: 0, notReached: 0 });
  expect([enabledOf(ids.pairs), enabledOf(ids.autonomy)]).toEqual([false, true]);
  // The installer: the same, by one `cron pause`.
  ids = zzzRunning();
  const before = calls().length;
  expect(reconcile()).toEqual([]);
  expect([enabledOf(ids.pairs), enabledOf(ids.autonomy)]).toEqual([false, true]);
  expect(zzzCalls(ids, before)).toEqual([["cron", "pause", ids.pairs]]);
  // Fail closed, never back to the home file: writable by group, or owned by another uid, refuses every key.
  chmodSync(imageFile(), 0o664);
  for (const key of ["zzz_pairs", "zzz_event_autonomy"] as ZzzKey[]) expect(zzzTickerAllowed(home, key)).toBe(false);
  chmodSync(imageFile(), 0o644);
  usePostVillageImageFileForTests(imageFile(), me + 1);
  for (const key of ["zzz_pairs", "zzz_event_autonomy"] as ZzzKey[]) expect(zzzTickerAllowed(home, key)).toBe(false);
  usePostVillageImageFileForTests(imageFile(), me);
  expect(zzzTickerAllowed(home, "zzz_event_autonomy")).toBe(true);
});

test("the image's policy: a resident's hold still keeps a ZZZ job off with its key named", () => {
  setSystemTime(AFTER_END);
  imagePolicy("zzz_pairs");
  save([{ id: "a1a1a1a1a1a1", name: PAIRS, enabled: false }]);
  expect(postVillageRuntimeAllowed(home, "zzz_pairs")).toBe(true);
  expect(zzzSleepOptIn(home, "zzz_pairs")).toBe(true);
  writeFileSync(join(home, "av-events/job-holds.json"), JSON.stringify({ holds: { a1a1a1a1a1a1: "paused" } }));
  expect(postVillageRuntimeAllowed(home, "zzz_pairs")).toBe(false);
  expect(zzzSleepOptIn(home, "zzz_pairs")).toBe(false);
  expect(zzzTickerAllowed(home, "zzz_pairs", { AV_SLEEP_MODE: "1" })).toBe(false);
});
