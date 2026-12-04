/**
 * The redaction seam (Discord spec v2.2 D15 "Redaction before the offer", 7.5b, T-A20). Every row the pusher sends
 * passes the data repo's own redaction (agentvillage-data `src/archive/redact.ts`, rule set `archive_redaction_v5`:
 * signed capabilities in Index and portal links cut, one-time sign-in links cut, compaction summaries dropped, the
 * village-memory profile dropped). That module is private and is never in this public repo, in any branch (lead
 * ANSWER L73733). The box gets it at install from the control plane, over the channel it already authenticates on
 * (the archive intake's relay signature: `archive_redaction_install.ts`), into `$HERMES_HOME/archive-redact/`.
 *
 * REDACTION_PIN below is the image's manifest of it: each file's sha256 (a hash, not the code). The module is used
 * only when every file's bytes hash to its pin and it names REDACTION_PIN.rule; the bytes that were hashed are the
 * bytes loaded (copied into a fresh private directory first, so a file changed after the check is never imported).
 * Otherwise the seam answers an error code and the pusher sends no row: it still offers (an offer carries no text)
 * and still discards what an answer does not take, but a batch with rows to send is held, its mark unmoved. Text
 * leaves the box redacted, never raw.
 *
 * THE MODULE SHA. Every batch names the module that redacted it (`redaction_sha` on the rows request), and the control
 * plane refuses any other (422 `redaction_pin_mismatch`). One digest, computed the same way on both sides:
 *   module_sha = hex SHA-256 of the UTF-8 bytes of, for each pinned file IN PIN ORDER, the line "<file> <sha256>\n"
 *                (the file's name, one space, its 64 lowercase hex sha256, a newline), then one last line
 *                "rule <rule>\n".
 * Here it is computed from the files readPinned verified (each file's sha256 taken from the bytes read, never from a
 * constant alone: `moduleSha`); the control plane computes it from the pin it serves. For the pin below it is
 * e34f25f2a9330db11868bb51d1bb8c6d77c283d6661bbfba21c840d93a9f2e20 (the tests pin that hex on both sides).
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { hermesHome } from "./paths";

export interface RedactionPin {
  rule: string;
  data_commit: string;
  /** The file the module is imported from; it imports the others beside it. */
  entry: string;
  files: readonly { file: string; sha256: string }[];
}

/** The data repo's module at data main 627594c9 (3 Dec 2026), as the control plane serves it (its archive-redaction-module.js PIN). */
export const REDACTION_PIN: RedactionPin = Object.freeze({
  rule: "archive_redaction_v5",
  data_commit: "627594c99e4f28b4f251c0ea60518c7fed3e0a7c",
  entry: "redact.ts",
  files: Object.freeze([
    Object.freeze({ file: "redact.ts", sha256: "ad1bba455838d10edb36495e9168b35c93988735d1b134f433832b69b26e1771" }),
    Object.freeze({ file: "dashboard.ts", sha256: "0ce5a812e318e75318b8179f48b3966596a739659957b0404a98953880b0c487" }),
  ]),
});

/** Where the install step puts the module, under the home. */
export const REDACTION_REL = "archive-redact";
export const redactionDir = (home: string = hermesHome()): string => join(home, REDACTION_REL);

/** One message's decision, as `redactTranscript` returns it (only the fields the pusher reads). */
export interface RedactionDecision {
  kept: Record<string, unknown> | null;
  rule: string | null;
  split: boolean;
  withheld: boolean;
  urls_stripped: number;
}

export interface Redaction {
  rule: string;
  /** The module sha (above) of the files this module was loaded from. */
  sha: string;
  transcript(messages: readonly Record<string, unknown>[]): RedactionDecision[];
}

/**
 * Why the box's own copy of the module cannot be loaded. `redaction_module_pin_mismatch` (review-b VERDICT L74480 N7):
 * a copy on disk whose bytes are not the pin's; named apart from the control plane's 422 `redaction_pin_mismatch` (a
 * batch whose module sha is not the one the cp serves), which the box reports as `http_422_redaction_pin_mismatch`.
 */
export type RedactionUnavailable = "redaction_missing" | "redaction_module_pin_mismatch" | "redaction_rule_mismatch" | "redaction_load_failed";

const sha256hex = (b: Buffer): string => createHash("sha256").update(b).digest("hex");

/**
 * The module sha (the definition above) of `files`, in their order: each file's name and the sha256 of its bytes, then
 * the rule.
 */
export function moduleSha(rule: string, files: readonly { file: string; bytes: Buffer }[]): string {
  return sha256hex(Buffer.from(`${files.map((f) => `${f.file} ${sha256hex(f.bytes)}\n`).join("")}rule ${rule}\n`, "utf8"));
}

/** Each pinned file's bytes from `dir`, checked against its pin, or why not. */
export function readPinned(dir: string, pin: RedactionPin = REDACTION_PIN): Map<string, Buffer> | { error: "redaction_missing" | "redaction_module_pin_mismatch" } {
  const out = new Map<string, Buffer>();
  for (const f of pin.files) {
    let bytes: Buffer;
    try {
      bytes = readFileSync(join(dir, f.file));
    } catch {
      return { error: "redaction_missing" };
    }
    if (sha256hex(bytes) !== f.sha256) return { error: "redaction_module_pin_mismatch" };
    out.set(f.file, bytes);
  }
  return out;
}

/** The installed module, checked against its pin, or why not. */
export async function loadRedaction(dir: string = redactionDir(), pin: RedactionPin = REDACTION_PIN): Promise<Redaction | { error: RedactionUnavailable }> {
  const files = readPinned(dir, pin);
  if (!(files instanceof Map)) return files;
  // Import the bytes that were hashed: a fresh private copy, removed once the module is loaded.
  const copy = mkdtempSync(join(tmpdir(), "av-archive-redact-"));
  let mod: { REDACTION_RULE?: unknown; redactTranscript?: unknown };
  try {
    for (const [name, bytes] of files) writeFileSync(join(copy, name), bytes, { mode: 0o600, flag: "wx" });
    mod = await import(join(copy, pin.entry));
  } catch {
    return { error: "redaction_load_failed" };
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
  if (mod.REDACTION_RULE !== pin.rule || typeof mod.redactTranscript !== "function") return { error: "redaction_rule_mismatch" };
  const transcript = mod.redactTranscript as (m: readonly Record<string, unknown>[]) => RedactionDecision[];
  // the sha of the bytes verified and loaded, in pin order (Map keeps readPinned's order)
  const sha = moduleSha(pin.rule, [...files].map(([file, bytes]) => ({ file, bytes })));
  return { rule: pin.rule, sha, transcript: (messages) => transcript(messages) };
}
