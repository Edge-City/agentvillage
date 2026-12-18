/**
 * The welcome on a box installed with `--skip-index` (no Index server): the installer records `index_skipped: true`
 * in `av-events/install-status.json`, and the welcome gate's script then makes no Index request and its text has no
 * intents part; the staged AGENTS.md fallback welcome has none either. Without the flag: the welcome as before, one
 * Index call. A re-install flips it both ways.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, test } from "bun:test";

import { INSTALL_STATUS_FILE, indexSkipped, main as welcomeMain, welcomeRun, welcomeText } from "../../skills/index-network/scripts/welcome";
import { installStatusPath, recordIndexSkippedStatus, writeInstallStatus } from "../install_status";
import { AGENTS_FALLBACK_INTENTS, withoutIndexSkillLine, withoutIndexWelcome } from "../skip_index";
import { runAsTodaysBox } from "../../skills/index-network/scripts/tests/telegram-box";

// Today's box offers Telegram (a placeholder token): the welcome keeps its Telegram voice-note line.
runAsTodaysBox();

const REPO = join(import.meta.dir, "..", "..");
const SHIPPED_AGENTS = join(REPO, "workspace", "AGENTS.md");
const INTENTS_PART = "\n\nYour intents\nI can't load your intents right now. Tell me what you're looking for, and I'll still help you find relevant people and events.";
const VARS = ["INDEX_API_KEY", "INDEX_MCP_URL", "AV_CONNECTIONS_URL", "HERMES_HOME", "AV_APP_URL"];
const temps: string[] = [];
const saved: Record<string, string | undefined> = {};
for (const name of VARS) saved[name] = process.env[name];

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const name of VARS) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

/** A home with an Index key in its .env (a key an earlier install left counts too) and, when given, a status file. */
function box(status?: Record<string, unknown>): string {
  for (const name of VARS) delete process.env[name];
  const home = temp("welcome-skipidx-");
  writeFileSync(join(home, ".env"), "INDEX_API_KEY=ix_welcome_test_key\n");
  if (status !== undefined) {
    mkdirSync(join(home, "av-events"), { recursive: true });
    writeFileSync(join(home, INSTALL_STATUS_FILE), `${JSON.stringify(status)}\n`);
  }
  return home;
}

/** A fetch that fails the test on any request, counting them. */
function refusing(): { impl: typeof fetch; calls: () => number } {
  let n = 0;
  const impl = (async () => {
    n++;
    throw new Error("no Index request may leave a box installed without Index");
  }) as unknown as typeof fetch;
  return { impl, calls: () => n };
}

/** A fetch that answers every request with a 500 (Index unreachable), counting them. */
function failing(): { impl: typeof fetch; calls: () => number } {
  let n = 0;
  const impl = (async () => {
    n++;
    return new Response("{}", { status: 500 });
  }) as unknown as typeof fetch;
  return { impl, calls: () => n };
}

const FAST = { budgetMs: 2_000, timeoutMs: 1_000, waitMs: 0, pollMs: 10 };

function noIndexWords(text: string): void {
  expect(text).not.toMatch(/\bindex\b/i);
  expect(text).not.toMatch(/intent/i);
}

test("marked box: no Index request at all, the welcome without its intents part (words removed, none added)", async () => {
  const home = box({ version: 1, at: "2026-12-18T00:00:00.000Z", cron_failed: [], index_skipped: true });
  expect(indexSkipped(home)).toBe(true);
  const stub = refusing();
  const out = await welcomeRun(["--home", home], { ...FAST, fetch: stub.impl });
  expect(stub.calls()).toBe(0);
  noIndexWords(out.text);
  // The same text an unreachable Index gives, with the intents part taken out and nothing else changed.
  const withIndex = welcomeText("Edge", { kind: "unreachable", reason: "no_key" }, "https://agents.edgecity.live/intents-v2");
  expect(withIndex).toContain(INTENTS_PART);
  expect(out.text).toBe(withIndex.replace(INTENTS_PART, ""));
  expect(out.branch).toEqual({ fallback: "unreachable", intents_listed: 0, intents_seeded: 0, seed_failed: 0, reason: "no_key" });
  // The welcome is recorded as sent, as every welcome is.
  expect(existsSync(join(home, "memory", "welcome-state.json"))).toBe(true);
});

test("marked box: a run that throws still prints the welcome without its intents part", async () => {
  const home = box({ version: 1, cron_failed: [], index_skipped: true });
  let printed = "";
  await welcomeMain(["--home", home], { stdout: (s) => (printed += s), stderr: () => {} }, async () => {
    throw new Error("boom");
  });
  noIndexWords(printed);
  expect(printed.length).toBeGreaterThan(100);
});

