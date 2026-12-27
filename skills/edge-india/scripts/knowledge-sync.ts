#!/usr/bin/env bun
/**
 * Edge India knowledge sync: the script of the no_agent cron job
 * "Edge — knowledge sync" (install/install_index.ts), run every 30 minutes
 * through the shim `skills/edge-india/scripts/shims/agentvillage_knowledge_sync.sh`.
 * No model takes part. It copies the published Edge City India snapshot (the
 * wiki, website and newsletter, indexed into Markdown upstream) onto the
 * agent's disk, so the `edge-india` skill reads a local copy and the agent
 * never fetches inside a resident's turn.
 *
 *   KNOWLEDGE_SNAPSHOT_URL  the snapshot's manifest.json. No line (or, with no
 *     `.env` file, no variable): the built-in DEFAULT_SNAPSHOT_URL, Edge City's
 *     mirror in this repo (kept by sync-edge-india-references.yml):
 *     https://raw.githubusercontent.com/Edge-City/agentvillage/main/skills/edge-india/references/manifest.json
 *     The mirror moves only when a person merges: its workflow checks the
 *     upstream indexer (`p2p-lanes/edge-agent-skill`, branch `main`) every 15
 *     minutes and forwards a change as one pull request (branch
 *     `bot/india-refs`, SEC-5 fix a), only complete trees this job accepts,
 *     each file's sha256 recorded in SNAPSHOT.json with the upstream commit it
 *     came from; freshness is the merge cadence. Disabling that workflow (or
 *     reverting the mirror) is the kill switch. The upstream itself stays
 *     allowed as an operator override only: a push there reaches every agent
 *     within one run, with none of the mirror's checks or its merge.
 *
 *   Trust boundary. The decision: Carter's choice of upstream (GRANT
 *   2026-10-06 09:06Z named aromeoes/edge-agent-skill; moved to
 *   p2p-lanes/edge-agent-skill on 2026-10-07 under DATA-393, after the aromeoes
 *   indexer had failed every run since 2026-10-01 and Fran's live indexer was
 *   found in p2p-lanes, the EdgeOS org). The mirror follows
 *   `p2p-lanes/edge-agent-skill@main`: an org branch written by Fran's AWS
 *   publisher (CodeBuild, committer `edge-india-indexer[bot]`, commits unsigned),
 *   unpinned, checked every 15 minutes by the sync workflow and forwarded as
 *   one pull request that a person reviews and merges (SEC-5 fix a, 14 Oct
 *   2026). What protects the fleet: that merge; the sync's
 *   checks (sizes, names, encoding, HTML, complete India-only trees, manifest
 *   links only to the guide's hosts) and the upstream commit it records per
 *   publish, refusing to publish when that commit cannot be read; this job's
 *   verification of every file against the mirror's SNAPSHOT.json; the
 *   stored record `refs.ts` checks before it reads this copy (regular files,
 *   UTF-8, sha256 per file); `refs.ts`'s treat_as frame with a per-run token;
 *   and the host allowlist on manifest urls. What is NOT protected: the
 *   content itself. A sentence changed upstream (a price, a date, a contact,
 *   a false claim) that the reviewer misses reaches residents as information
 *   within about 35 minutes of the merge (the CDN's 5-minute cache, this job's
 *   30-minute period), cited with its source link.
 *     Set empty (`KNOWLEDGE_SNAPSHOT_URL=`): switched off, status
 *     `unconfigured`, exit 0, no knowledge file written.
 *   KNOWLEDGE_SNAPSHOT_HOSTS  optional, comma-separated extra host names.
 *   When `$HERMES_HOME/.env` exists (the file the control plane writes) it is
 *   the only source for both: a key it does not carry means the default (the
 *   URL above; no extra hosts), whatever the process environment holds, since
 *   that is the gateway's environment from its start and goes stale when a line
 *   is deleted. The process environment counts only when there is no `.env`.
 *
 * Which URLs it fetches (`urlAllowed`): https, no user name or password, no
 * port, no query or fragment, and either host raw.githubusercontent.com with a
 * path under `/p2p-lanes/edge-agent-skill/` or `/Edge-City/`, or a host named
 * in KNOWLEDGE_SNAPSHOT_HOSTS (a dotted name, never an IP literal; the list
 * never widens raw.githubusercontent.com past those two prefixes). Every file
 * is fetched from the manifest's own directory: same host, path under the
 * manifest's directory. A redirect is followed (at most 3) only to a URL that
 * passes the same check; anything else fails the run.
 *
 * What it fetches: the manifest, `index.md` beside it (the skill's entry
 * point), and every `documents[].path` the manifest lists (relative `.md`
 * paths of plain segments). Each response must be 200 with a text type
 * (`text/plain`, `text/markdown`, `text/x-markdown`; `application/json` too for
 * the manifest), valid UTF-8, no NUL, and a Markdown file must not open like
 * an HTML page. Caps: 2 MB a file, 20 MB in all, 20 s a fetch, 90 s for the
 * run (Hermes's script timeout is 120 s).
 *
 * Where it writes: the whole set into `$HERMES_HOME/knowledge/edge-india/`
 * (with `_sync.json`: source, manifest sha256, ETag, files, bytes, each
 * document's manifest `hash` as fetched, `fetched_at` = when this content was
 * written, `checked_at` = the last run that confirmed it current; and with
 * `SNAPSHOT.json`, the record the set was verified against: the mirror's own
 * bytes when it served one, else one this run writes from the bytes it
 * fetched), built in a temp directory beside it and swapped in by rename; the
 * set it replaces is kept as `$HERMES_HOME/knowledge-prev/edge-india/`, outside
 * `knowledge/` so a search of `knowledge/` never finds the stale copy. A run
 * that fails anywhere leaves the current set untouched. `refs.ts` reads the
 * set only while every file is a regular file matching that stored record.
 * Unchanged: the manifest answers 304 to the stored ETag, or its sha256 equals
 * the stored one, and the set on disk is intact (same source; the stored
 * SNAPSHOT.json parses and every file is a regular file matching it): only
 * `checked_at` is rewritten. A set that is not intact (a file changed,
 * replaced by a symlink or gone, or no stored record, as a set written before
 * the record existed) is fetched again in full. One run at a time
 * (`knowledge/.edge-india.lock`).
 *
 * A mixed snapshot (the manifest is new but a file URL still serves the CDN's
 * old copy, `max-age=300`) makes the run `incomplete`: nothing is written and
 * the ETag and sha256 stay as they were, so the next run fetches everything
 * again. When the manifest's directory serves `SNAPSHOT.json` (the mirror's
 * record: `{schema: 1, source, synced_at, files: [{path, sha256, bytes}]}`),
 * the manifest and every fetched file must match its sha256; any mismatch or
 * missing entry is `incomplete` (`snapshot-mismatch`). With no SNAPSHOT.json
 * (404), the fallback: a document whose manifest `hash` changed but whose
 * fetched bytes equal the stored copy is `incomplete` (`stale-document`).
 *
 * After the swap (`ok`), and after an `unchanged` run only when
 * `knowledge/index.md` is missing, it regenerates `knowledge/index.md` through
 * `install/knowledge-index.ts` (CX1), loaded from the overlay checkout the
 * control plane keeps at `$HERMES_HOME/edge-src`, or from the checkout this
 * script runs in. The outcome is the line's `index` field (`written`,
 * `unchanged`, `no-knowledge-dir`, `not-a-directory`, `unavailable` when the
 * module is not there, `failed` when it threw); it never fails the run.
 *
 * What it says: one line per run in `$HERMES_HOME/av-events/knowledge/sync.jsonl`
 * (`{v, event: "knowledge_sync", status, reason, files, bytes, sha256,
 * fetched_at}` where `fetched_at` is the run's time, plus `path` on
 * `incomplete` and `index` when the index step ran; codes, counts and that
 * manifest path only, never a URL or any text; rotated to `.1` at 1 MB), then
 * on stdout the wake line
 * `{"wakeAgent": false, ...}`, so Hermes delivers nothing. Exit 1 on `failed`
 * and `incomplete` (Hermes records the failure and notifies the job's failure
 * target, `local`); 0 on `ok`, `unchanged`, `unconfigured` and `skipped` (a run
 * that found another one holding the lock).
 *
 * Other sets, and a pinned version (`SyncOptions.set`, `SyncOptions.pin`; the
 * v3 community packs, docs/sleep-mode.md). Neither is given by the job or the
 * CLI, which sync `edge-india` exactly as above.
 *   `set`: the set's directory name, a provider id (`^[a-z0-9][a-z0-9-]{1,40}$`,
 *     install/knowledge-index.ts); anything else fails the run (`bad-set`)
 *     before anything is read or written. Its files are `knowledge/<set>/`, the
 *     replaced copy `knowledge-prev/<set>/`, its lock `knowledge/.<set>.lock`,
 *     as above for `edge-india`. A set other than `edge-india` adds `set` to
 *     the result and the log line.
 *   `pin`: `{url, manifestSha256, hosts?}`, from the caller only: the manifest
 *     URL and extra hosts are these, and `.env` and the process environment
 *     are never read (`KNOWLEDGE_SNAPSHOT_URL`, `KNOWLEDGE_SNAPSHOT_HOSTS`). The
 *     URL passes the same `urlAllowed` check. `manifestSha256` must be 64
 *     lowercase hex (`bad-pin`). When the stored `_sync.json` names this URL
 *     and this sha256, the stored manifest hashes to it and lists exactly the
 *     stored files, and the set holds exactly those files, the manifest,
 *     SNAPSHOT.json and `_sync.json`, each a regular file (no symlink, nothing
 *     extra or missing) hashing to the stored manifest's entry (see below), and
 *     the stored SNAPSHOT.json agreeing: `unchanged`, reason
 *     `pinned`, and NO request is made; only `checked_at` is rewritten.
 *     Otherwise the set is fetched in full (no ETag, no same-sha256 shortcut,
 *     no stale-document heuristic: a commit-pinned URL serves one commit), and
 *     the run is accepted only when the fetched manifest's sha256 equals the
 *     pin: else `failed`, reason `pin-mismatch`, before any other file is
 *     fetched, the current set untouched.
 *     Integrity under a pin: the pin covers the manifest's bytes, and the
 *     manifest covers every file through its `documents[].hash`. A pinned
 *     manifest must list every file it names, `index.md` included, each with
 *     a `hash` of 64 lowercase hex (the file's sha256): else `failed`,
 *     `pin-unhashed`, nothing fetched past the manifest. Every fetched body
 *     must hash to it, and a SNAPSHOT.json served beside it must agree with
 *     it: else `failed`, `pin-mismatch` with the path, the current set
 *     untouched. The stored copy counts as intact only when every file hashes
 *     to the stored (pinned) manifest's hash; the stored SNAPSHOT.json and
 *     `_sync.json` are never trusted for that. A pinned URL on
 *     raw.githubusercontent.com must name a commit (its ref segment, after
 *     owner and repo, is 40 lowercase hex): else `failed`, `pin-not-commit`,
 *     no request. A URL on a caller-given extra host is not held to that rule.
 *   `retireKnowledgeSet` (the wake's `--pack none`): the set moves to
 *     `knowledge-prev/<set>/`, marked `.retired` so that a later run's crash
 *     recovery never brings it back, and `knowledge/index.md` is regenerated.
 */

