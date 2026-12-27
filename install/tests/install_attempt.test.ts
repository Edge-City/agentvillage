/**
 * `--attempt <id>` (install_attempt.ts; docs/sleep-mode.md, "The install attempt"): the real install entry
 * point, run as the control plane runs it on a v3 image box (--no-restart), against a temp HERMES_HOME and
 * a stub `hermes`, as code_exec_install.test.ts runs it. install_attempt_preload.ts points the image's ref
 * and /proc into the test's folder.
 *
 * "A step the test controls": the install's Hermes YAML read-back (AV_APPROVAL_HERMES_PYTHON) is a script
 * here. `hold.sh` records the installer's pid in `reached` and waits for the file `go` before it answers
 * `strict`; `project.sh` answers `project`, which fails the install (code_execution_failed, exit 1). So a
 * test holds an installer open half-way, after the lock and the record and after files have changed, for
 * exactly as long as it needs, and never sleeps blind.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { clearDeadLock, UNPARSEABLE_LOCK_MAX_AGE_MS } from "../install_attempt";

const REPO = join(import.meta.dir, "..", "..");
const INSTALL = join(REPO, "install", "install.ts");
const PRELOAD = join(import.meta.dir, "install_attempt_preload.ts");
const RACER = join(import.meta.dir, "install_attempt_racer.ts");
const RECEIPT_PRELOAD = join(import.meta.dir, "gate_receipt_preload.ts");
const NONCE = "0123456789abcdef0123456789abcdef";
const REF = "0123456789abcdef0123456789abcdef01234567";
const OTHER_REF = "89abcdef0123456789abcdef0123456789abcdef";
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const ATTEMPT_FILES = ["install.lock", "install-attempt.json", "installed-overlay-ref"];

let base: string;
let home: string;
let aux: string;
let events: string;
const children: { pid: number; exited: Promise<number> }[] = [];

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "install-attempt-"));
  home = join(base, "home");
  aux = join(base, "aux");
  events = join(home, "av-events");
  mkdirSync(home);
  mkdirSync(join(aux, "user"), { recursive: true });
  writeFileSync(join(aux, "hermes"), '#!/usr/bin/env bash\nif [ "$1" = "--version" ]; then echo "stub 0.0.0"; fi\nexit 0\n');
  chmodSync(join(aux, "hermes"), 0o755);
  writeFileSync(join(home, "config.yaml"), "model:\n  default: m\n");
  writeFileSync(join(aux, "OVERLAY_REF"), `${REF}\n`);
  const reached = JSON.stringify(join(aux, "reached"));
  const go = JSON.stringify(join(aux, "go"));
  writeFileSync(
    join(aux, "hold.sh"),
    `#!/bin/sh\necho "$PPID" >> ${reached}\ni=0\nwhile [ ! -e ${go} ]; do\n  kill -0 "$PPID" 2>/dev/null || exit 0\n  i=$((i+1)); [ "$i" -gt 500 ] && exit 3\n  sleep 0.04\ndone\necho strict\n`,
  );
  writeFileSync(join(aux, "project.sh"), "#!/bin/sh\necho project\n");
  chmodSync(join(aux, "hold.sh"), 0o755);
  chmodSync(join(aux, "project.sh"), 0o755);
});

afterEach(async () => {
  // Release any held step, then wait for every child this test started (none is left behind).
  writeFileSync(join(aux, "go"), "");
  for (const child of children.splice(0)) await child.exited;
  rmSync(base, { recursive: true, force: true });
});

function installEnv(extra: Record<string, string> = {}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: join(aux, "user"),
    HERMES_HOME: home,
    HERMES_BIN: join(aux, "hermes"),
    AV_TEST_IMAGE_REF_FILE: join(aux, "OVERLAY_REF"),
    ...extra,
  };
  for (const key of ["AV_APPROVAL_ENABLED", "AV_RECALL_ENABLED", "HERMES_TIMEZONE", "AV_APPROVAL_HERMES_PYTHON", "AV_GATE_NONCE", "AV_TEST_PROC_ROOT", "AV_TEST_INSTALL_THROW", "AV_TEST_INSTALL_REJECT", "AV_TEST_KILL_ERROR"]) {
    if (!(key in extra)) delete env[key];
  }
  return env;
}

function command(flags: string[], preloads: string[] = [PRELOAD]): string[] {
  return ["bun", ...preloads.flatMap((p) => ["--preload", p]), INSTALL, "--index-api-key", "ix_attempt_seed", "--no-restart", "--skip-index", ...flags];
}

type Run = { code: number; stdout: string; stderr: string };

function run(flags: string[], extra: Record<string, string> = {}, preloads?: string[]): Run {
  const done = Bun.spawnSync(command(flags, preloads), { cwd: REPO, env: installEnv(extra), stdout: "pipe", stderr: "pipe" });
  return { code: done.exitCode ?? -1, stdout: done.stdout.toString(), stderr: done.stderr.toString() };
}

/** An installer that will stop at the held step; its pid is saved for a kill by pid. */
function start(flags: string[], extra: Record<string, string> = {}) {
  const proc = Bun.spawn(command(flags), {
    cwd: REPO,
    env: installEnv({ AV_APPROVAL_HERMES_PYTHON: join(aux, "hold.sh"), ...extra }),
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = new Response(proc.stdout).text();
  const stderr = new Response(proc.stderr).text();
  const exited = proc.exited;
  children.push({ pid: proc.pid, exited });
  return {
    pid: proc.pid,
    async done(): Promise<Run> {
      const code = await exited;
      return { code, stdout: await stdout, stderr: await stderr };
    },
  };
}

async function waitFor(what: string, cond: () => boolean, ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

const reachedPids = (): number[] =>
  existsSync(join(aux, "reached")) ? readFileSync(join(aux, "reached"), "utf8").split("\n").filter(Boolean).map(Number) : [];

const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const record = () => readJson(join(events, "install-attempt.json"));
const mode = (path: string) => statSync(path).mode & 0o777;

/** Every entry under `root`, with its kind, mode, mtime, inode and content hash or link target. */
function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (path: string, rel: string) => {
    const st = lstatSync(path);
    const head = `${st.mode.toString(8)} ${st.mtimeMs} ${st.ino}`;
    if (st.isSymbolicLink()) out[rel] = `${head} -> ${readlinkSync(path)}`;
    else if (st.isDirectory()) {
      out[rel] = `${head} dir`;
      for (const name of readdirSync(path).sort()) walk(join(path, name), `${rel}/${name}`);
    } else out[rel] = `${head} ${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
  };
  walk(root, ".");
  return out;
}

/** A pid that existed and is now gone. */
function deadPid(): number {
  const done = Bun.spawnSync(["/bin/sh", "-c", "exit 0"]);
  return done.pid;
}

function leftovers(): string[] {
  return existsSync(events) ? readdirSync(events).filter((n) => n.endsWith(".tmp") || n.includes(".takeover-")) : [];
}

const runningLine = (id: string | null) => `${JSON.stringify({ ok: false, error: "install-running", attempt: id })}\n`;

// ---- Without --attempt: nothing of this is read, written or checked ----

test("without --attempt the representative run (code_exec_install.test.ts's clean run) writes none of the files and prints the same as with it", () => {
  writeFileSync(join(home, "config.yaml"), "model:\n  default: m\ncode_execution:\n  mode: project\n");
  const env = { HOME: home, AV_GATE_NONCE: NONCE };
  const plain = run([], env, [RECEIPT_PRELOAD]);
  expect({ code: plain.code, stderr: plain.stderr }).toEqual({ code: 0, stderr: "" });
  for (const name of ATTEMPT_FILES) expect([name, existsSync(join(events, name))]).toEqual([name, false]);
  expect(leftovers()).toEqual([]);
  expect(JSON.parse(plain.stdout.trimEnd().split("\n").at(-1)!).av_gate.nonce).toBe(NONCE);

  // The same run with --attempt, on a fresh home: the bookkeeping prints nothing on success, so stdout and
  // stderr are the same bytes once the home's path is read as one word (the gate receipt still last).
  const plainOut = plain.stdout.replaceAll(home, "<HOME>");
  rmSync(home, { recursive: true, force: true });
  mkdirSync(home);
  writeFileSync(join(home, "config.yaml"), "model:\n  default: m\ncode_execution:\n  mode: project\n");
  const flown = run(["--attempt", "same-1"], env, [RECEIPT_PRELOAD, PRELOAD]);
  expect({ code: flown.code, stderr: flown.stderr }).toEqual({ code: 0, stderr: "" });
  expect(flown.stdout.replaceAll(home, "<HOME>")).toBe(plainOut);
  expect(record().state).toBe("succeeded");
}, 120_000);

// ---- Bad ids: the installer's usage refusal ----

for (const [name, flags] of [
  ["empty", ["--attempt="]],
  ["65 characters", ["--attempt", "a".repeat(65)]],
  ["a space", ["--attempt", "a b"]],
  ["a slash", ["--attempt", "a/b"]],
  ["a dot", ["--attempt", "a.b"]],
  ["non-ASCII", ["--attempt", "café"]],
  ["no value", ["--attempt"]],
  ["a flag as its value", ["--attempt", "--dev"]],
  ["given twice", ["--attempt", "a", "--attempt", "b"]],
] as const) {
  test(`--attempt with ${name} is the usage refusal (stderr, exit 1) and changes nothing`, () => {
    const before = snapshot(home);
    const out = run([...flags]);
    expect(out.code).toBe(1);
    expect(out.stdout).toBe("");
    expect(out.stderr).toStartWith("error: --attempt");
    expect(snapshot(home)).toEqual(before);
  }, 60_000);
}

test("64 characters of the allowed set is a valid id", () => {
  const id = `${"A".repeat(20)}${"z".repeat(20)}0123456789_-_-_-_-_-_-_-`;
  expect(id.length).toBe(64);
  const out = run(["--attempt", id]);
  expect(out.code).toBe(0);
  expect(record().attempt).toBe(id);
}, 60_000);

// ---- The image's ref ----

const imageRefCases: [string, () => void][] = [
  ["missing", () => rmSync(join(aux, "OVERLAY_REF"))],
  ["empty", () => writeFileSync(join(aux, "OVERLAY_REF"), "")],
  ["not hex", () => writeFileSync(join(aux, "OVERLAY_REF"), "v3.1.0\n")],
  ["39 hex", () => writeFileSync(join(aux, "OVERLAY_REF"), `${REF.slice(1)}\n`)],
  ["41 hex", () => writeFileSync(join(aux, "OVERLAY_REF"), `${REF}0\n`)],
  ["two lines", () => writeFileSync(join(aux, "OVERLAY_REF"), `${REF}\n${REF}\n`)],
  ["upper-case hex", () => writeFileSync(join(aux, "OVERLAY_REF"), `${REF.toUpperCase()}\n`)],
  ["oversized (a valid ref padded past 4096 bytes)", () => writeFileSync(join(aux, "OVERLAY_REF"), `${REF}${" ".repeat(4096 - 40)}\n`)],
  ["a link to a valid file", () => {
    writeFileSync(join(aux, "REAL_REF"), `${REF}\n`);
    rmSync(join(aux, "OVERLAY_REF"));
    symlinkSync(join(aux, "REAL_REF"), join(aux, "OVERLAY_REF"));
  }],
  ["a directory", () => {
    rmSync(join(aux, "OVERLAY_REF"));
    mkdirSync(join(aux, "OVERLAY_REF"));
  }],
];

for (const [name, make] of imageRefCases) {
  test(`an image ref that is ${name}: exit 2, image-ref-missing, nothing changed`, () => {
    make();
    const before = snapshot(home);
    const out = run(["--attempt", "ref-1"]);
    expect(out).toEqual({ code: 2, stdout: '{"ok":false,"error":"image-ref-missing"}\n', stderr: "" });
    expect(snapshot(home)).toEqual(before);
  }, 60_000);
}

test("an image ref of exactly 4096 bytes with whitespace around the commit is read as the commit", () => {
  writeFileSync(join(aux, "OVERLAY_REF"), `\n ${REF}${" ".repeat(4096 - 43)}\n`);
  expect(statSync(join(aux, "OVERLAY_REF")).size).toBe(4096);
  const out = run(["--attempt", "ref-2"]);
  expect(out.code).toBe(0);
  expect(readFileSync(join(events, "installed-overlay-ref"), "utf8")).toBe(`${REF}\n`);
}, 60_000);

// ---- av-events and the lock path ----

test("av-events as a link: exit 2, attempt-path-invalid, nothing changed on either side of the link", () => {
  const elsewhere = join(aux, "elsewhere");
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, events);
  const before = { home: snapshot(home), elsewhere: snapshot(elsewhere) };
  const out = run(["--attempt", "path-1"]);
  expect(out).toEqual({ code: 2, stdout: '{"ok":false,"error":"attempt-path-invalid"}\n', stderr: "" });
  expect({ home: snapshot(home), elsewhere: snapshot(elsewhere) }).toEqual(before);
}, 60_000);

test("av-events as a file: exit 2, attempt-path-invalid, nothing changed", () => {
  writeFileSync(events, "not a directory\n");
  const before = snapshot(home);
  const out = run(["--attempt", "path-2"]);
  expect(out).toEqual({ code: 2, stdout: '{"ok":false,"error":"attempt-path-invalid"}\n', stderr: "" });
  expect(snapshot(home)).toEqual(before);
}, 60_000);

test("install.lock as a link: exit 2, attempt-path-invalid, the link and its target left alone", () => {
  mkdirSync(events, { mode: 0o700 });
  writeFileSync(join(aux, "target"), "x\n");
  symlinkSync(join(aux, "target"), join(events, "install.lock"));
  const before = { home: snapshot(home), aux: readFileSync(join(aux, "target"), "utf8") };
  const out = run(["--attempt", "path-3"]);
  expect(out.code).toBe(2);
  expect(out.stdout).toBe('{"ok":false,"error":"attempt-path-invalid"}\n');
  expect({ home: snapshot(home), aux: readFileSync(join(aux, "target"), "utf8") }).toEqual(before);
}, 60_000);

test("a missing av-events is made 0700", () => {
  expect(existsSync(events)).toBe(false);
  const out = run(["--attempt", "mk-1"]);
  expect(out.code).toBe(0);
  expect(mode(events)).toBe(0o700);
}, 60_000);

// ---- The record, the receipt, the lock ----

test("while it runs, the record holds exactly the six fields, state running, 0600, and the lock is held", async () => {
  const first = start(["--attempt", "run-1"]);
  await waitFor("the held step", () => reachedPids().length === 1);
  expect(reachedPids()).toEqual([first.pid]);
  const rec = record();
  expect(Object.keys(rec)).toEqual(["attempt", "pid", "image_ref", "state", "started_at", "ended_at"]);
  expect(rec).toEqual({ attempt: "run-1", pid: first.pid, image_ref: REF, state: "running", started_at: rec.started_at, ended_at: null });
  expect(rec.started_at).toMatch(ISO);
  expect(mode(join(events, "install-attempt.json"))).toBe(0o600);
  expect(readJson(join(events, "install.lock"))).toMatchObject({ attempt: "run-1", pid: first.pid });
  // Files have changed by now (the run is half-way), and no receipt exists yet.
  expect(existsSync(join(home, "SOUL.md"))).toBe(true);
  expect(existsSync(join(events, "installed-overlay-ref"))).toBe(false);
  writeFileSync(join(aux, "go"), "");
  const done = await first.done();
  expect(done.code).toBe(0);
}, 60_000);

test("success: the receipt (the image ref and a newline, 0644), then state succeeded with ended_at, then no lock", () => {
  const out = run(["--attempt", "ok-1"]);
  expect({ code: out.code, stderr: out.stderr }).toEqual({ code: 0, stderr: "" });
  const rec = record();
  expect(rec).toEqual({ attempt: "ok-1", pid: rec.pid, image_ref: REF, state: "succeeded", started_at: rec.started_at, ended_at: rec.ended_at });
  expect(typeof rec.pid).toBe("number");
  expect(rec.ended_at).toMatch(ISO);
  expect(Date.parse(rec.ended_at)).toBeGreaterThanOrEqual(Date.parse(rec.started_at));
  expect(readFileSync(join(events, "installed-overlay-ref"), "utf8")).toBe(`${REF}\n`);
  expect(mode(join(events, "installed-overlay-ref"))).toBe(0o644);
  expect(mode(join(events, "install-attempt.json"))).toBe(0o600);
  expect(existsSync(join(events, "install.lock"))).toBe(false);
  expect(leftovers()).toEqual([]);
  expect(out.stdout).not.toContain('"ok":false');
}, 60_000);

test("order on success: the receipt is in place before the record says succeeded (the record's mtime is not earlier)", () => {
  const out = run(["--attempt", "order-1"]);
  expect(out.code).toBe(0);
  const receiptAt = statSync(join(events, "installed-overlay-ref"), { bigint: true }).mtimeNs;
  const recordAt = statSync(join(events, "install-attempt.json"), { bigint: true }).mtimeNs;
  expect(recordAt >= receiptAt).toBe(true);
}, 60_000);

test("order on success: when the record cannot be set at the end, the receipt is already written; exit 1, a stderr line, no lock", async () => {
  const first = start(["--attempt", "order-2"]);
  await waitFor("the held step", () => reachedPids().length === 1);
  // The record's path becomes a directory: its final rename fails after the receipt's has run.
  rmSync(join(events, "install-attempt.json"));
  mkdirSync(join(events, "install-attempt.json"));
  writeFileSync(join(aux, "go"), "");
  const done = await first.done();
  expect(done.code).toBe(1);
  expect(done.stderr.split("\n").filter(Boolean)).toEqual([
    expect.stringMatching(/^error: the install's attempt record \(av-events\/install-attempt\.json\) could not be written \(E[A-Z]+\)$/),
  ]);
  expect(readFileSync(join(events, "installed-overlay-ref"), "utf8")).toBe(`${REF}\n`);
  expect(existsSync(join(events, "install.lock"))).toBe(false);
  expect(leftovers()).toEqual([]);
}, 60_000);

test("a receipt that cannot be written fails the install: state failed, exit 1, one stderr line, no receipt, no lock", () => {
  // A directory where the receipt goes: its rename fails, so success must not be recorded before it.
  mkdirSync(join(events, "installed-overlay-ref"), { recursive: true });
  writeFileSync(join(events, "installed-overlay-ref", "keep"), "x\n");
  const out = run(["--attempt", "rcpt-1"]);
  expect(out.code).toBe(1);
  expect(out.stderr.split("\n").filter(Boolean)).toEqual([
    expect.stringMatching(/^error: the install's receipt \(av-events\/installed-overlay-ref\) could not be written \(E[A-Z]+\); attempt rcpt-1 failed$/),
  ]);
  const rec = record();
  expect([rec.state, rec.ended_at === null]).toEqual(["failed", false]);
  expect(statSync(join(events, "installed-overlay-ref")).isDirectory()).toBe(true);
  expect(readdirSync(join(events, "installed-overlay-ref"))).toEqual(["keep"]);
  expect(existsSync(join(events, "install.lock"))).toBe(false);
  expect(leftovers()).toEqual([]);
}, 60_000);

// ---- Every end the process lives to see: failed, lock released, no receipt ----

const failingEnds: [string, () => Record<string, string>, (out: Run) => void][] = [
  ["a non-zero exit at main's end (code_execution not strict for Hermes: process.exitCode)", () => ({ AV_APPROVAL_HERMES_PYTHON: join(aux, "project.sh") }), (out) => {
    expect(out.stdout).toContain("agentvillage-install: code_execution_failed=not-strict-for-hermes");
  }],
  ["process.exit(1) mid-run (the approval step requested without credentials)", () => ({ AV_APPROVAL_ENABLED: "1" }), (out) => {
    expect(out.stderr).toContain("error: the approval gate was requested (AV_APPROVAL_ENABLED) but not installed");
  }],
  ["an uncaught throw mid-run", () => ({ AV_TEST_INSTALL_THROW: "1" }), (out) => {
    expect(out.stderr).toContain("thrown by install_attempt_preload");
  }],
  ["an unhandled promise rejection mid-run (Bun reports exit code 0 to the exit event for it)", () => ({ AV_TEST_INSTALL_REJECT: "1" }), (out) => {
    expect(out.stderr).toContain("rejected by install_attempt_preload");
  }],
  ["an early return before any step (config.yaml that cannot be parsed)", () => {
    writeFileSync(join(home, "config.yaml"), "model: a\nmodel: b\n");
    return {};
  }, (out) => {
    expect(out.stderr).toContain("error: config.yaml could not be parsed");
  }],
];

for (const [name, setup, check] of failingEnds) {
  test(`${name}: state failed with ended_at, no lock, no receipt`, () => {
    const out = run(["--attempt", "fail-1"], setup());
    expect(out.code).toBe(1);
    check(out);
    const rec = record();
    expect(rec).toEqual({ attempt: "fail-1", pid: rec.pid, image_ref: REF, state: "failed", started_at: rec.started_at, ended_at: rec.ended_at });
    expect(rec.ended_at).toMatch(ISO);
    expect(existsSync(join(events, "install.lock"))).toBe(false);
    expect(existsSync(join(events, "installed-overlay-ref"))).toBe(false);
    expect(leftovers()).toEqual([]);
  }, 60_000);
}

// ---- An earlier receipt: gone before the install changes anything (the supervisor holds until success) ----

const RECEIPT_CASES = [["the same image ref", REF], ["another ref", OTHER_REF]] as const;

function earlierReceipt(ref: string): string {
  mkdirSync(events, { recursive: true, mode: 0o700 });
  const receipt = join(events, "installed-overlay-ref");
  writeFileSync(receipt, `${ref}\n`, { mode: 0o644 });
  return receipt;
}

for (const [which, ref] of RECEIPT_CASES) {
  test(`a failed install removes an earlier receipt naming ${which}: no receipt after it, so the box stays in HOLD`, () => {
    const receipt = earlierReceipt(ref);
    const out = run(["--attempt", "fail-2"], { AV_APPROVAL_HERMES_PYTHON: join(aux, "project.sh") });
    expect(out.code).toBe(1);
    expect(record().state).toBe("failed");
    expect(existsSync(receipt)).toBe(false);
    expect(leftovers()).toEqual([]);
  }, 60_000);

  test(`a success over an earlier receipt naming ${which}: the receipt is this install's, the image's ref`, () => {
    const receipt = earlierReceipt(ref);
    const before = statSync(receipt).ino;
    const out = run(["--attempt", "again-1"]);
    expect({ code: out.code, stderr: out.stderr }).toEqual({ code: 0, stderr: "" });
    expect(record()).toMatchObject({ attempt: "again-1", image_ref: REF, state: "succeeded" });
    expect(readFileSync(receipt, "utf8")).toBe(`${REF}\n`);
    expect(mode(receipt)).toBe(0o644);
    expect(statSync(receipt).ino).not.toBe(before);
  }, 60_000);
}

test("a re-install of the same ref killed half-way: the earlier receipt is gone once the record says running, a restart finds none (HOLD), and the next attempt writes it again", async () => {
  // The first install succeeds: the box would start (the receipt equals the image's ref).
  const ok = run(["--attempt", "first-ok"]);
  expect(ok.code).toBe(0);
  const receipt = join(events, "installed-overlay-ref");
  expect(readFileSync(receipt, "utf8")).toBe(`${REF}\n`);

  // P6 failed, so the control plane runs P5 again on the same image; it is held half-way, after files changed.
  const again = start(["--attempt", "re-1"]);
  await waitFor("the held step", () => reachedPids().length === 1);
  expect(record()).toMatchObject({ attempt: "re-1", pid: again.pid, state: "running" });
  expect(existsSync(receipt)).toBe(false);

  // The machine dies here. What a restart finds: no receipt, so the supervisor holds
  // (box-image/supervisor.py _ready: install-ref-missing; test_b2.py pins that word for a missing receipt).
  process.kill(again.pid, "SIGKILL");
  expect((await again.done()).code).not.toBe(0);
  expect(existsSync(receipt)).toBe(false);
  expect(record()).toEqual({ attempt: "re-1", pid: again.pid, image_ref: REF, state: "running", started_at: expect.stringMatching(ISO), ended_at: null });
  expect(readJson(join(events, "install.lock"))).toMatchObject({ attempt: "re-1", pid: again.pid });

  // Once the read shows it ended, a new attempt finishes it and the receipt is back.
  const next = run(["--attempt", "re-2"]);
  expect({ code: next.code, stderr: next.stderr }).toEqual({ code: 0, stderr: "" });
  expect(record()).toMatchObject({ attempt: "re-2", state: "succeeded" });
  expect(readFileSync(receipt, "utf8")).toBe(`${REF}\n`);
  expect(existsSync(join(events, "install.lock"))).toBe(false);
  expect(leftovers()).toEqual([]);
}, 120_000);

test("a refused attempt leaves an earlier receipt alone: a live holder (exit 4) and a missing image ref (exit 2)", () => {
  const receipt = earlierReceipt(REF);
  writeFileSync(join(events, "install.lock"), `${JSON.stringify({ attempt: "live-9", pid: process.pid, token: "t", started_at: "2026-12-01T00:00:00.000Z" })}\n`);
  const before = snapshot(home);
  expect(run(["--attempt", "new-9"])).toEqual({ code: 4, stdout: runningLine("live-9"), stderr: "" });
  expect(snapshot(home)).toEqual(before);
  rmSync(join(aux, "OVERLAY_REF"));
  expect(run(["--attempt", "new-10"])).toEqual({ code: 2, stdout: '{"ok":false,"error":"image-ref-missing"}\n', stderr: "" });
  expect(snapshot(home)).toEqual(before);
  expect(readFileSync(receipt, "utf8")).toBe(`${REF}\n`);
}, 60_000);

// macOS only: a user-immutable file (chflags uchg) is one its owner cannot unlink; Linux needs root for that.
test.skipIf(process.platform !== "darwin")("an earlier receipt that cannot be removed: exit 2 attempt-setup-failed, state failed, the lock released, nothing installed", () => {
  const receipt = earlierReceipt(REF);
  const flags = (how: string) => Bun.spawnSync(["/usr/bin/chflags", how, receipt]).exitCode;
  expect(flags("uchg")).toBe(0);
  try {
    const out = run(["--attempt", "stuck-1"]);
    expect(out.code).toBe(2);
    expect(out.stdout).toBe('{"ok":false,"error":"attempt-setup-failed"}\n');
    expect(out.stderr).toMatch(/^error: install attempt stuck-1: the earlier receipt \(av-events\/installed-overlay-ref\) could not be removed \(E[A-Z]+\)\n$/);
    expect(record()).toMatchObject({ attempt: "stuck-1", state: "failed", ended_at: expect.stringMatching(ISO) });
    expect(existsSync(join(events, "install.lock"))).toBe(false);
    expect(existsSync(join(home, "SOUL.md"))).toBe(false);
    expect(readFileSync(receipt, "utf8")).toBe(`${REF}\n`);
    expect(leftovers()).toEqual([]);
  } finally {
    expect(flags("nouchg")).toBe(0);
  }
}, 60_000);

// ---- Two installers ----

test("a second installer while the first runs changes nothing and answers exit 4 with the running attempt's id", async () => {
  const first = start(["--attempt", "first-1"]);
  await waitFor("the first installer's held step", () => reachedPids().length === 1);
  const before = snapshot(home);
  const second = run(["--attempt", "second-1"], { AV_APPROVAL_HERMES_PYTHON: join(aux, "hold.sh") });
  expect(second).toEqual({ code: 4, stdout: runningLine("first-1"), stderr: "" });
  expect(snapshot(home)).toEqual(before);
  expect(reachedPids()).toEqual([first.pid]);
  writeFileSync(join(aux, "go"), "");
  const done = await first.done();
  expect(done.code).toBe(0);
  expect(record()).toMatchObject({ attempt: "first-1", pid: first.pid, state: "succeeded" });
}, 60_000);

test("two installers started together: exactly one proceeds, the other answers exit 4 naming it", async () => {
  const a = start(["--attempt", "pair-a"]);
  const b = start(["--attempt", "pair-b"]);
  // One reaches the held step; the other ends at the lock. Neither is released until both are seen.
  let loser: Run | null = null;
  const settle = Promise.race([a.done().then((r) => ({ who: "a", r })), b.done().then((r) => ({ who: "b", r }))]);
  await waitFor("one installer at the held step", () => reachedPids().length >= 1);
  const ended = await settle;
  loser = ended.r;
  const winner = ended.who === "a" ? { id: "pair-b", proc: b } : { id: "pair-a", proc: a };
  expect(loser).toEqual({ code: 4, stdout: runningLine(winner.id), stderr: "" });
  expect(reachedPids()).toEqual([winner.proc.pid]);
  writeFileSync(join(aux, "go"), "");
  expect((await winner.proc.done()).code).toBe(0);
  expect(record()).toMatchObject({ attempt: winner.id, state: "succeeded" });
  expect(reachedPids()).toEqual([winner.proc.pid]);
}, 60_000);

test("a lock whose holder is dead is taken over, with no marker or temp file left", () => {
  mkdirSync(events, { mode: 0o700 });
  const dead = deadPid();
  writeFileSync(join(events, "install.lock"), `${JSON.stringify({ attempt: "old-1", pid: dead, token: "t", started_at: "2026-12-01T00:00:00.000Z" })}\n`);
  writeFileSync(join(events, "install-attempt.json"), `${JSON.stringify({ attempt: "old-1", pid: dead, image_ref: REF, state: "running", started_at: "2026-12-01T00:00:00.000Z", ended_at: null })}\n`);
  const out = run(["--attempt", "new-1"]);
  expect(out.code).toBe(0);
  expect(record()).toMatchObject({ attempt: "new-1", state: "succeeded" });
  expect(existsSync(join(events, "install.lock"))).toBe(false);
  expect(leftovers()).toEqual([]);
}, 60_000);

test("where /proc is absent, a live pid holds the lock: exit 4 with the holder's id, nothing changed", () => {
  mkdirSync(events, { mode: 0o700 });
  writeFileSync(join(events, "install.lock"), `${JSON.stringify({ attempt: "live-1", pid: process.pid, token: "t", started_at: "2026-12-01T00:00:00.000Z" })}\n`);
  const before = snapshot(home);
  const out = run(["--attempt", "new-3"]);
  expect(out).toEqual({ code: 4, stdout: runningLine("live-1"), stderr: "" });
  expect(snapshot(home)).toEqual(before);
}, 60_000);

for (const [cmdline, live] of [
  [["/opt/av-box/bin/bun", "--no-env-file", "install/install.ts", "--no-restart", "--attempt", "live-2"], true],
  [["/opt/av-box/bin/bun", "/opt/av-box/overlay/install/install.ts", "--attempt", "live-2"], true],
  [["/usr/bin/python3", "/opt/hermes/gateway.py"], false],
  [["/opt/av-box/bin/bun", "install/install.ts.bak"], false],
] as const) {
  test(`with /proc, a live pid whose cmdline is ${JSON.stringify(cmdline.join(" "))} ${live ? "holds the lock" : "is not an installer: taken over"}`, () => {
    const proc = join(aux, "proc");
    mkdirSync(join(proc, String(process.pid)), { recursive: true });
    writeFileSync(join(proc, String(process.pid), "cmdline"), `${cmdline.join("\0")}\0`);
    mkdirSync(events, { mode: 0o700 });
    writeFileSync(join(events, "install.lock"), `${JSON.stringify({ attempt: "live-2", pid: process.pid, token: "t", started_at: "2026-12-01T00:00:00.000Z" })}\n`);
    const out = run(["--attempt", "new-4"], { AV_TEST_PROC_ROOT: proc });
    if (live) expect(out).toEqual({ code: 4, stdout: runningLine("live-2"), stderr: "" });
    else {
      expect(out.code).toBe(0);
      expect(record()).toMatchObject({ attempt: "new-4", state: "succeeded" });
    }
  }, 60_000);
}

test("with /proc, a live pid with no /proc entry cannot be identified: it holds the lock, exit 4 with its id, nothing changed", () => {
  const proc = join(aux, "proc");
  mkdirSync(proc);
  mkdirSync(events, { mode: 0o700 });
  writeFileSync(join(events, "install.lock"), `${JSON.stringify({ attempt: "live-3", pid: process.pid, token: "t", started_at: "2026-12-01T00:00:00.000Z" })}\n`);
  const before = snapshot(home);
  const out = run(["--attempt", "new-5"], { AV_TEST_PROC_ROOT: proc });
  expect(out).toEqual({ code: 4, stdout: runningLine("live-3"), stderr: "" });
  expect(snapshot(home)).toEqual(before);
}, 60_000);

// ---- A holder that cannot be identified is alive: the lock is cleared only on a proven end ----
//
// Each holder is a real live process this test starts and ends by its saved pid; its /proc is a folder of
// the test's (install_attempt_probe.ts runs the calls with it), so the same cases run on a Mac and on Linux.

const PROBE = join(import.meta.dir, "install_attempt_probe.ts");
const HOLDER_ATTEMPT = "held-1";
const NOT_INSTALLER = "/bin/sleep\u000060\u0000";
const INSTALLER = "/opt/av-box/bin/bun\u0000install/install.ts\u0000--attempt\u0000held-1\u0000";
const asRoot = process.getuid?.() === 0;

function probe(proc: string, args: string[], extra: Record<string, string> = {}): unknown {
  const done = Bun.spawnSync(["bun", "--preload", PRELOAD, PROBE, ...args], {
    cwd: REPO, env: installEnv({ AV_TEST_PROC_ROOT: proc, ...extra }), stdout: "pipe", stderr: "pipe",
  });
  expect({ code: done.exitCode, stderr: done.stderr.toString() }).toEqual({ code: 0, stderr: "" });
  return JSON.parse(done.stdout.toString());
}

/** A live process for the test's body, ended by its saved pid (SIGTERM) however the body ends. */
function withLiveHolder(body: (pid: number) => void): void {
  const holder = Bun.spawn(["/bin/sleep", "60"], { stdout: "ignore", stderr: "ignore" });
  children.push({ pid: holder.pid, exited: holder.exited });
  try {
    body(holder.pid);
  } finally {
    process.kill(holder.pid, "SIGTERM");
  }
}

type CmdlineCase = "unreadable" | "absent" | "empty" | "past the bound" | "another program's" | "an installer's";

/** The test's /proc, holding `pid`'s cmdline as `how` says. */
function fakeProc(pid: number, how: CmdlineCase): string {
  const proc = join(aux, "proc");
  mkdirSync(proc);
  if (how === "absent") return proc;
  mkdirSync(join(proc, String(pid)));
  const path = join(proc, String(pid), "cmdline");
  const text = how === "empty" ? "" : how === "past the bound" ? `/bin/sleep\u0000${"6".repeat(1 << 16)}\u0000` : how === "an installer's" ? INSTALLER : NOT_INSTALLER;
  writeFileSync(path, text);
  if (how === "unreadable") chmodSync(path, 0o000);
  return proc;
}

function holderLock(pid: number): string {
  mkdirSync(events, { mode: 0o700 });
  const raw = `${JSON.stringify({ attempt: HOLDER_ATTEMPT, pid, token: "t", started_at: "2026-12-01T00:00:00.000Z" })}\n`;
  writeFileSync(join(events, "install.lock"), raw);
  return raw;
}

const UNKNOWN_CMDLINES: [CmdlineCase, string][] = [
  ["unreadable", `unreadable (mode 000${asRoot ? "; skipped: root reads it" : ""})`],
  ["absent", "absent (no /proc entry: the holder went away mid-read)"],
  ["empty", "empty (a process mid-exec)"],
  ["past the bound", "past the 64 KiB bound (read, but not whole)"],
];

for (const [how, name] of UNKNOWN_CMDLINES) {
  test.skipIf(how === "unreadable" && asRoot)(`a live holder whose cmdline is ${name} is alive: takeLock answers held: false with its id, the lock's bytes kept, no marker or temp file`, () => {
    withLiveHolder((pid) => {
      const proc = fakeProc(pid, how);
      const raw = holderLock(pid);
      expect(probe(proc, ["alive", String(pid)])).toBe(true);
      expect(probe(proc, ["take", events])).toEqual({ held: false, attempt: HOLDER_ATTEMPT });
      expect(readFileSync(join(events, "install.lock"), "utf8")).toBe(raw);
      expect(leftovers()).toEqual([]);
    });
  }, 60_000);
}

for (const [state, alive] of [["Z", false], ["X", false], ["S", true], ["R", true], ["", true]] as const) {
  test(`a holder whose cmdline is empty and whose /proc stat says ${state || "nothing readable"} ${alive ? "keeps the lock" : "has ended and only waits to be collected: takeLock takes the lock"}`, () => {
    withLiveHolder((pid) => {
      const proc = fakeProc(pid, "empty");
      // The name in the brackets may hold anything, a bracket and a letter too.
      writeFileSync(join(proc, String(pid), "stat"), state ? `${pid} (bun) S (x) ${state} 1 ${pid} ${pid} 0 -1 4194560 0 0\n` : "");
      const raw = holderLock(pid);
      expect(probe(proc, ["alive", String(pid)])).toBe(alive);
      expect(probe(proc, ["take", events])).toMatchObject(alive ? { held: false, attempt: HOLDER_ATTEMPT } : { held: true });
      if (alive) expect(readFileSync(join(events, "install.lock"), "utf8")).toBe(raw);
      else expect(readJson(join(events, "install.lock"))).toMatchObject({ attempt: "probe-1" });
      expect(leftovers()).toEqual([]);
    });
  }, 60_000);
}

test("control: a live holder whose cmdline is read whole and names another program is no installer: takeLock takes the lock", () => {
  withLiveHolder((pid) => {
    const proc = fakeProc(pid, "another program's");
    holderLock(pid);
    expect(probe(proc, ["alive", String(pid)])).toBe(false);
    expect(probe(proc, ["take", events])).toMatchObject({ held: true });
    expect(readJson(join(events, "install.lock"))).toMatchObject({ attempt: "probe-1" });
    expect(leftovers()).toEqual([]);
  });
}, 60_000);

test("control: a dead holder (kill answers ESRCH) is gone even where its old /proc entry names an installer: takeLock takes the lock", () => {
  const dead = deadPid();
  const proc = fakeProc(dead, "an installer's");
  holderLock(dead);
  expect(probe(proc, ["alive", String(dead)])).toBe(false);
  expect(probe(proc, ["take", events])).toMatchObject({ held: true });
  expect(readJson(join(events, "install.lock"))).toMatchObject({ attempt: "probe-1" });
  expect(leftovers()).toEqual([]);
}, 60_000);

// The holder's cmdline is another program's, so only the kill's answer can make it alive.
for (const [code, alive] of [["EINVAL", true], ["EIO", true], ["ESRCH", false], ["EPERM", false]] as const) {
  test(`a kill that fails with ${code} ${alive ? "is no answer: the holder is alive and keeps the lock" : code === "ESRCH" ? "is a gone holder: the lock is taken" : "is someone else's live process, judged by its cmdline (another program's): the lock is taken"}`, () => {
    withLiveHolder((pid) => {
      const proc = fakeProc(pid, "another program's");
      const raw = holderLock(pid);
      const env = { AV_TEST_KILL_ERROR: code };
      expect(probe(proc, ["alive", String(pid)], env)).toBe(alive);
      const taken = probe(proc, ["take", events], env);
      if (alive) {
        expect(taken).toEqual({ held: false, attempt: HOLDER_ATTEMPT });
        expect(readFileSync(join(events, "install.lock"), "utf8")).toBe(raw);
      } else {
        expect(taken).toMatchObject({ held: true });
        expect(readJson(join(events, "install.lock"))).toMatchObject({ attempt: "probe-1" });
      }
      expect(leftovers()).toEqual([]);
    });
  }, 60_000);
}

for (const [how, name] of UNKNOWN_CMDLINES) {
  test.skipIf(how === "unreadable" && asRoot)(`a takeover marker whose live maker's cmdline is ${name}: the clearer backs off, the lock keeps the dead bytes, the marker stays`, () => {
    withLiveHolder((maker) => {
      const proc = fakeProc(maker, how);
      mkdirSync(events, { mode: 0o700 });
      const lock = join(events, "install.lock");
      const dead = `${JSON.stringify({ attempt: "old-5", pid: deadPid(), token: "t5" })}\n`;
      const chain = `${lock}.takeover-${createHash("sha256").update(dead).digest("hex").slice(0, 32)}`;
      const marker = `${JSON.stringify({ pid: maker })}\n`;
      writeFileSync(lock, dead);
      writeFileSync(chain, marker);
      writeFileSync(join(aux, "dead.lock"), dead);
      expect(probe(proc, ["clear", events, join(aux, "dead.lock")])).toBe(null);
      expect([readFileSync(lock, "utf8"), readFileSync(chain, "utf8"), existsSync(`${chain}.1`)]).toEqual([dead, marker, false]);
      expect(leftovers()).toEqual([chain.slice(events.length + 1)]);
    });
  }, 60_000);
}

test("control: a takeover marker whose live maker's cmdline names another program is passed over: the dead lock and the marker are removed", () => {
  withLiveHolder((maker) => {
    const proc = fakeProc(maker, "another program's");
    mkdirSync(events, { mode: 0o700 });
    const lock = join(events, "install.lock");
    const dead = `${JSON.stringify({ attempt: "old-6", pid: deadPid(), token: "t6" })}\n`;
    const chain = `${lock}.takeover-${createHash("sha256").update(dead).digest("hex").slice(0, 32)}`;
    writeFileSync(lock, dead);
    writeFileSync(chain, `${JSON.stringify({ pid: maker })}\n`);
    writeFileSync(join(aux, "dead.lock"), dead);
    expect(probe(proc, ["clear", events, join(aux, "dead.lock")])).toBe(null);
    expect(existsSync(lock)).toBe(false);
    expect(leftovers()).toEqual([]);
  });
}, 60_000);

test("a lock naming the installer's own pid (a pid reused after a restart) is a dead holder, not install-running", () => {
  // A shell writes the lock with its own pid, then execs the installer, which keeps that pid.
  mkdirSync(events, { mode: 0o700 });
  const lock = join(events, "install.lock");
  const script = `printf '{"attempt":"self-1","pid":%s,"token":"t"}\\n' "$$" > "$1"; shift; exec "$@"`;
  const done = Bun.spawnSync(["/bin/sh", "-c", script, "sh", lock, ...command(["--attempt", "new-6"])], {
    cwd: REPO, env: installEnv(), stdout: "pipe", stderr: "pipe",
  });
  expect({ code: done.exitCode, stderr: done.stderr.toString() }).toEqual({ code: 0, stderr: "" });
  expect(record()).toMatchObject({ attempt: "new-6", pid: done.pid, state: "succeeded" });
}, 60_000);

// ---- A lock file that cannot be read is held; one that cannot be parsed is held until it is old ----

const BOUND_MS = UNPARSEABLE_LOCK_MAX_AGE_MS;
const TAKEOVER_LINE = /^install lock: unparseable, (\d+) bytes, (\d+) s old: taken over$/;

/** takeLock in the probe (no /proc: a live pid alone holds): its answer and its log lines (stderr). */
function probeTake(extra: Record<string, string> = {}): { answer: unknown; log: string[] } {
  const done = Bun.spawnSync(["bun", "--preload", PRELOAD, PROBE, "take", events], { cwd: REPO, env: installEnv(extra), stdout: "pipe", stderr: "pipe" });
  expect(done.exitCode).toBe(0);
  return { answer: JSON.parse(done.stdout.toString()), log: done.stderr.toString().split("\n").filter(Boolean) };
}

/** The lock file holding `raw`, its mtime `ageMs` ago (now when not given), or at `atSec` seconds since the epoch. */
function lockFile(raw: string, at: { ageMs?: number; atSec?: number } = {}): string {
  mkdirSync(events, { recursive: true, mode: 0o700 });
  const lock = join(events, "install.lock");
  writeFileSync(lock, raw);
  const t = at.atSec ?? (at.ageMs === undefined ? null : (Date.now() - at.ageMs) / 1000);
  if (t !== null) utimesSync(lock, t, t);
  return lock;
}

test.skipIf(asRoot)(`a lock file that cannot be read (mode 000${asRoot ? "; skipped: root reads it" : ""}) is held, however old and whatever it names: exit 4 with attempt null, its bytes kept, no marker or temp file`, () => {
  // Its bytes name a dead holder and it is past the age bound: read, it would be taken over at once.
  const raw = `${JSON.stringify({ attempt: "old-7", pid: deadPid(), token: "t" })}\n`;
  const lock = lockFile(raw, { ageMs: BOUND_MS + 60_000 });
  // The snapshot reads every file, so it is taken while the lock is readable (a mode change keeps the mtime).
  const before = snapshot(home);
  chmodSync(lock, 0o000);
  const out = run(["--attempt", "new-11"]);
  const taken = probeTake();
  const left = leftovers();
  chmodSync(lock, 0o644);
  expect(out).toEqual({ code: 4, stdout: runningLine(null), stderr: "" });
  expect(taken).toEqual({ answer: { held: false, attempt: null }, log: [] });
  expect(left).toEqual([]);
  expect(snapshot(home)).toEqual(before);
  expect(readFileSync(lock, "utf8")).toBe(raw);
}, 60_000);

test("a lock file past the 64 KiB read bound cannot be read whole: held with attempt null, however old, its bytes kept", () => {
  const raw = `${JSON.stringify({ attempt: "big-1", pid: deadPid(), token: "t", pad: "x".repeat(1 << 16) })}\n`;
  const lock = lockFile(raw, { ageMs: BOUND_MS + 60_000 });
  const before = snapshot(home);
  expect(probeTake()).toEqual({ answer: { held: false, attempt: null }, log: [] });
  expect(snapshot(home)).toEqual(before);
  expect(readFileSync(lock, "utf8")).toBe(raw);
}, 60_000);

test("a lock file removed between the lstat and the read is gone (a second lstat says so): the lock is then taken", () => {
  // Its bytes name a live holder, so only a read that found nothing and then no file can take the lock.
  lockFile(`${JSON.stringify({ attempt: "live-7", pid: process.pid, token: "t" })}\n`);
  const taken = probeTake({ AV_TEST_LOCK_VANISH: "1" });
  expect(taken).toEqual({ answer: { held: true, token: expect.stringMatching(/^[0-9a-f]{32}$/) }, log: [] });
  expect(readJson(join(events, "install.lock"))).toMatchObject({ attempt: "probe-1" });
  expect(leftovers()).toEqual([]);
}, 60_000);

const pidLock = (pid: unknown) => `${JSON.stringify({ attempt: "odd-1", pid, token: "t", started_at: "2026-12-01T00:00:00.000Z" })}\n`;

/** Locks that are read but cannot be parsed, and the attempt id each is refused with while young. */
const UNPARSEABLE: [string, string, string | null][] = [
  ["empty (a write cut at nothing)", "", null],
  ["half a JSON object cut inside the attempt id (a truncated write)", `{"attempt":"odd`, null],
  ["valid JSON that is an array", `[${pidLock(4242).trim()}]\n`, null],
  ["an object with pid \"12\"", pidLock("12"), "odd-1"],
  ["an object with pid 0", pidLock(0), "odd-1"],
  ["an object with pid -1", pidLock(-1), "odd-1"],
  ["an object with pid 1.5", pidLock(1.5), "odd-1"],
  ["an object with pid null", pidLock(null), "odd-1"],
  ["an object with no pid", `${JSON.stringify({ attempt: "odd-1", token: "t" })}\n`, "odd-1"],
];

for (const [name, raw, attempt] of UNPARSEABLE) {
  test(`a young lock that is ${name} is held: exit 4 with attempt ${JSON.stringify(attempt)}, its bytes kept, nothing left`, () => {
    lockFile(raw);
    const before = snapshot(home);
    expect(run(["--attempt", "new-7"])).toEqual({ code: 4, stdout: runningLine(attempt), stderr: "" });
    expect(snapshot(home)).toEqual(before);
    expect(leftovers()).toEqual([]);
  }, 60_000);

  test(`an old lock (the bound and 1 s) that is ${name} is taken over, after one log line naming its length and age only`, () => {
    lockFile(raw, { ageMs: BOUND_MS + 1000 });
    const taken = probeTake();
    expect(taken.answer).toMatchObject({ held: true });
    expect(readJson(join(events, "install.lock"))).toMatchObject({ attempt: "probe-1" });
    expect(taken.log.length).toBe(1);
    const [, bytes, age] = TAKEOVER_LINE.exec(taken.log[0]) ?? [];
    expect(Number(bytes)).toBe(Buffer.byteLength(raw));
    expect(Math.abs(Number(age) - (BOUND_MS + 1000) / 1000)).toBeLessThanOrEqual(1);
    expect(leftovers()).toEqual([]);
  }, 60_000);
}

test("a truncated lock that still carries a whole valid attempt id is refused with that id while young", () => {
  const raw = `{"attempt":"cut-1","pid":4`;
  lockFile(raw);
  expect(probeTake()).toEqual({ answer: { held: false, attempt: "cut-1" }, log: [] });
  expect(readFileSync(join(events, "install.lock"), "utf8")).toBe(raw);
  expect(leftovers()).toEqual([]);
}, 60_000);

test("an old unparseable lock through the installer: taken over, the install runs, exactly one line on stderr with no byte of the lock in it", () => {
  const raw = `{"attempt":"cut-2","pid":4`;
  lockFile(raw, { ageMs: BOUND_MS + 1000 });
  const out = run(["--attempt", "new-12"]);
  expect(out.code).toBe(0);
  const lines = out.stderr.split("\n").filter(Boolean);
  expect(lines).toEqual([expect.stringMatching(TAKEOVER_LINE)]);
  const [, bytes, age] = TAKEOVER_LINE.exec(lines[0]) ?? [];
  expect([Number(bytes), Math.abs(Number(age) - (BOUND_MS + 1000) / 1000) <= 1]).toEqual([raw.length, true]);
  expect(out.stdout).not.toContain("unparseable");
  expect(record()).toMatchObject({ attempt: "new-12", state: "succeeded" });
  expect(existsSync(join(events, "install.lock"))).toBe(false);
  expect(leftovers()).toEqual([]);
}, 60_000);

// The probe's clock is set (AV_TEST_NOW), so each age is exact to the millisecond.
const MTIME_SEC = Math.floor(Date.now() / 1000) - 3600;
for (const [name, nowMs, held] of [
  ["exactly at the bound: taken over", MTIME_SEC * 1000 + BOUND_MS, false],
  ["one second under the bound: held", MTIME_SEC * 1000 + BOUND_MS - 1000, true],
  ["an mtime the bound and 1 s in the future (a negative age): held", MTIME_SEC * 1000 - BOUND_MS - 1000, true],
  ["an age that is not finite (a clock that answers Infinity): held", Number.POSITIVE_INFINITY, true],
  ["an age that is not a number (a clock that answers NaN): held", Number.NaN, true],
] as const) {
  test(`an unparseable lock at ${name}`, () => {
    const raw = `{"attempt":"cut-3","pid":4`;
    lockFile(raw, { atSec: MTIME_SEC });
    const before = snapshot(home);
    const taken = probeTake({ AV_TEST_NOW: String(nowMs) });
    if (held) {
      expect(taken).toEqual({ answer: { held: false, attempt: "cut-3" }, log: [] });
      expect(snapshot(home)).toEqual(before);
    } else {
      expect(taken.answer).toMatchObject({ held: true });
      expect(taken.log).toEqual([`install lock: unparseable, ${raw.length} bytes, ${BOUND_MS / 1000} s old: taken over`]);
      expect(readJson(join(events, "install.lock"))).toMatchObject({ attempt: "probe-1" });
    }
    expect(leftovers()).toEqual([]);
  }, 60_000);
}

test("control: a young parseable lock with a dead pid is taken over at once, with no log line", () => {
  lockFile(`${JSON.stringify({ attempt: "old-8", pid: deadPid(), token: "t" })}\n`);
  expect(probeTake()).toEqual({ answer: { held: true, token: expect.any(String) }, log: [] });
  expect(readJson(join(events, "install.lock"))).toMatchObject({ attempt: "probe-1" });
  expect(leftovers()).toEqual([]);
}, 60_000);

test("control: an old parseable lock with a live installer is still refused with its id, with no log line", () => {
  const raw = `${JSON.stringify({ attempt: "live-8", pid: process.pid, token: "t" })}\n`;
  lockFile(raw, { ageMs: BOUND_MS + 60_000 });
  expect(probeTake()).toEqual({ answer: { held: false, attempt: "live-8" }, log: [] });
  expect(readFileSync(join(events, "install.lock"), "utf8")).toBe(raw);
  expect(leftovers()).toEqual([]);
}, 60_000);

test("a killed installer (SIGKILL by its saved pid) leaves state running with its dead pid and the lock; the next attempt proceeds", async () => {
  const first = start(["--attempt", "killed-1"]);
  const pid = first.pid;
  await waitFor("the held step", () => reachedPids().length === 1);
  process.kill(pid, "SIGKILL");
  const done = await first.done();
  expect(done.code).not.toBe(0);
  expect(record()).toEqual({ attempt: "killed-1", pid, image_ref: REF, state: "running", started_at: expect.stringMatching(ISO), ended_at: null });
  expect(readJson(join(events, "install.lock"))).toMatchObject({ attempt: "killed-1", pid });
  expect(existsSync(join(events, "installed-overlay-ref"))).toBe(false);

  const next = run(["--attempt", "after-1"]);
  expect({ code: next.code, stderr: next.stderr }).toEqual({ code: 0, stderr: "" });
  expect(record()).toMatchObject({ attempt: "after-1", image_ref: REF, state: "succeeded" });
  expect(readFileSync(join(events, "installed-overlay-ref"), "utf8")).toBe(`${REF}\n`);
  expect(existsSync(join(events, "install.lock"))).toBe(false);
  expect(leftovers()).toEqual([]);
}, 60_000);

// ---- Every record write is temp, fsync, rename (never in place) ----

test("the record is never written in place: an earlier attempt's, running and succeeded are each a new file renamed over the last (new inodes)", async () => {
  mkdirSync(events, { mode: 0o700 });
  const path = join(events, "install-attempt.json");
  writeFileSync(path, `${JSON.stringify({ attempt: "old-9", pid: deadPid(), image_ref: REF, state: "failed", started_at: "2026-12-01T00:00:00.000Z", ended_at: "2026-12-01T00:01:00.000Z" })}\n`, { mode: 0o600 });
  const earlier = statSync(path).ino;
  const first = start(["--attempt", "ino-1"]);
  await waitFor("the held step", () => reachedPids().length === 1);
  expect(record()).toMatchObject({ attempt: "ino-1", state: "running" });
  const running = statSync(path).ino;
  writeFileSync(join(aux, "go"), "");
  expect((await first.done()).code).toBe(0);
  expect(record()).toMatchObject({ attempt: "ino-1", state: "succeeded" });
  const ended = statSync(path).ino;
  // Each new file is made while the one it replaces still exists, so neighbours never share an inode.
  expect([running === earlier, ended === running]).toEqual([false, false]);
  expect(mode(path)).toBe(0o600);
  expect(leftovers()).toEqual([]);
}, 60_000);

// ---- The takeover's byte compare, and racers over dead locks ----

test("a clearer whose dead lock was replaced by a live one before its turn removes nothing (the takeover's byte compare)", () => {
  // The interleaving the compare exists for: racer B read the dead lock, racer A cleared it and linked its
  // own; B then wins the marker for the dead bytes. B must find other bytes and leave A's lock in place.
  mkdirSync(events, { mode: 0o700 });
  const lock = join(events, "install.lock");
  const dead = Buffer.from(`${JSON.stringify({ attempt: "old-1", pid: deadPid(), token: "t" })}\n`);
  const live = `${JSON.stringify({ attempt: "live-1", pid: process.pid, token: "u" })}\n`;
  writeFileSync(lock, live);
  clearDeadLock(events, lock, dead);
  expect(readFileSync(lock, "utf8")).toBe(live);
  expect(leftovers()).toEqual([]);
  // The same call while the lock still holds the dead bytes removes it.
  writeFileSync(lock, dead);
  clearDeadLock(events, lock, dead);
  expect(existsSync(lock)).toBe(false);
  expect(leftovers()).toEqual([]);
});

test("a dead clearer's marker is passed over, never removed while the dead lock may still be contended; the clearer that removes the lock removes it after", () => {
  // OV658 N1: removing a dead clearer's marker let two racers that both read it dead remove each other's fresh one.
  mkdirSync(events, { mode: 0o700 });
  const lock = join(events, "install.lock");
  const dead = Buffer.from(`${JSON.stringify({ attempt: "old-2", pid: deadPid(), token: "t2" })}\n`);
  const chain = `${lock}.takeover-${createHash("sha256").update(dead).digest("hex").slice(0, 32)}`;
  const killed = `${JSON.stringify({ pid: deadPid() })}\n`;
  writeFileSync(chain, killed);
  writeFileSync(`${chain}.1`, killed);
  // A racer with a stale view (the lock already another's) leaves both dead markers in place.
  const live = `${JSON.stringify({ attempt: "live-2", pid: process.pid, token: "u" })}\n`;
  writeFileSync(lock, live);
  clearDeadLock(events, lock, dead);
  expect(readFileSync(lock, "utf8")).toBe(live);
  expect([existsSync(chain), existsSync(`${chain}.1`), existsSync(`${chain}.2`)]).toEqual([true, true, false]);
  // While the lock holds the dead bytes: the clearer takes the third marker, removes the lock, then all three.
  writeFileSync(lock, dead);
  clearDeadLock(events, lock, dead);
  expect(existsSync(lock)).toBe(false);
  expect(leftovers()).toEqual([]);
});

// In this process /proc is the real one where it exists (Linux), and a shell's cmdline is no installer's.
test.skipIf(process.platform === "linux")("a marker whose maker is alive is left alone: the clearer backs off and removes nothing", () => {
  mkdirSync(events, { mode: 0o700 });
  const lock = join(events, "install.lock");
  const dead = Buffer.from(`${JSON.stringify({ attempt: "old-3", pid: deadPid(), token: "t3" })}\n`);
  const chain = `${lock}.takeover-${createHash("sha256").update(dead).digest("hex").slice(0, 32)}`;
  const other = Bun.spawn(["/bin/sh", "-c", "sleep 30"]);
  children.push({ pid: other.pid, exited: other.exited });
  try {
    writeFileSync(lock, dead);
    writeFileSync(chain, `${JSON.stringify({ pid: other.pid })}\n`);
    clearDeadLock(events, lock, dead);
    expect([readFileSync(lock, "utf8"), readFileSync(chain, "utf8"), existsSync(`${chain}.1`)]).toEqual([dead.toString(), `${JSON.stringify({ pid: other.pid })}\n`, false]);
  } finally {
    process.kill(other.pid, "SIGKILL");
  }
});

test("eight dead clearers' markers on one dead lock: attempt-setup-failed, the lock left in place", () => {
  mkdirSync(events, { mode: 0o700 });
  const lock = join(events, "install.lock");
  const dead = Buffer.from(`${JSON.stringify({ attempt: "old-4", pid: deadPid(), token: "t4" })}\n`);
  const chain = `${lock}.takeover-${createHash("sha256").update(dead).digest("hex").slice(0, 32)}`;
  writeFileSync(lock, dead);
  for (let i = 0; i < 8; i++) writeFileSync(i === 0 ? chain : `${chain}.${i}`, `${JSON.stringify({ pid: deadPid() })}\n`);
  expect(() => clearDeadLock(events, lock, dead)).toThrow("attempt-setup-failed");
  expect(readFileSync(lock, "utf8")).toBe(dead.toString());
  expect(existsSync(`${chain}.8`)).toBe(false);
});

test("racers: 4 processes over 240 folders (a dead lock, an old unparseable lock, a dead lock with a dead clearer's marker, no lock): every folder has exactly one holder", async () => {
  const ROUNDS = 240;
  const RACERS = 4;
  const PERIOD_MS = 40;
  const race = join(base, "race");
  const kinds = ["dead", "garbage", "dead+marker", "none"] as const;
  for (let r = 0; r < ROUNDS; r++) {
    const dir = join(race, String(r));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const kind = kinds[r % kinds.length];
    if (kind === "none") continue;
    const raw = kind === "garbage" ? "not json" : `${JSON.stringify({ attempt: `old-${r}`, pid: deadPid(), token: `t${r}` })}\n`;
    const lock = join(dir, "install.lock");
    writeFileSync(lock, raw);
    if (kind === "garbage") {
      // Unparseable locks are held until they are old: these are past the bound.
      const t = (Date.now() - UNPARSEABLE_LOCK_MAX_AGE_MS - 60_000) / 1000;
      utimesSync(lock, t, t);
    }
    if (kind === "dead+marker") {
      const hash = createHash("sha256").update(raw).digest("hex").slice(0, 32);
      writeFileSync(`${lock}.takeover-${hash}`, `${JSON.stringify({ pid: deadPid() })}\n`);
    }
  }
  const env = installEnv();
  const racers = Array.from({ length: RACERS }, (_, i) => {
    const proc = Bun.spawn(["bun", "--preload", PRELOAD, RACER, race, String(ROUNDS), String(PERIOD_MS), String(i)], {
      cwd: REPO, env, stdout: "ignore", stderr: "pipe",
    });
    const err = new Response(proc.stderr).text();
    children.push({ pid: proc.pid, exited: proc.exited });
    return { proc, err };
  });
  await waitFor("every racer ready", () => Array.from({ length: RACERS }, (_, i) => existsSync(join(race, `ready-${i}`))).every(Boolean), 60_000);
  writeFileSync(join(race, "go.tmp"), String(Date.now() + 200));
  renameSync(join(race, "go.tmp"), join(race, "go"));
  // Every racer stays alive, holding what it won, until all their lines are read: a racer reaped after its
  // last round would be a dead holder that a late racer in that round rightly takes over.
  const outs: string[] = [];
  try {
    const outPath = (i: number) => join(race, `out-${i}`);
    await waitFor("every racer's lines", () => Array.from({ length: RACERS }, (_, i) => existsSync(outPath(i))).every(Boolean), 150_000);
    for (let i = 0; i < RACERS; i++) outs.push(readFileSync(outPath(i), "utf8"));
  } finally {
    writeFileSync(join(race, "done"), "");
  }
  const codes = await Promise.all(racers.map((r) => r.proc.exited));
  expect({ codes, stderr: (await Promise.all(racers.map((r) => r.err))).join("") }).toEqual({ codes: Array(RACERS).fill(0), stderr: "" });

  const holders = new Array<number>(ROUNDS).fill(0);
  const faults: string[] = [];
  for (const out of outs) {
    const lines = out.split("\n").filter(Boolean);
    expect(lines.length).toBe(ROUNDS);
    for (const line of lines) {
      const [round, word] = line.split(" ");
      if (word === "1") holders[Number(round)]++;
      else if (word !== "0") faults.push(line);
    }
  }
  const wrong = holders.flatMap((n, r) => (n === 1 ? [] : [`round ${r} (${kinds[r % kinds.length]}): ${n} holders`]));
  expect({ wrong, faults }).toEqual({ wrong: [], faults: [] });
  // Every folder ends with one lock, its holder's, and nothing else of the takeover.
  for (let r = 0; r < ROUNDS; r++) {
    const left = readdirSync(join(race, String(r))).filter((n) => n.endsWith(".tmp") || n.includes(".takeover-"));
    expect([r, left]).toEqual([r, []]);
  }
}, 180_000);
