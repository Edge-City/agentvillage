/**
 * The redaction seam (Discord spec v2.2 D15 "Redaction before the offer", 7.5b, T-A20). Every row the pusher sends
 * passes the data repo's own redaction (agentvillage-data `src/archive/redact.ts`, rule set `archive_redaction_v5`:
 * signed capabilities in Index and portal links cut, one-time sign-in links cut, compaction summaries dropped, the
 * village-memory profile dropped), from a byte copy of that module vendored at a pinned version in
 * `install/vendor/archive-redact/` (with `dashboard.ts`, the one class the module imports, `ArchiveError`).
 *
 * The copy is used only when its bytes hash to REDACTION_PIN.sha256 and it names REDACTION_PIN.rule. Otherwise the
 * seam answers an error code, and the pusher sends no row: it still offers (an offer carries no text) and still
 * discards what an answer does not take, but a batch with rows to send is held, its mark unmoved, until a copy that
 * passes is in the overlay. Nothing is ever sent unredacted.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The data repo's module at data main 627594c9 (3 Dec 2026), its sha256 and the rule set it names. */
export const REDACTION_PIN = Object.freeze({
  file: "redact.ts",
  data_commit: "627594c99e4f28b4f251c0ea60518c7fed3e0a7c",
  data_path: "src/archive/redact.ts",
  sha256: "ad1bba455838d10edb36495e9168b35c93988735d1b134f433832b69b26e1771",
  rule: "archive_redaction_v5",
});

export const REDACTION_VENDOR_DIR = join(dirname(fileURLToPath(import.meta.url)), "vendor", "archive-redact");

/** One message's decision, as the vendored `redactTranscript` returns it (only the fields the pusher reads). */
export interface RedactionDecision {
  kept: Record<string, unknown> | null;
  rule: string | null;
  split: boolean;
  withheld: boolean;
  urls_stripped: number;
}

export interface Redaction {
  rule: string;
  transcript(messages: readonly Record<string, unknown>[]): RedactionDecision[];
}

export type RedactionUnavailable = "redaction_missing" | "redaction_pin_mismatch" | "redaction_rule_mismatch" | "redaction_load_failed";

/** The vendored module, checked against its pin, or why not. */
export async function loadRedaction(dir: string = REDACTION_VENDOR_DIR): Promise<Redaction | { error: RedactionUnavailable }> {
  const path = join(dir, REDACTION_PIN.file);
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch {
    return { error: "redaction_missing" };
  }
  if (createHash("sha256").update(bytes).digest("hex") !== REDACTION_PIN.sha256) return { error: "redaction_pin_mismatch" };
  let mod: { REDACTION_RULE?: unknown; redactTranscript?: unknown };
  try {
    mod = await import(path);
  } catch {
    return { error: "redaction_load_failed" };
  }
  if (mod.REDACTION_RULE !== REDACTION_PIN.rule || typeof mod.redactTranscript !== "function") return { error: "redaction_rule_mismatch" };
  const transcript = mod.redactTranscript as (m: readonly Record<string, unknown>[]) => RedactionDecision[];
  return { rule: REDACTION_PIN.rule, transcript: (messages) => transcript(messages) };
}