import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, isAbsolute } from "node:path";

export const SET_NAME = "edge-india";
export const STATE_FILE = "_sync.json";
export const ENTRY_FILE = "index.md";
export const MANIFEST_FILE = "manifest.json";
/** A set name: install/knowledge-index.ts's provider id rule (PROVIDER_ID_RE), so knowledge/index.md lists it. */
export const SET_NAME_RE = /^[a-z0-9][a-z0-9-]{1,40}$/;
/** A pinned manifest sha256. */
export const PIN_SHA256_RE = /^[0-9a-f]{64}$/;
/** In `knowledge-prev/<set>/`: the set was switched off (retireKnowledgeSet), not left by a killed swap. */
export const RETIRED_MARKER = ".retired";
/** A commit id: the ref a pinned raw.githubusercontent.com URL must name. */
export const COMMIT_RE = /^[0-9a-f]{40}$/;
export const FILE_CAP_BYTES = 2 * 1024 * 1024;
export const TOTAL_CAP_BYTES = 20 * 1024 * 1024;
export const FETCH_TIMEOUT_MS = 20_000;
export const RUN_BUDGET_MS = 90_000;
export const MAX_DOCUMENTS = 500;
export const MAX_REDIRECTS = 3;
export const LOG_MAX_BYTES = 1024 * 1024;
export const LOCK_STALE_MS = 3 * 60 * 1000; // past Hermes's 120 s script timeout: the holder is dead
const CONCURRENCY = 4;

