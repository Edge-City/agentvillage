#!/usr/bin/env bun
/**
 * v3 sleep mode commands (docs/sleep-mode.md): what the control plane execs on a
 * box that is stopped or suspended most of the day (`AV_SLEEP_MODE`). Run from
 * the overlay checkout with HERMES_HOME set to the tenant's home, as
 * install/jobs.ts is:
 *
 *   bun install/sleep.ts wake               at box start or resume: the knowledge sync, when stale
 *   bun install/sleep.ts quiesce            before suspend or stop: the last backup and events, bounded
 *
 * Every command prints exactly one line of JSON on stdout; everything else
 * goes to stderr. Exit codes: 0 done; 1 a step failed; 2 refused before
 * anything changed; 4 `busy` (another job command holds the jobs lock).
 * `wake` and `quiesce` always exit 0: neither may hold up a wake or a sleep.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { resolveHermesPython } from "./install_approval";
import { hermesHome } from "./paths";
import { type SyncResult, runKnowledgeSync } from "../skills/edge-india/scripts/knowledge-sync";

/** Exit codes, as install/jobs.ts. */
export const EXIT = { done: 0, failed: 1, refused: 2, busy: 4 } as const;

export interface Result {
  code: number;
  out: Record<string, unknown>;
}

const ok = (out: Record<string, unknown>): Result => ({ code: EXIT.done, out: { ok: true, ...out } });
const refused = (error: string, extra: Record<string, unknown> = {}): Result => ({ code: EXIT.refused, out: { ok: false, error, ...extra } });
const failed = (error: string, extra: Record<string, unknown> = {}): Result => ({ code: EXIT.failed, out: { ok: false, error, ...extra } });

// ── wake ────────────────────────────────────────────────────────────────────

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

/** At a wake: run the knowledge sync once when its last run is over KNOWLEDGE_STALE_MS old (or never ran, or is over a minute in the future). */
export async function wakeCommand(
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
    if (command === "wake" && rest.length === 0) return await wakeCommand(home);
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
