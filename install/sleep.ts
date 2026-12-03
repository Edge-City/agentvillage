#!/usr/bin/env bun
/**
 * v3 sleep mode commands (docs/sleep-mode.md): what the control plane execs on a
 * box that is stopped or suspended most of the day (`AV_SLEEP_MODE`). Run from
 * the overlay checkout with HERMES_HOME set to the tenant's home, as
 * install/jobs.ts is:
 *
 *   bun install/sleep.ts wake --pack-set <set> --pack-url <url> --pack-sha <sha256>
 *                                           at box start or resume: the community pack at that pinned version
 *   bun install/sleep.ts wake --pack-set <set> --pack none
 *                                           the same, when the community has no pack: the set is switched off
 *   bun install/sleep.ts wake               no pack: under sleep mode no knowledge sync at all
 *   bun install/sleep.ts quiesce            before suspend or stop: the last backup and events, bounded
 *
 * Every command prints exactly one line of JSON on stdout; everything else
 * goes to stderr. Exit codes: 0 done; 1 a step failed; 2 refused before
 * anything changed; 4 `busy` (another job command holds the jobs lock).
 * `wake` and `quiesce` always exit 0: neither may hold up a wake or a sleep.
 *
 * A bare `wake` with sleep mode off (today's boxes) is as it was before the
 * pack arguments existed (the Edge India sync when stale). Pack arguments are
 * honoured whatever the switch says, and with them the unpinned sync never runs.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { sleepModeOn } from "./config";
import { resolveHermesPython } from "./install_approval";
import { hermesHome } from "./paths";
import {
  PIN_SHA256_RE,
  type RetireResult,
  SET_NAME_RE,
  STATE_FILE,
  type SyncOptions,
  type SyncResult,
  currentSetDir,
  pinUrlNamesCommit,
  retireKnowledgeSet,
  runKnowledgeSync,
  snapshotSource,
} from "../skills/edge-india/scripts/knowledge-sync";

/** Exit codes, as install/jobs.ts. */
export const EXIT = { done: 0, failed: 1, refused: 2, busy: 4 } as const;

export interface Result {
  code: number;
  out: Record<string, unknown>;
}

const ok = (out: Record<string, unknown>): Result => ({ code: EXIT.done, out: { ok: true, ...out } });
const refused = (error: string, extra: Record<string, unknown> = {}): Result => ({ code: EXIT.refused, out: { ok: false, error, ...extra } });
const failed = (error: string, extra: Record<string, unknown> = {}): Result => ({ code: EXIT.failed, out: { ok: false, error, ...extra } });

// ── wake, sleep mode off: the Edge India sync when stale ─────────────────────

/** The knowledge copy is refreshed at a wake when its last sync attempt is older than this (the old job's period). */
export const KNOWLEDGE_STALE_MS = 30 * 60_000;

/**
 * When the knowledge sync last ran, as epoch ms, or null when never: the
 * newer of `knowledge/edge-india/_sync.json`'s `checked_at` (the last run
 * that confirmed the copy) and the time `av-events/knowledge/sync.jsonl` was
 * last written (every run appends one line, a failed one too, so an upstream
 * that keeps failing is retried once per period, not at every wake).
 */
export function knowledgeLastSync(home: string): number | null {
  const times: number[] = [];
  try {
    const state = JSON.parse(readFileSync(join(home, "knowledge", "edge-india", "_sync.json"), "utf8")) as { checked_at?: unknown };
    const at = typeof state.checked_at === "string" ? Date.parse(state.checked_at) : NaN;
    if (Number.isFinite(at)) times.push(at);
  } catch {
    // no copy yet, or unreadable: the log alone decides
  }
  try {
    times.push(statSync(join(home, "av-events", "knowledge", "sync.jsonl")).mtimeMs);
  } catch {
    // never ran
  }
  return times.length ? Math.max(...times) : null;
}

/**
 * Sleep mode off: run the (unpinned) knowledge sync once when its last run is
 * over KNOWLEDGE_STALE_MS old (or never ran, or is over a minute in the
 * future). This is `wake` as it was before the pack arguments.
 */
export async function staleWake(
  home: string,
  now: Date = new Date(),
  sync: (home: string) => Promise<SyncResult> = (h) => runKnowledgeSync({ home: h }),
): Promise<Result> {
  const last = knowledgeLastSync(home);
  const age = last === null ? null : now.getTime() - last;
  // A file time a hair ahead of Date.now() (sub-millisecond mtimes) is fresh; an hour ahead (a clock set back) is not.
  if (age !== null && age > -60_000 && age < KNOWLEDGE_STALE_MS) return ok({ knowledgeSync: "fresh", ageS: Math.floor(age / 1000) });
  try {
    const result = await sync(home);
    return ok({ knowledgeSync: result.status, reason: result.reason });
  } catch {
    return ok({ knowledgeSync: "failed", reason: "error" });
  }
}

