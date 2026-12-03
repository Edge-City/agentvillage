#!/usr/bin/env bun
/**
 * v3 sleep mode commands (docs/sleep-mode.md): what the control plane execs on a
 * box that is stopped or suspended most of the day (`AV_SLEEP_MODE`). Run from
 * the overlay checkout with HERMES_HOME set to the tenant's home, as
 * install/jobs.ts is:
 *
 *   bun install/sleep.ts wake               at box start or resume: the knowledge sync, when stale
 *
 * Every command prints exactly one line of JSON on stdout; everything else
 * goes to stderr. Exit codes: 0 done; 1 a step failed; 2 refused before
 * anything changed; 4 `busy` (another job command holds the jobs lock).
 * `wake` always exits 0: it may not hold up a wake.
 */

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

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

// ── main ────────────────────────────────────────────────────────────────────

/** Commands that always exit 0: a fault is reported as `{"<command>": "fault"}`. */
const NEVER_FAIL = new Set(["wake"]);

export async function runSleepCommand(argv: string[], home: string = hermesHome()): Promise<Result> {
  const [command, ...rest] = argv;
  try {
    if (command === "wake" && rest.length === 0) return await wakeCommand(home);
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