/** The snapshot used when no `.env` line (or, with no `.env`, no variable) names one. */
export const DEFAULT_SNAPSHOT_URL = "https://raw.githubusercontent.com/Edge-City/agentvillage/main/skills/edge-india/references/manifest.json";
/** The mirror's per-file sha256 record beside the manifest (Edge-City/agentvillage#203). */
export const SNAPSHOT_RECORD_FILE = "SNAPSHOT.json";

/** raw.githubusercontent.com paths always allowed (owner/repo prefixes). */
export const RAW_HOST = "raw.githubusercontent.com";
export const RAW_PREFIXES = ["/p2p-lanes/edge-agent-skill/", "/Edge-City/"];

const MD_TYPES = new Set(["text/plain", "text/markdown", "text/x-markdown"]);
const MANIFEST_TYPES = new Set([...MD_TYPES, "application/json"]);

export type SyncStatus = "ok" | "unchanged" | "failed" | "incomplete" | "unconfigured" | "skipped";

export interface SyncResult {
  status: SyncStatus;
  reason: string;
  files: number;
  bytes: number;
  sha256: string | null;
  /** The run's time (in `_sync.json`, `fetched_at` is the time of the last write). */
  fetched_at: string;
  /** `incomplete` only: the manifest path of the stale document. */
  path?: string;
  /** The `knowledge/index.md` step's outcome, when it ran (never fails the run). */
  index?: string;
  /** The set, when it is not `edge-india`. */
  set?: string;
}

/** The job's exit code: a failure for Hermes only when the run failed or must be retried. */
export function exitCode(result: SyncResult): 0 | 1 {
  return result.status === "failed" || result.status === "incomplete" ? 1 : 0;
}

export interface SyncOptions {
  home: string;
  /** Stand-in for the process environment (tests); `.env` still wins. */
  env?: Record<string, string | undefined>;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => Date;
  fetchTimeoutMs?: number;
  runBudgetMs?: number;
  fileCapBytes?: number;
  totalCapBytes?: number;
  /** Stand-in for install/knowledge-index.ts's `regenerateKnowledgeIndex` (tests); null: the module is not there. */
  knowledgeIndex?: ((home: string) => unknown) | null;
  /** The set to write (`knowledge/<set>/`); default SET_NAME. */
  set?: string;
  /** A pinned version, from the caller only (see the file header); `.env` is then never read. */
  pin?: SyncPin;
}

export interface SyncPin {
  /** The manifest URL (the same allowlist applies). */
  url: string;
  /** The sha256 the manifest's bytes must have (64 lowercase hex). */
  manifestSha256: string;
  /** Extra host names, as KNOWLEDGE_SNAPSHOT_HOSTS (comma or space separated); default none. */
  hosts?: string;
}

interface SyncState {
  v: 1;
  source: string;
  manifest_sha256: string;
  etag: string | null;
  files: string[];
  bytes: number;
  /** Per document path: the manifest `hash` it was fetched under. */
  hashes: Record<string, string>;
  /** When this content was written. */
  fetched_at: string;
  /** The last run that confirmed this content current (`ok` or `unchanged`). */
  checked_at: string;
}

class SyncFailure extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

// ── Configuration ───────────────────────────────────────────────────────────

/**
 * A variable, trimmed, or undefined when it is not set. When `<home>/.env`
 * exists it is the only source (a key it does not carry is undefined, whatever
 * the environment holds); the environment counts only when there is no `.env`.
 * An `.env` that exists but cannot be read fails the run (`env-unreadable`).
 */
export function configValue(name: string, home: string, env: Record<string, string | undefined> = process.env): string | undefined {
  const file = join(home, ".env");
  if (existsSync(file)) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      throw new SyncFailure("env-unreadable");
    }
    let found: string | undefined;
    // CRLF and bare CR line endings too: a hand-edited .env must switch the sync off or override the URL as written.
    for (const line of text.split(/\r\n|\r|\n/)) {
      const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
      if (match && match[1] === name) found = match[2].trim().replace(/^(["'])(.*)\1$/, "$2");
    }
    return found?.trim();
  }
  return env[name]?.trim();
}

/** The manifest URL to sync: the configured one, DEFAULT_SNAPSHOT_URL when none is set, "" when set empty (off). */
export function snapshotUrl(home: string, env: Record<string, string | undefined> = process.env): string {
  return configValue("KNOWLEDGE_SNAPSHOT_URL", home, env) ?? DEFAULT_SNAPSHOT_URL;
}

/** The extra host names: lowercase dotted DNS names, never an IP literal or `localhost`. */
export function parseExtraHosts(raw: string): Set<string> {
  const hosts = new Set<string>();
  for (const entry of raw.split(/[\s,]+/)) {
    const host = entry.trim().toLowerCase().replace(/\.$/, "");
    if (!host) continue;
    if (!/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/.test(host)) continue;
    hosts.add(host);
  }
  return hosts;
}

/**
 * Whether a URL may be fetched at all: https, no credentials, no explicit
 * port, no query or fragment, and an allowed host (raw.githubusercontent.com
 * only under RAW_PREFIXES; any other host only when listed).
 */
export function urlAllowed(url: URL, extraHosts: Set<string>): boolean {
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash) return false;
  const host = url.hostname.toLowerCase();
  if (host === RAW_HOST) return RAW_PREFIXES.some((prefix) => url.pathname.startsWith(prefix));
  return extraHosts.has(host);
}

/** The snapshot's manifest URL and the directory every file must come from, or a refusal code. */
export function snapshotSource(raw: string, extraHosts: Set<string>): { ok: true; manifest: URL; base: URL } | { ok: false; reason: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "bad-url" };
  }
  if (!url.pathname.endsWith(".json") || url.pathname.includes("%")) return { ok: false, reason: "bad-url" };
  if (!urlAllowed(url, extraHosts)) return { ok: false, reason: "host-not-allowed" };
  return { ok: true, manifest: url, base: new URL("./", url) };
}

/**
 * A pinned URL names one version: on raw.githubusercontent.com
 * (`/<owner>/<repo>/<ref>/...`) the ref is a 40-hex commit. A host the caller
 * added is not held to this (it has no such path shape).
 */
export function pinUrlNamesCommit(url: URL): boolean {
  if (url.hostname.toLowerCase() !== RAW_HOST) return true;
  return COMMIT_RE.test(url.pathname.split("/")[3] ?? "");
}

/**
 * Under a pin: every path a set holds (index.md and each document) mapped to
 * its manifest `hash`, which must be 64 lowercase hex, listed (index.md too)
 * and the same wherever a path repeats; throws `pin-unhashed` otherwise.
 */