// ── wake, sleep mode on: the community pack from the command line ────────────

export type PackArgs =
  | { kind: "bare" }
  | { kind: "pin"; set: string; url: string; sha: string }
  | { kind: "off"; set: string }
  | { kind: "invalid"; code: string };

const PACK_FLAGS = new Set(["--pack-set", "--pack-url", "--pack-sha", "--pack"]);

/**
 * The pack arguments, strictly: `--flag value` pairs (no `--flag=value`), each
 * flag at most once, and exactly one of the two forms
 *   --pack-set <set> --pack-url <url> --pack-sha <64 lowercase hex>
 *   --pack-set <set> --pack none
 * in any order. The set follows the provider id rule; the URL must pass the
 * sync's own fetch allowlist (no extra hosts) and name a commit (its ref is 40
 * hex); anything else is `invalid` with a code, and nothing is synced.
 */
export function parsePackArgs(args: string[]): PackArgs {
  const invalid = (code: string): PackArgs => ({ kind: "invalid", code });
  if (args.length === 0) return { kind: "bare" };
  const seen = new Map<string, string>();
  for (let at = 0; at < args.length; at += 2) {
    const flag = args[at]!;
    if (!PACK_FLAGS.has(flag)) return invalid("unknown-argument");
    if (seen.has(flag)) return invalid("duplicate-argument");
    const value = args[at + 1];
    if (value === undefined || value.startsWith("--")) return invalid("missing-value");
    seen.set(flag, value);
  }
  const set = seen.get("--pack-set");
  const url = seen.get("--pack-url");
  const sha = seen.get("--pack-sha");
  const pack = seen.get("--pack");
  if (set === undefined) return invalid("no-pack-set");
  if (!SET_NAME_RE.test(set)) return invalid("bad-pack-set");
  if (pack !== undefined) {
    if (pack !== "none") return invalid("bad-pack-value");
    if (url !== undefined || sha !== undefined) return invalid("pack-none-with-url");
    return { kind: "off", set };
  }
  if (url === undefined && sha === undefined) return invalid("no-pack");
  if (url === undefined) return invalid("sha-without-url");
  if (sha === undefined) return invalid("url-without-sha");
  if (!PIN_SHA256_RE.test(sha)) return invalid("bad-pack-sha");
  const source = snapshotSource(url, new Set());
  if (!source.ok) return invalid("bad-pack-url");
  if (!pinUrlNamesCommit(source.manifest)) return invalid("pack-url-not-commit");
  return { kind: "pin", set, url, sha };
}

/** The manifest sha256 the box's copy of a set was written at (its `_sync.json`), or null. */
export function heldPackSha(home: string, set: string): string | null {
  try {
    const state = JSON.parse(readFileSync(join(currentSetDir(home, set), STATE_FILE), "utf8")) as { manifest_sha256?: unknown };
    return typeof state.manifest_sha256 === "string" && PIN_SHA256_RE.test(state.manifest_sha256) ? state.manifest_sha256 : null;
  } catch {
    return null;
  }
}

export interface WakeDeps {
  now?: Date;
  /** Sleep mode; default `sleepModeOn()` (the environment, else `$HERMES_HOME/.env`). */
  sleep?: boolean;
  /** Off: the unpinned sync (tests). */
  sync?: (home: string) => Promise<SyncResult>;
  /** On: the pinned sync (tests). */
  packSync?: (options: SyncOptions) => Promise<SyncResult>;
  /** On: `--pack none` (tests). */
  retire?: (options: { home: string; set: string }) => Promise<RetireResult>;
}

/**
 * `wake [pack arguments]`. Always exit 0. With pack arguments the pack path
 * runs whatever the sleep-mode switch says, and the unpinned sync never does;
 * a bare wake runs the old stale-rule sync with sleep mode off and nothing with
 * it on. The line keeps `knowledgeSync` (and `reason`) and, except on a bare
 * wake with sleep mode off (exactly as before), gains
 * `pack: {set?, status, sha, code?}`: `status` is `current` (the box holds the
 * pinned version), `failed`, `off`, `none` (no pack argument) or `invalid`
 * (the arguments; `code` says how); `sha` is the manifest sha256 the box's
 * copy of the set now holds, or null.
 */