test("unmarked box: the welcome as before, the same Index calls as today, whatever else the status file holds", async () => {
  const reference = failing();
  const before = await welcomeRun(["--home", box(), "--draft"], { ...FAST, fetch: reference.impl });
  const today = reference.calls();
  expect(today).toBeGreaterThan(0);
  expect(before.text).toContain(INTENTS_PART);
  for (const status of [
    { version: 1, cron_failed: [] },
    { version: 1, cron_failed: [], index_skipped: false },
    { version: 1, cron_failed: [], index_skipped: "true" },
    { version: 1, cron_failed: [], index_skipped: 1 },
    [true],
  ]) {
    const home = box(status as Record<string, unknown>);
    expect(indexSkipped(home)).toBe(false);
    const stub = failing();
    const out = await welcomeRun(["--home", home, "--draft"], { ...FAST, fetch: stub.impl });
    expect({ status, calls: stub.calls(), text: out.text, branch: out.branch }).toEqual({ status, calls: today, text: before.text, branch: before.branch });
  }
  const broken = box();
  mkdirSync(join(broken, "av-events"));
  writeFileSync(join(broken, INSTALL_STATUS_FILE), "{not json");
  expect(indexSkipped(broken)).toBe(false);
});

test("the installer's writer and the welcome's reader agree on the file and the field", () => {
  const home = temp("welcome-status-");
  expect(installStatusPath(home)).toBe(join(home, INSTALL_STATUS_FILE));
  writeInstallStatus(home, []);
  expect(indexSkipped(home)).toBe(false);
  expect(recordIndexSkippedStatus(home)).toBe(true);
  expect(indexSkipped(home)).toBe(true);
  writeInstallStatus(home, []);
  expect(indexSkipped(home)).toBe(false);
  expect(recordIndexSkippedStatus(temp("welcome-status-none-"))).toBe(false);
});

test("the shipped AGENTS.md fallback welcome holds its intents part once, and only that part is taken out", () => {
  const text = readFileSync(SHIPPED_AGENTS, "utf8");
  expect(text.split(AGENTS_FALLBACK_INTENTS).length).toBe(2);
  const out = withoutIndexWelcome(text);
  expect(out).toBe(text.replace(AGENTS_FALLBACK_INTENTS, ""));
  expect(out).toContain("I'm Edge, your personal agent in Agent Village. It's a pleasure to meet you.\n\n---");
  expect(withoutIndexWelcome(out)).toBe(out);
});

function install(home: string, flags: string[]): { code: number | null; stderr: string } {
  const fakeHermes = join(home, "fake-hermes");
  if (!existsSync(fakeHermes)) {
    writeFileSync(fakeHermes, "#!/bin/sh\nexit 127\n");
    chmodSync(fakeHermes, 0o755);
  }
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, HERMES_HOME: home, HERMES_BIN: fakeHermes };
  for (const key of ["AV_APP_URL", "AV_APPROVAL_ENABLED", "AV_RECALL_ENABLED", "AV_PROFILE", "INDEX_API_KEY", "AV_MORALMOD_ARM", "AV_SLEEP_MODE", "TELEGRAM_BOT_API_BASE", "AV_ELICIT_ENABLED"]) delete env[key];
  const run = Bun.spawnSync({
    cmd: [process.execPath, join(REPO, "install", "install.ts"), "--no-restart", "--skip-crons", ...flags],
    cwd: REPO, env, stdout: "pipe", stderr: "pipe",
  });
  return { code: run.exitCode, stderr: run.stderr.toString() };
}

test("a re-install flips it both ways: keyed (Index called as today), --skip-index (none, no intents part), keyed again", async () => {
  for (const name of VARS) delete process.env[name];
  const home = temp("welcome-reinstall-");
  const shipped = readFileSync(SHIPPED_AGENTS, "utf8");
  const keyed = ["--index-api-key", "ix_welcome_reinstall"];

  expect(install(home, keyed).code).toBe(0);
  expect(indexSkipped(home)).toBe(false);
  let stub = failing();
  let out = await welcomeRun(["--home", home, "--draft"], { ...FAST, fetch: stub.impl });
  const today = stub.calls();
  expect(today).toBeGreaterThan(0);
  expect(out.text).toContain(INTENTS_PART);
  expect(readFileSync(join(home, "AGENTS.md"), "utf8")).toBe(shipped);

  expect(install(home, ["--skip-index"]).code).toBe(0);
  expect(JSON.parse(readFileSync(installStatusPath(home), "utf8")).index_skipped).toBe(true);
  const refuse = refusing();
  out = await welcomeRun(["--home", home, "--draft"], { ...FAST, fetch: refuse.impl });
  expect(refuse.calls()).toBe(0);
  noIndexWords(out.text);
  expect(readFileSync(join(home, "AGENTS.md"), "utf8")).toBe(withoutIndexWelcome(withoutIndexSkillLine(shipped)));
  expect(readFileSync(join(home, "AGENTS.md"), "utf8")).not.toContain("Your intents\nI can't load your intents right now.");

  expect(install(home, keyed).code).toBe(0);
  expect(indexSkipped(home)).toBe(false);
  expect("index_skipped" in JSON.parse(readFileSync(installStatusPath(home), "utf8"))).toBe(false);
  stub = failing();
  out = await welcomeRun(["--home", home, "--draft"], { ...FAST, fetch: stub.impl });
  expect(stub.calls()).toBe(today);
  expect(out.text).toContain(INTENTS_PART);
  expect(readFileSync(join(home, "AGENTS.md"), "utf8")).toBe(shipped);
}, 240_000);