export function pinnedManifestHashes(text: string): Map<string, string> {
  const { paths } = manifestFiles(text);
  const documents = (JSON.parse(text) as { documents: unknown[] }).documents;
  const out = new Map<string, string>();
  for (const doc of documents) {
    const { path, hash } = doc as { path: string; hash?: unknown };
    if (typeof hash !== "string" || !PIN_SHA256_RE.test(hash)) throw new SyncFailure("pin-unhashed");
    if (out.has(path) && out.get(path) !== hash) throw new SyncFailure("pin-unhashed");
    out.set(path, hash);
  }
  if (!paths.every((path) => out.has(path))) throw new SyncFailure("pin-unhashed");
  return out;
}

/** Under the base directory: same origin, path below the base's path. */
export function underBase(url: URL, base: URL): boolean {
  return url.origin === base.origin && url.pathname.startsWith(base.pathname) && url.pathname.length > base.pathname.length;
}

/** A manifest document path: relative, plain directory segments, a `.md` file name. */
export function documentPathValid(path: unknown): path is string {
  if (typeof path !== "string" || path.length === 0 || path.length > 200) return false;
  const segments = path.split("/");
  const file = segments.pop()!;
  if (!segments.every((segment) => /^[A-Za-z0-9_-]{1,80}$/.test(segment))) return false;
  if (!/^[A-Za-z0-9_][A-Za-z0-9._-]{0,120}\.md$/.test(file) || file.includes("..")) return false;
  return path !== STATE_FILE && path !== MANIFEST_FILE;
}

/**
 * The files a manifest names, index.md first, and each document's `hash`
 * where the manifest gives one as a string; throws `bad-manifest` / `bad-path`.
 */
export function manifestFiles(text: string): { paths: string[]; hashes: Record<string, string> } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SyncFailure("bad-manifest");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new SyncFailure("bad-manifest");
  const { documents, event } = parsed as { documents?: unknown; event?: unknown };
  if (typeof event !== "string" || !Array.isArray(documents) || documents.length === 0 || documents.length > MAX_DOCUMENTS) {
    throw new SyncFailure("bad-manifest");
  }
  const files = [ENTRY_FILE];
  const hashes: Record<string, string> = {};
  const seen = new Set(files);
  for (const doc of documents) {
    const path = doc && typeof doc === "object" ? (doc as { path?: unknown }).path : undefined;
    if (!documentPathValid(path)) throw new SyncFailure("bad-path");
    if (seen.has(path)) {
      if (path === ENTRY_FILE) continue;
      throw new SyncFailure("bad-path");
    }
    seen.add(path);
    files.push(path);
    const hash = (doc as { hash?: unknown }).hash;
    if (typeof hash === "string" && hash.length > 0 && hash.length <= 200) hashes[path] = hash;
  }
  return { paths: files, hashes };
}

/** The mirror's SNAPSHOT.json as path → sha256 (lowercase hex); throws `bad-snapshot`. */
export function snapshotRecord(text: string): Map<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SyncFailure("bad-snapshot");
  }
  const files = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as { schema?: unknown; files?: unknown }) : null;
  if (!files || files.schema !== 1 || !Array.isArray(files.files) || files.files.length > MAX_DOCUMENTS + 2) throw new SyncFailure("bad-snapshot");
  const record = new Map<string, string>();
  for (const entry of files.files) {
    const { path, sha256 } = (entry && typeof entry === "object" ? entry : {}) as { path?: unknown; sha256?: unknown };
    if (typeof path !== "string" || typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256) || record.has(path)) throw new SyncFailure("bad-snapshot");
    record.set(path, sha256);
  }
  return record;
}

// ── Fetching ────────────────────────────────────────────────────────────────

/** The body is UTF-8 text with no NUL, and a Markdown body does not open like an HTML page. */
export function textOk(bytes: Uint8Array, markdown: boolean): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new SyncFailure("not-utf8");
  }
  if (text.includes("\u0000")) throw new SyncFailure("not-utf8");
  if (markdown && /^\s*<(!doctype\s+html|html[\s>]|head[\s>]|body[\s>])/i.test(text.replace(/^﻿/, ""))) throw new SyncFailure("html");
  return text;
}

interface Fetched {
  status: 200 | 304;
  bytes: Uint8Array;
  etag: string | null;
}

interface FetchContext {
  fetchImpl: (url: string, init: RequestInit) => Promise<Response>;
  extraHosts: Set<string>;
  base: URL;
  deadline: number;
  fetchTimeoutMs: number;
  fileCapBytes: number;
}

async function readCapped(response: Response, cap: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > cap) throw new SyncFailure("too-large");
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > cap) {
      await reader.cancel().catch(() => {});
      throw new SyncFailure("too-large");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/** GET one file of the snapshot, following only allowed same-base redirects. */
async function fetchFile(ctx: FetchContext, start: URL, types: Set<string>, etag: string | null = null): Promise<Fetched> {
  let url = start;
  for (let hop = 0; ; hop++) {
    if (!urlAllowed(url, ctx.extraHosts) || !underBase(url, ctx.base)) throw new SyncFailure(hop === 0 ? "host-not-allowed" : "redirect-refused");
    const remaining = ctx.deadline - Date.now();
    if (remaining <= 0) throw new SyncFailure("budget");
    // The abort fires at whichever comes first: this fetch's timeout or the run's budget.
    const timedOut = remaining <= ctx.fetchTimeoutMs ? "budget" : "timeout";
    const headers: Record<string, string> = { accept: "text/markdown, text/plain, application/json;q=0.9" };
    if (etag) headers["if-none-match"] = etag;
    let response: Response;
    try {
      response = await ctx.fetchImpl(url.href, {
        redirect: "manual",
        headers,
        signal: AbortSignal.timeout(Math.min(ctx.fetchTimeoutMs, remaining)),
      });
    } catch (err) {
      const name = (err as { name?: string })?.name;
      throw new SyncFailure(name === "TimeoutError" || name === "AbortError" ? timedOut : "network");
    }
    if (response.status >= 300 && response.status < 400 && response.status !== 304) {
      await response.body?.cancel().catch(() => {});
      if (hop >= MAX_REDIRECTS) throw new SyncFailure("too-many-redirects");
      const location = response.headers.get("location");
      if (!location) throw new SyncFailure("redirect-refused");
      try {
        url = new URL(location, url);
      } catch {
        throw new SyncFailure("redirect-refused");
      }
      continue;
    }
    if (response.status === 304 && etag) return { status: 304, bytes: new Uint8Array(0), etag };
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      throw new SyncFailure(`http-${response.status}`);
    }
    const type = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (!types.has(type)) {
      await response.body?.cancel().catch(() => {});
      throw new SyncFailure(type === "text/html" ? "html" : "bad-content-type");
    }
    let bytes: Uint8Array;
    try {
      bytes = await readCapped(response, ctx.fileCapBytes);
    } catch (err) {
      if (err instanceof SyncFailure) throw err;
      const name = (err as { name?: string })?.name;
      throw new SyncFailure(name === "TimeoutError" || name === "AbortError" ? timedOut : "network");
    }
    return { status: 200, bytes, etag: response.headers.get("etag") };
  }
}