export async function wakeCommand(home: string, args: string[] = [], deps: WakeDeps = {}): Promise<Result> {
  if (args.length === 0) {
    // A bare wake: the switch decides. Off (today's boxes): exactly as before. On: nothing is synced
    // (no fallback to .env or the Edge City India default).
    const sleep = deps.sleep ?? sleepModeOn();
    if (!sleep) return staleWake(home, deps.now ?? new Date(), deps.sync);
    return ok({ knowledgeSync: "no-pack", pack: { status: "none", sha: null } });
  }
  // A wake that names a pack, valid or not, never runs the unpinned sync, whatever AV_SLEEP_MODE says
  // (the switch can come from the agent-writable .env): the caller, the control plane, named the pack.
  const parsed = parsePackArgs(args);
  if (parsed.kind === "bare") return ok({ knowledgeSync: "no-pack", pack: { status: "none", sha: null } });
  if (parsed.kind === "invalid") {
    return ok({ knowledgeSync: "refused", reason: parsed.code, pack: { status: "invalid", code: parsed.code, sha: null } });
  }
  const { set } = parsed;
  if (parsed.kind === "off") {
    let retired: RetireResult;
    try {
      retired = await (deps.retire ?? retireKnowledgeSet)({ home, set });
    } catch {
      retired = { status: "failed", reason: "error" };
    }
    const sha = heldPackSha(home, set);
    const pack = retired.status === "off" ? { set, status: "off", sha } : { set, status: "failed", code: retired.reason, sha };
    return ok({ knowledgeSync: retired.status, reason: retired.reason, pack });
  }
  let result: SyncResult;
  try {
    result = await (deps.packSync ?? runKnowledgeSync)({ home, set, pin: { url: parsed.url, manifestSha256: parsed.sha } });
  } catch {
    result = { status: "failed", reason: "error", files: 0, bytes: 0, sha256: null, fetched_at: "" };
  }
  const sha = heldPackSha(home, set);
  const current = (result.status === "ok" || result.status === "unchanged") && sha === parsed.sha;
  const pack = current ? { set, status: "current", sha } : { set, status: "failed", code: result.reason, sha };
  return ok({ knowledgeSync: result.status, reason: result.reason, pack });
}

// ── quiesce ─────────────────────────────────────────────────────────────────

/** quiesce's budget: the Python step's own (`--budget`), and this process kills it QUIESCE_KILL_GRACE_MS later. */
export const QUIESCE_BUDGET_S = 20;
export const QUIESCE_KILL_GRACE_MS = 5_000;

const QUIESCE_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "plugins", "av-events", "quiesce.py");

/**
 * Before a suspend or stop: the av-events plugin's last memory backup and its
 * pending events, through `plugins/av-events/quiesce.py` in Hermes's Python.
 * Always exit 0 within QUIESCE_BUDGET_S plus QUIESCE_KILL_GRACE_MS: a hung
 * Python is killed (SIGKILL) and reported `timeout`. Whatever is not sent
 * stays on disk for the next process, so a skipped quiesce loses nothing that
 * is not lost today.
 */
export function quiesceCommand(
  home: string,
  python: string | null = process.env.AV_QUIESCE_PYTHON?.trim() || resolveHermesPython() || "python3",
  budgetS: number = QUIESCE_BUDGET_S,
  script: string = QUIESCE_SCRIPT,
): Result {
  if (!python) return ok({ quiesce: "no-python" });
  if (!existsSync(script)) return ok({ quiesce: "no-script" });
  const child = spawnSync(python, [script, "--budget", String(budgetS)], {
    env: { ...process.env, HERMES_HOME: home },
    stdio: ["ignore", "pipe", "inherit"],
    encoding: "utf8",
    timeout: budgetS * 1000 + QUIESCE_KILL_GRACE_MS,
    killSignal: "SIGKILL",
    maxBuffer: 64 * 1024,
  });
  if (child.error && (child.error as NodeJS.ErrnoException).code === "ETIMEDOUT") return ok({ quiesce: "timeout" });
  if (child.error) return ok({ quiesce: "no-python" });
  const last = (child.stdout ?? "").trim().split("\n").at(-1) ?? "";
  try {
    const parsed = JSON.parse(last) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return ok({ quiesce: "done", ...(parsed as Record<string, unknown>), ok: true });
  } catch {
    // fall through
  }
  return ok({ quiesce: "unknown", exit: child.status });
}

// ── main ────────────────────────────────────────────────────────────────────

/** Commands that always exit 0: a fault is reported as `{"<command>": "fault"}`. */
const NEVER_FAIL = new Set(["wake", "quiesce"]);

export async function runSleepCommand(argv: string[], home: string = hermesHome()): Promise<Result> {
  const [command, ...rest] = argv;
  try {
    if (command === "wake") return await wakeCommand(home, rest);
    if (command === "quiesce" && rest.length === 0) return quiesceCommand(home);
    return refused("unknown-command");
  } catch {
    return NEVER_FAIL.has(command ?? "") ? ok({ [command!]: "fault" }) : failed("fault");
  }
}

if (import.meta.main) {
  // stdout carries only the one result line.
  console.log = console.error;
  const result = await runSleepCommand(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify(result.out)}\n`, () => process.exit(result.code));
}
