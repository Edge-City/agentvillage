import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { DIGEST_CRON_SPECS, KNOWLEDGE_SYNC_JOB, reconcileDigestCronJobs } from "../install_index";

// v3 sleep mode (AV_SLEEP_MODE): the 30-minute knowledge sync is not on Hermes's ticker (48 firings
// a day, each of which would wake or keep awake a sleeping box). It is not installed at all, and an
// existing one is removed as retired; `bun install/sleep.ts wake` syncs only the community pack the
// control plane names on its command line (docs/sleep-mode.md). Off, nothing changes.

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
function calls(): string[][] { return readFileSync(join(home, "hermes-calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)); }

test("off (the default): the knowledge sync is created running, as today", () => {
  expect(reconcile()).toEqual([]);
  expect(jobs().find((job) => job.name === KNOWLEDGE_SYNC_JOB)?.enabled).toBe(true);
  expect(jobs()).toHaveLength(DIGEST_CRON_SPECS.length);
});

test("on, fresh box: no knowledge sync job; the other jobs are installed", () => {
  process.env.AV_SLEEP_MODE = "1";
  expect(reconcile()).toEqual([]);
  const all = jobs();
  expect(all.some((job) => job.name === KNOWLEDGE_SYNC_JOB)).toBe(false);
  expect(all).toHaveLength(DIGEST_CRON_SPECS.length - 1);
});

test("on, read from $HERMES_HOME/.env as the control plane writes it", () => {
  writeFileSync(join(home, ".env"), "AV_SLEEP_MODE=true\n");
  expect(reconcile()).toEqual([]);
  expect(jobs().some((job) => job.name === KNOWLEDGE_SYNC_JOB)).toBe(false);
});

test("on, a box installed awake: the knowledge sync is removed as retired, the other jobs keep their ids; a second roll changes nothing", () => {
  expect(reconcile()).toEqual([]);
  const before = jobs();
  process.env.AV_SLEEP_MODE = "on";
  expect(reconcile()).toEqual([]);
  const after = jobs();
  expect(after.some((job) => job.name === KNOWLEDGE_SYNC_JOB)).toBe(false);
  expect(after.map((job) => job.id).sort()).toEqual(before.filter((j) => j.name !== KNOWLEDGE_SYNC_JOB).map((j) => j.id).sort());
  expect(calls().filter((a) => a[1] === "remove").map((a) => a[2])).toEqual([before.find((j) => j.name === KNOWLEDGE_SYNC_JOB).id]);
  const bytes = readFileSync(join(home, "cron/jobs.json"), "utf8");
  expect(reconcile()).toEqual([]);
  expect(readFileSync(join(home, "cron/jobs.json"), "utf8")).toBe(bytes);
});