// ── Disk ────────────────────────────────────────────────────────────────────

export function knowledgeDir(home: string): string {
  return join(home, "knowledge");
}

export function currentSetDir(home: string, set: string = SET_NAME): string {
  return join(knowledgeDir(home), set);
}

/** Where the replaced set is kept: outside `knowledge/`, so a search there never finds the stale copy. */
export function previousRoot(home: string): string {
  return join(home, "knowledge-prev");
}

export function previousSetDir(home: string, set: string = SET_NAME): string {
  return join(previousRoot(home), set);
}

export function syncLogPath(home: string): string {
  return join(home, "av-events", "knowledge", "sync.jsonl");
}

function readState(home: string, set: string): SyncState | null {
  try {
    const parsed = JSON.parse(readFileSync(join(currentSetDir(home, set), STATE_FILE), "utf8"));
    if (parsed && parsed.v === 1 && typeof parsed.manifest_sha256 === "string" && Array.isArray(parsed.files)) {
      const hashes = parsed.hashes && typeof parsed.hashes === "object" && !Array.isArray(parsed.hashes) ? parsed.hashes : {};
      return { ...parsed, hashes } as SyncState;
    }
  } catch {
    // no set yet, or an unreadable one: a full sync
  }
  return null;
}

/**
 * An unchanged run: rewrite `_sync.json` with the new `checked_at` (temp file
 * and rename, so a reader never sees half a file). Best effort: a failed
 * rewrite leaves the old time, which only makes the copy look older.
 */
function touchChecked(home: string, set: string, state: SyncState, checkedAt: string): void {
  const target = join(currentSetDir(home, set), STATE_FILE);
  const tmp = join(currentSetDir(home, set), `.${STATE_FILE}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    writeFileSync(tmp, `${JSON.stringify({ ...state, checked_at: checkedAt }, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, target);
  } catch {
    rmSync(tmp, { force: true });
  }
}

/** The stored copy of a document in the current set, or null. */
function storedBytes(home: string, set: string, path: string): Uint8Array | null {
  try {
    return readFileSync(join(currentSetDir(home, set), path));
  } catch {
    return null;
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.byteLength === b.byteLength && Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b.buffer, b.byteOffset, b.byteLength));
}

/**
 * `rel` under `dir` as bytes, only when every directory on the way is a real
 * directory and the file is a regular file (lstat: a symlink anywhere is
 * refused, never followed); null otherwise.
 */
function readRegularUnder(dir: string, rel: string): Uint8Array | null {
  const segments = rel.split("/");
  let at = dir;
  for (const [index, segment] of segments.entries()) {
    at = join(at, segment);
    try {
      const stat = lstatSync(at);
      if (index === segments.length - 1 ? !stat.isFile() : !stat.isDirectory()) return null;
    } catch {
      return null;
    }
  }
  try {
    return readFileSync(at);
  } catch {
    return null;
  }
}

/**
 * The set on disk is the one `_sync.json` describes: the stored SNAPSHOT.json
 * parses, and the manifest and every listed file is a regular file whose
 * sha256 matches it. Anything else (a file changed, swapped for a symlink or
 * gone; no stored record) means a full sync, so the unchanged path only ever
 * confirms a set with a valid record.
 */
function setIntact(home: string, set: string, state: SyncState): boolean {
  const dir = currentSetDir(home, set);
  let record: Map<string, string>;
  try {
    const bytes = readRegularUnder(dir, SNAPSHOT_RECORD_FILE);
    if (bytes === null) return false;
    record = snapshotRecord(Buffer.from(bytes).toString("utf8"));
  } catch {
    return false;
  }
  return [MANIFEST_FILE, ...state.files].every((file) => {
    if (typeof file !== "string" || (file !== MANIFEST_FILE && !documentPathValid(file))) return false;
    const expected = record.get(file);
    const bytes = expected === undefined ? null : readRegularUnder(dir, file);
    return bytes !== null && createHash("sha256").update(bytes).digest("hex") === expected;
  });
}

/** Every entry under a directory as relative paths (files and directories apart); null when anything is neither (a symlink). */
function treeEntries(dir: string): { files: Set<string>; dirs: Set<string> } | null {
  const out = { files: new Set<string>(), dirs: new Set<string>() };
  const walk = (at: string, prefix: string): boolean => {
    for (const entry of readdirSync(at)) {
      const stat = lstatSync(join(at, entry));
      const rel = `${prefix}${entry}`;
      if (stat.isDirectory()) {
        out.dirs.add(rel);
        if (!walk(join(at, entry), `${rel}/`)) return false;
      } else if (stat.isFile()) {
        out.files.add(rel);
      } else {
        return false;
      }
    }
    return true;
  };
  try {
    return walk(dir, "") ? out : null;
  } catch {
    return null;
  }
}

/**
 * A pinned set needs no request: `_sync.json` names this source and this
 * sha256, the stored manifest hashes to it and lists exactly the stored
 * files, every file hashes to that manifest's `hash` for it (the pin's own
 * chain, not the stored SNAPSHOT.json or `_sync.json`), the stored
 * SNAPSHOT.json agrees with those hashes, and the set holds nothing else (no
 * extra file or directory, no symlink).
 */
function pinnedIntact(home: string, set: string, state: SyncState, source: string, pinSha256: string): boolean {
  if (state.source !== source || state.manifest_sha256 !== pinSha256) return false;
  const dir = currentSetDir(home, set);
  const manifest = readRegularUnder(dir, MANIFEST_FILE);
  if (manifest === null || createHash("sha256").update(manifest).digest("hex") !== pinSha256) return false;
  let paths: string[];
  let pinned: Map<string, string>;
  try {
    const text = textOk(manifest, false);
    paths = manifestFiles(text).paths;
    pinned = pinnedManifestHashes(text);
  } catch {
    return false;
  }
  if (paths.length !== state.files.length || paths.some((path, at) => path !== state.files[at])) return false;
  // Every file against the pinned manifest's hash (never the stored SNAPSHOT.json or _sync.json alone) ...
  for (const path of paths) {
    const bytes = readRegularUnder(dir, path);
    if (bytes === null || createHash("sha256").update(bytes).digest("hex") !== pinned.get(path)) return false;
  }
  // ... and the stored SNAPSHOT.json (refs.ts's record) must agree with it, never outvote it.
  try {
    const recordBytes = readRegularUnder(dir, SNAPSHOT_RECORD_FILE);
    if (recordBytes === null) return false;
    const record = snapshotRecord(Buffer.from(recordBytes).toString("utf8"));
    if (record.get(MANIFEST_FILE) !== pinSha256 || paths.some((path) => record.get(path) !== pinned.get(path))) return false;
  } catch {
    return false;
  }
  const entries = treeEntries(dir);
  if (entries === null) return false;
  const files = new Set([MANIFEST_FILE, SNAPSHOT_RECORD_FILE, STATE_FILE, ...paths]);
  const dirs = new Set(paths.flatMap((path) => path.split("/").slice(0, -1).map((_, at, segments) => segments.slice(0, at + 1).join("/"))));
  return entries.files.size === files.size && [...entries.files].every((file) => files.has(file))
    && entries.dirs.size === dirs.size && [...entries.dirs].every((sub) => dirs.has(sub));
}

/**
 * Before any work, under the lock: a run killed between the two renames of a
 * swap left no current set and the previous one, so the previous one comes
 * back (never a set switched off: its previous copy carries RETIRED_MARKER);
 * temp directories a killed run left behind are removed.
 */
function recover(home: string, set: string): void {
  const dir = knowledgeDir(home);
  if (!existsSync(currentSetDir(home, set)) && existsSync(previousSetDir(home, set)) && !existsSync(join(previousSetDir(home, set), RETIRED_MARKER))) {
    try {
      renameSync(previousSetDir(home, set), currentSetDir(home, set));
    } catch {
      // the next run tries again
    }
  }
  for (const entry of readdirSync(dir)) {
    if (entry.startsWith(`.${set}.tmp-`)) rmSync(join(dir, entry), { recursive: true, force: true });
  }
}

/** The set's lock, or null when another run holds it. A lock that cannot be made, read or cleared for any other reason throws `write-failed`. */
function acquireLock(home: string, set: string, now: number): string | null {
  const lock = join(knowledgeDir(home), `.${set}.lock`);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      mkdirSync(lock, { mode: 0o700 });
      return lock;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw new SyncFailure("write-failed");
      try {
        if (now - statSync(lock).mtimeMs > LOCK_STALE_MS) {
          rmSync(lock, { recursive: true, force: true });
          continue;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new SyncFailure("write-failed");
        continue; // released since: try once more
      }
      return null;
    }
  }
  return null;
}

/** Build the set in a temp directory, then swap it in: current → prev, temp → current. */
function writeSet(home: string, set: string, files: Map<string, Uint8Array>, state: SyncState): void {
  const root = knowledgeDir(home);
  const tmp = join(root, `.${set}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    mkdirSync(tmp, { mode: 0o700 });
    for (const [path, bytes] of files) {
      const target = join(tmp, path);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, bytes, { mode: 0o600 });
    }
    writeFileSync(join(tmp, STATE_FILE), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  } catch {
    rmSync(tmp, { recursive: true, force: true });
    throw new SyncFailure("write-failed");
  }
  const current = currentSetDir(home, set);
  const prev = previousSetDir(home, set);
  try {
    mkdirSync(previousRoot(home), { recursive: true, mode: 0o700 });
    rmSync(prev, { recursive: true, force: true });
    if (existsSync(current)) renameSync(current, prev);
    renameSync(tmp, current);
  } catch {
    // The current set is either still in place or sits in prev: put it back.
    if (!existsSync(current) && existsSync(prev)) {
      try {
        renameSync(prev, current);
      } catch {
        // recover() at the next run
      }
    }
    rmSync(tmp, { recursive: true, force: true });
    throw new SyncFailure("write-failed");
  }
}

export function appendSyncLog(home: string, result: SyncResult): void {
  try {
    const path = syncLogPath(home);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    try {
      if (statSync(path).size >= LOG_MAX_BYTES) renameSync(path, `${path}.1`);
    } catch {
      // no log yet
    }
    appendFileSync(path, `${JSON.stringify({ v: 1, event: "knowledge_sync", ...result })}\n`, { mode: 0o600 });
  } catch {
    // the log is best effort
  }
}

// ── The run ─────────────────────────────────────────────────────────────────

async function pool<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  let failure: unknown = null;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (failure === null && next < items.length) {
      const at = next++;
      try {
        results[at] = await work(items[at]);
      } catch (err) {
        failure ??= err;
      }
    }
  });
  await Promise.all(lanes);
  if (failure !== null) throw failure;
  return results;
}

async function sync(options: SyncOptions, fetchedAt: string): Promise<SyncResult> {
  const { home, pin } = options;
  const env = options.env ?? process.env;
  const set = options.set ?? SET_NAME;
  const setValid = typeof set === "string" && SET_NAME_RE.test(set);
  // Only a valid set other than the default is named: the default's result and log line are as before.
  const named = setValid && set !== SET_NAME;
  const result = (status: SyncStatus, reason: string, files = 0, bytes = 0, sha256: string | null = null): SyncResult =>
    named ? { status, reason, files, bytes, sha256, fetched_at: fetchedAt, set } : { status, reason, files, bytes, sha256, fetched_at: fetchedAt };
  if (!setValid) return result("failed", "bad-set");

  let raw: string;
  let extraHosts: Set<string>;
  if (pin) {
    // A pinned call: the URL and hosts are the caller's; .env and the environment are never read.
    if (typeof pin.manifestSha256 !== "string" || !PIN_SHA256_RE.test(pin.manifestSha256)) return result("failed", "bad-pin");
    if (typeof pin.url !== "string" || (pin.hosts !== undefined && typeof pin.hosts !== "string")) return result("failed", "bad-url");
    raw = pin.url;
    extraHosts = parseExtraHosts(pin.hosts ?? "");
  } else {
    try {
      raw = snapshotUrl(home, env);
      extraHosts = parseExtraHosts(configValue("KNOWLEDGE_SNAPSHOT_HOSTS", home, env) ?? "");
    } catch (err) {
      return result("failed", err instanceof SyncFailure ? err.code : "error");
    }
    if (!raw) return result("unconfigured", "unset");
  }
  const source = snapshotSource(raw, extraHosts);
  if (!source.ok) return result("failed", source.reason);
  if (pin && !pinUrlNamesCommit(source.manifest)) return result("failed", "pin-not-commit");

  mkdirSync(knowledgeDir(home), { recursive: true, mode: 0o700 });
  const lock = acquireLock(home, set, Date.now());
  // Another run holds the lock (a manual `hermes cron run` overlapping a scheduled one): benign.
  if (!lock) return result("skipped", "locked");
  try {
    recover(home, set);
    const ctx: FetchContext = {
      fetchImpl: options.fetchImpl ?? ((url, init) => fetch(url, init)),
      extraHosts,
      base: source.base,
      deadline: Date.now() + (options.runBudgetMs ?? RUN_BUDGET_MS),
      fetchTimeoutMs: options.fetchTimeoutMs ?? FETCH_TIMEOUT_MS,
      fileCapBytes: options.fileCapBytes ?? FILE_CAP_BYTES,
    };
    const totalCap = options.totalCapBytes ?? TOTAL_CAP_BYTES;
    const state = readState(home, set);
    if (pin && state !== null && pinnedIntact(home, set, state, source.manifest.href, pin.manifestSha256)) {
      // The pinned version is on disk, whole: no request at all.
      touchChecked(home, set, state, fetchedAt);
      return result("unchanged", "pinned", state.files.length, state.bytes, pin.manifestSha256);
    }
    // Pinned and not intact: a full fetch (no ETag, no same-sha256 shortcut), accepted only at the pin.
    const sameSource = !pin && state !== null && state.source === source.manifest.href && setIntact(home, set, state);

    const manifest = await fetchFile(ctx, source.manifest, MANIFEST_TYPES, sameSource ? state!.etag : null);
    if (manifest.status === 304) {
      touchChecked(home, set, state!, fetchedAt);
      return result("unchanged", "etag", state!.files.length, state!.bytes, state!.manifest_sha256);
    }
    const manifestText = textOk(manifest.bytes, false);
    const sha256 = createHash("sha256").update(manifest.bytes).digest("hex");
    if (pin && sha256 !== pin.manifestSha256) return result("failed", "pin-mismatch");
    if (sameSource && state!.manifest_sha256 === sha256) {
      touchChecked(home, set, state!, fetchedAt);
      return result("unchanged", "same-sha256", state!.files.length, state!.bytes, sha256);
    }

    const { paths, hashes } = manifestFiles(manifestText);
    // Under a pin, the manifest must hash every file: the pin reaches each body only through it.
    const pinned = pin ? pinnedManifestHashes(manifestText) : null;

    // The mirror's SNAPSHOT.json beside the manifest, when there is one (404: none).
    let record: Map<string, string> | null = null;
    let recordBytes: Uint8Array | null = null;
    try {
      const fetched = await fetchFile(ctx, new URL(SNAPSHOT_RECORD_FILE, source.base), MANIFEST_TYPES);
      record = snapshotRecord(textOk(fetched.bytes, false));
      recordBytes = fetched.bytes;
    } catch (err) {
      if (!(err instanceof SyncFailure && err.code === "http-404")) throw err;
    }

    let total = manifest.bytes.byteLength;
    const bodies = await pool(paths, CONCURRENCY, async (path) => {
      const fetched = await fetchFile(ctx, new URL(path, source.base), MD_TYPES);
      textOk(fetched.bytes, true);
      total += fetched.bytes.byteLength;
      if (total > totalCap) throw new SyncFailure("total-too-large");
      return fetched.bytes;
    });

    if (pinned !== null) {
      // Under a pin: every body hashes to the pinned manifest's hash, and a
      // SNAPSHOT.json served beside it agrees with that hash (never a tiebreak).
      for (const [at, path] of paths.entries()) {
        const expected = pinned.get(path);
        if (createHash("sha256").update(bodies[at]).digest("hex") !== expected) return { ...result("failed", "pin-mismatch"), path };
        if (record !== null && record.get(path) !== expected) return { ...result("failed", "pin-mismatch"), path };
      }
      if (record !== null && record.get(MANIFEST_FILE) !== sha256) return { ...result("failed", "pin-mismatch"), path: MANIFEST_FILE };
    }
    if (record !== null) {
      // Every file this run fetched must be the one the mirror recorded: a
      // mismatch is one URL served from an older (or newer) commit than another.
      const check: [string, Uint8Array][] = [[MANIFEST_FILE, manifest.bytes], ...paths.map((path, at): [string, Uint8Array] => [path, bodies[at]])];
      for (const [path, bytes] of check) {
        if (record.get(path) !== createHash("sha256").update(bytes).digest("hex")) return { ...result("incomplete", "snapshot-mismatch"), path };
      }
    } else if (!pin && state !== null && state.source === source.manifest.href) {
      // No SNAPSHOT.json: the manifest says a document changed, but its URL
      // still serves exactly the bytes stored under the old hash (the CDN's
      // cached copy). Write nothing and keep the ETag and sha256, so the next
      // run fetches it all again once the CDN has the new copy.
      for (const [at, path] of paths.entries()) {
        const before = state.hashes[path];
        if (before === undefined || hashes[path] === undefined || before === hashes[path]) continue;
        const stored = storedBytes(home, set, path);
        if (stored !== null && sameBytes(stored, bodies[at])) return { ...result("incomplete", "stale-document"), path };
      }
    }

    const files = new Map<string, Uint8Array>([[MANIFEST_FILE, manifest.bytes]]);
    paths.forEach((path, at) => files.set(path, bodies[at]));
    // The record this set was verified against, stored with it (refs.ts reads
    // the set only while every file still matches it). No SNAPSHOT.json
    // upstream: a record of the bytes this run fetched, so a later change on
    // disk is still caught.
    files.set(SNAPSHOT_RECORD_FILE, recordBytes ?? new TextEncoder().encode(`${JSON.stringify({
      schema: 1,
      generated_by: "knowledge-sync (the source served no SNAPSHOT.json)",
      source: { manifest: source.manifest.href },
      synced_at: fetchedAt,
      files: [...files].map(([path, bytes]) => ({ path, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.byteLength })),
    }, null, 2)}\n`));
    writeSet(home, set, files, {
      v: 1,
      source: source.manifest.href,
      manifest_sha256: sha256,
      etag: manifest.etag,
      files: paths,
      bytes: total,
      hashes,
      fetched_at: fetchedAt,
      checked_at: fetchedAt,
    });
    return result("ok", "written", paths.length, total, sha256);
  } catch (err) {
    return result("failed", err instanceof SyncFailure ? err.code : "error");
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

// ── knowledge/index.md (CX1) ────────────────────────────────────────────────

/**
 * Where install/knowledge-index.ts may be: the overlay checkout the control
 * plane keeps at `$HERMES_HOME/edge-src`, then the checkout this script runs
 * in (`skills/edge-india/scripts/` → `install/`), the latter only when this
 * script is not the copy installed under `$HERMES_HOME/skills/`.
 */
export function knowledgeIndexCandidates(home: string, scriptDir: string = import.meta.dir): string[] {
  const out = [join(home, "edge-src", "install", "knowledge-index.ts")];
  const rel = relative(join(home, "skills"), scriptDir);
  const installedCopy = rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  if (!installedCopy) out.push(join(scriptDir, "..", "..", "..", "install", "knowledge-index.ts"));
  return out;
}

async function loadKnowledgeIndex(home: string): Promise<((home: string) => unknown) | null> {
  for (const path of knowledgeIndexCandidates(home)) {
    try {
      if (!lstatSync(path).isFile()) continue;
    } catch {
      continue;
    }
    const mod = (await import(path)) as { regenerateKnowledgeIndex?: unknown };
    if (typeof mod.regenerateKnowledgeIndex === "function") return mod.regenerateKnowledgeIndex as (home: string) => unknown;
  }
  return null;
}

/** Regenerate `knowledge/index.md`; the outcome as a short code. Never throws. */
export async function refreshKnowledgeIndex(options: SyncOptions): Promise<string> {
  try {
    const regenerate = options.knowledgeIndex !== undefined ? options.knowledgeIndex : await loadKnowledgeIndex(options.home);
    if (!regenerate) return "unavailable";
    const outcome = (await regenerate(options.home)) as { status?: unknown } | null;
    const status = outcome && typeof outcome === "object" ? outcome.status : undefined;
    return typeof status === "string" && /^[a-z-]{1,32}$/.test(status) ? status : "failed";
  } catch {
    return "failed";
  }
}

function indexMissing(home: string): boolean {
  try {
    lstatSync(join(knowledgeDir(home), "index.md"));
    return false;
  } catch {
    return true;
  }
}

/** One sync run, logged. Never throws. */
export async function runKnowledgeSync(options: SyncOptions): Promise<SyncResult> {
  const fetchedAt = (options.now ?? (() => new Date()))().toISOString();
  let result: SyncResult;
  try {
    result = await sync(options, fetchedAt);
  } catch (err) {
    result = { status: "failed", reason: err instanceof SyncFailure ? err.code : "error", files: 0, bytes: 0, sha256: null, fetched_at: fetchedAt };
  }
  // After a swap; after an unchanged run only when the index is missing. Never changes the status.
  if (result.status === "ok" || (result.status === "unchanged" && indexMissing(options.home))) {
    result.index = await refreshKnowledgeIndex(options);
  }
  appendSyncLog(options.home, result);
  return result;
}

export interface RetireResult {
  /** `off`: no set is left in knowledge/; `skipped`: another run holds the set's lock; `failed`: see reason. */
  status: "off" | "skipped" | "failed";
  /** `moved`, `absent` (there was no set), `locked`, `bad-set`, `write-failed`. */
  reason: string;
  /** The `knowledge/index.md` step's outcome, when it ran. */
  index?: string;
}

/**
 * Switch a set off (the v3 wake's `--pack none`): under the set's lock, move
 * `knowledge/<set>/` to `knowledge-prev/<set>/` (replacing what was there),
 * marked RETIRED_MARKER first so the move is one rename and a later run never
 * restores it, then regenerate `knowledge/index.md`. A set that is not a real
 * directory (a symlink) is removed, never followed. No request, no log line.
 * Never throws.
 */
export async function retireKnowledgeSet(options: { home: string; set: string; knowledgeIndex?: SyncOptions["knowledgeIndex"] }): Promise<RetireResult> {
  const { home, set } = options;
  if (typeof set !== "string" || !SET_NAME_RE.test(set)) return { status: "failed", reason: "bad-set" };
  let out: RetireResult;
  const isDir = (path: string): boolean | null => {
    try {
      return lstatSync(path).isDirectory();
    } catch {
      return null;
    }
  };
  // With no set to move, a copy already in prev is marked off too, so no later recovery restores it.
  const markPrev = (): void => {
    if (isDir(previousSetDir(home, set))) writeFileSync(join(previousSetDir(home, set), RETIRED_MARKER), "", { mode: 0o600 });
  };
  try {
    if (!existsSync(knowledgeDir(home))) {
      // No knowledge/ (so no set and no lock to take): a copy left in prev is still marked off.
      markPrev();
      out = { status: "off", reason: "absent" };
    } else {
      const lock = acquireLock(home, set, Date.now());
      if (!lock) return { status: "skipped", reason: "locked" };
      try {
        const current = currentSetDir(home, set);
        const kind = isDir(current);
        if (kind === null) {
          markPrev();
          out = { status: "off", reason: "absent" };
        } else if (!kind) {
          // Not a set this sync wrote (a symlink, a file): removed, never followed.
          rmSync(current, { force: true });
          markPrev();
          out = { status: "off", reason: "moved" };
        } else {
          writeFileSync(join(current, RETIRED_MARKER), "", { mode: 0o600 });
          mkdirSync(previousRoot(home), { recursive: true, mode: 0o700 });
          rmSync(previousSetDir(home, set), { recursive: true, force: true });
          renameSync(current, previousSetDir(home, set));
          out = { status: "off", reason: "moved" };
        }
      } finally {
        rmSync(lock, { recursive: true, force: true });
      }
    }
  } catch {
    return { status: "failed", reason: "write-failed" };
  }
  out.index = await refreshKnowledgeIndex({ home, knowledgeIndex: options.knowledgeIndex });
  return out;
}

export function wakeLine(result: SyncResult): string {
  return JSON.stringify({ wakeAgent: false, reason: `knowledge-${result.status}-${result.reason}`.replace(/[^A-Za-z0-9:_-]/g, "").slice(0, 64) });
}

if (import.meta.main) {
  // stdout is the job's output: anything else goes to stderr.
  console.log = console.error;
  const home = process.env.HERMES_HOME?.trim() || process.cwd();
  const result = await runKnowledgeSync({ home });
  process.stderr.write(`knowledge-sync: ${result.status} ${result.reason} files=${result.files} bytes=${result.bytes}\n`);
  process.stdout.write(`${wakeLine(result)}\n`, () => process.exit(exitCode(result)));
}
