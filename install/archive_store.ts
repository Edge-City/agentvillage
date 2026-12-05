#!/usr/bin/env bun
/**
 * The archive pusher's read of Hermes's session store (Discord spec v2.2 D15 "Reading the session store", slice 7
 * item 7.0). The pusher reads `$HERMES_HOME/state.db` beside a running gateway, so the read must never write, never
 * take a lock the gateway waits on, and never be pointed at another file or made unbounded by the agent, which owns
 * the home and the store. Read at Hermes v2026.9.24 (f97608f):
 *
 * - The store is SQLite in WAL mode on the box: the image's Hermes links SQLite 3.53.4 (its Dockerfile), outside the
 *   WAL-reset range, so `apply_wal_with_fallback` (hermes_state_wal.py) keeps or enables WAL; a store left in DELETE
 *   mode (`database.journal_mode: delete`, a cross-VM filesystem, a vulnerable SQLite) is refused (`store_not_wal`):
 *   in DELETE mode a reader's shared lock does block the writer's commit. The file's own header (bytes 18 and 19) is
 *   read first, so such a store is refused as `store_not_wal` even with no -wal and -shm beside it (S3).
 * - In WAL mode a reader never blocks the writer and the writer never blocks a reader (sqlite.org/wal.html). The open
 *   is SQLITE_OPEN_READONLY with SQLITE_OPEN_NOFOLLOW (bun:sqlite passes open flags through), so no statement can
 *   write, no checkpoint runs (not even at close) and a link at the store's path is refused by SQLite itself
 *   (SQLITE_CANTOPEN_SYMLINK); `PRAGMA query_only` is a second guard. The `-shm` is mapped as every WAL reader maps
 *   it, as Hermes's own read-only openers do (`readonly_shm` is not used: it is the less-travelled path for a reader
 *   beside a live writer). A store whose `-wal` and `-shm` are absent (no gateway has it open) cannot be opened
 *   read-only, and nothing is created: `store_unopenable`.
 * - The files are the ones checked. Before the open: the store, its `-wal` and its `-shm` are each a regular file
 *   (by lstat, never through a link), with one link, owned by this process's user; the store is also opened once
 *   O_NOFOLLOW and its fstat compared with the lstat (then that descriptor is closed BEFORE SQLite opens the file: a
 *   second descriptor of ours closed later would drop SQLite's POSIX locks). After the first statement: every
 *   descriptor SQLite opened is one of the three files checked (device and inode), the store's among them, and a
 *   second lstat of each matches the first. Any difference: `store_swapped`. Run as root: `store_as_root` (the
 *   pusher runs as the agent; a root reader is the case where a swapped link could reach another user's file).
 * - The tables are Hermes's. `messages` and `sessions` must be plain tables (not views, not virtual tables) whose
 *   columns are exactly v2026.9.24's (name, declared type, primary key), `sessions.id` with its primary-key index;
 *   otherwise `store_schema` (a view or a virtual table in their place: `store_not_table`). A Hermes that changes either
 *   table stops the pusher here until the lists are updated.
 * - Bounded. Each read runs in a child process (`bun install/archive_store.ts read|max`) with a fixed time limit
 *   (READ_TIMEOUT_MS; killed past it: `store_timeout`) and an output limit; bun:sqlite has no progress handler or
 *   interrupt, so the bound is the process. Text is read only for `user` and `assistant` rows, each cut in SQL to
 *   CONTENT_CAP characters (a longer one is marked `too_large` and never sent), and a read stops once the rows'
 *   text passes CONTENT_CAP in all (the wire's 1 MiB a batch); at most `limit` rows (the wire's 500). The child gets
 *   only HERMES_HOME and PATH: never the relay key.
 * - `messages.id` is `INTEGER PRIMARY KEY AUTOINCREMENT`: it only grows and is never reused, so it is the mark
 *   (7.5b). `sessions` holds the platform (`source`), the chat type and the start time. Content in list or dict form
 *   is stored as `"\x00json:" + JSON` (hermes_state.py `_CONTENT_JSON_PREFIX`); it is decoded here.
 * - Lineage (lead ANSWER L74302 (3)): each row carries the root of its session's `sessions.parent_session_id` chain
 *   (`lineageRoot`): a session with no parent is its own root. The walk takes at most LINEAGE_MAX_DEPTH parent steps
 *   and never visits a session twice; when it breaks (the cap reached, a cycle, a parent id with no session row or not
 *   shaped as a session id) the root is the last id it reached and `lineage_cut` is set (sent, and counted in the
 *   status as `lineage_cut`).
 */
import { Database, constants as SQL } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, type Stats } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const STORE_FILE = "state.db";
export const storePath = (home: string): string => join(home, STORE_FILE);
/** Hermes's prefix for list or dict content (hermes_state.py `_CONTENT_JSON_PREFIX`). */
export const CONTENT_JSON_PREFIX = "\x00json:";
/** A busy or transient I/O error on the open or a read is tried this many times in all, READ_RETRY_MS apart. */
export const READ_RETRIES = 5;
export const READ_RETRY_MS = 50;
/** SQLite's own wait on a lock, per statement: short, and a read-only WAL reader waits on none the writer holds. */
export const BUSY_TIMEOUT_MS = 200;
/** A read's child process is killed past this (process start included). */
export const READ_TIMEOUT_MS = 10_000;
/** Text cap, in characters: per row (longer: `too_large`), and a read stops once its rows' text passes it. The wire's 1 MiB a batch. */
export const CONTENT_CAP = 1024 * 1024;
/** The most parent steps a lineage walk takes (lineageRoot); past it the root is the id reached, marked cut. */
export const LINEAGE_MAX_DEPTH = 64;
/** A session id as the wire takes it (the intake's SESSION). */
const LINEAGE_ID = /^[A-Za-z0-9_.:@-]{1,128}$/;

/**
 * The root of `id`'s parent chain. `parentOf(x)`: the parent_session_id of session x (null or "" for none), or
 * undefined when there is no session row for x. Never more than LINEAGE_MAX_DEPTH steps, never a session twice:
 * { root, cut } with cut true when the walk broke (cap, cycle, a missing row above the start, a malformed id).
 */
export function lineageRoot(id: string, parentOf: (x: string) => string | null | undefined, maxDepth: number = LINEAGE_MAX_DEPTH): { root: string; cut: boolean } {
  const seen = new Set<string>([id]);
  let cur = id;
  for (let step = 0; step < maxDepth; step += 1) {
    const parent = parentOf(cur);
    if (parent === undefined) return { root: cur, cut: cur !== id }; // no row: the start's own absence is not a break here (the row is left out elsewhere)
    if (parent === null || parent === "") return { root: cur, cut: false };
    if (!LINEAGE_ID.test(parent) || seen.has(parent)) return { root: cur, cut: true };
    seen.add(parent);
    cur = parent;
  }
  // At the cap: a parent still named is a cut, and so is a session the walk reached that has no row (as at :79; Codex
  // VERDICT on eeb26135: the missing session read as undefined must not end uncut at exactly the cap).
  const last = parentOf(cur);
  if (last === undefined) return { root: cur, cut: cur !== id };
  return { root: cur, cut: last !== null && last !== "" };
}

/** The child's output is refused past this. */
export const READ_MAX_OUTPUT = 32 * 1024 * 1024;

/**
 * Hermes v2026.9.24's two tables, column by column (name, declared type, primary key), as `PRAGMA table_info` reads
 * them on a store its SessionDB made (hermes_state_common.py SCHEMA_SQL, schema version 30).
 */
export const HERMES_MESSAGES_COLUMNS: readonly (readonly [string, string, number])[] = [
  ["id", "INTEGER", 1], ["session_id", "TEXT", 0], ["role", "TEXT", 0], ["content", "TEXT", 0], ["tool_call_id", "TEXT", 0],
  ["tool_calls", "TEXT", 0], ["tool_name", "TEXT", 0], ["effect_disposition", "TEXT", 0], ["timestamp", "REAL", 0],
  ["token_count", "INTEGER", 0], ["finish_reason", "TEXT", 0], ["reasoning", "TEXT", 0], ["reasoning_content", "TEXT", 0],
  ["reasoning_details", "TEXT", 0], ["codex_reasoning_items", "TEXT", 0], ["codex_message_items", "TEXT", 0],
  ["platform_message_id", "TEXT", 0], ["observed", "INTEGER", 0], ["_compressed_summary", "INTEGER", 0], ["active", "INTEGER", 0],
  ["compacted", "INTEGER", 0], ["api_content", "TEXT", 0], ["display_kind", "TEXT", 0], ["display_metadata", "TEXT", 0],
  ["display_identity", "BLOB", 0], ["display_order", "INTEGER", 0],
];
export const HERMES_SESSIONS_COLUMNS: readonly (readonly [string, string, number])[] = [
  ["id", "TEXT", 1], ["source", "TEXT", 0], ["user_id", "TEXT", 0], ["session_key", "TEXT", 0], ["chat_id", "TEXT", 0],
  ["chat_type", "TEXT", 0], ["thread_id", "TEXT", 0], ["display_name", "TEXT", 0], ["origin_json", "TEXT", 0],
  ["expiry_finalized", "INTEGER", 0], ["model", "TEXT", 0], ["model_config", "TEXT", 0], ["system_prompt", "TEXT", 0],
  ["system_prompt_hash", "TEXT", 0], ["parent_session_id", "TEXT", 0], ["started_at", "REAL", 0], ["ended_at", "REAL", 0],
  ["end_reason", "TEXT", 0], ["message_count", "INTEGER", 0], ["tool_call_count", "INTEGER", 0], ["input_tokens", "INTEGER", 0],
  ["output_tokens", "INTEGER", 0], ["cache_read_tokens", "INTEGER", 0], ["cache_write_tokens", "INTEGER", 0],
  ["reasoning_tokens", "INTEGER", 0], ["cwd", "TEXT", 0], ["git_branch", "TEXT", 0], ["git_repo_root", "TEXT", 0],
  ["git_metadata_generation", "INTEGER", 0], ["billing_provider", "TEXT", 0], ["billing_base_url", "TEXT", 0],
  ["billing_mode", "TEXT", 0], ["estimated_cost_usd", "REAL", 0], ["actual_cost_usd", "REAL", 0], ["cost_status", "TEXT", 0],
  ["cost_source", "TEXT", 0], ["pricing_version", "TEXT", 0], ["title", "TEXT", 0], ["title_source", "TEXT", 0],
  ["last_activity_at", "REAL", 0], ["last_activity_description", "TEXT", 0], ["last_activity_provenance", "TEXT", 0],
  ["api_call_count", "INTEGER", 0], ["handoff_state", "TEXT", 0], ["handoff_platform", "TEXT", 0], ["handoff_error", "TEXT", 0],
  ["compression_failure_cooldown_until", "REAL", 0], ["compression_failure_error", "TEXT", 0],
  ["compression_fallback_streak", "INTEGER", 0], ["compression_ineffective_count", "INTEGER", 0],
  ["compression_recovery_deadline", "REAL", 0], ["profile_name", "TEXT", 0], ["transport_profile", "TEXT", 0],
  ["rewind_count", "INTEGER", 0], ["archived", "INTEGER", 0], ["pinned", "INTEGER", 0], ["hidden", "INTEGER", 0],
  ["last_read_at", "REAL", 0], ["tool_names", "TEXT", 0],
];

/** One message row with its session's fields, as the pusher needs them. Nothing else is read. */
export interface StoreRow {
  id: number;
  session_id: string;
  role: string;
  /** Decoded: a string, a list or dict of content parts, or null (always null for a role other than user and assistant). */
  content: unknown;
  /** The text was longer than CONTENT_CAP characters: cut, never sent. */
  too_large: boolean;
  timestamp: number;
  observed: boolean;
  /** Hermes's display rule: shown when active, or compacted into a summary (`_DISPLAY_ACTIVE_CLAUSE`). */
  shown: boolean;
  compressed_summary: boolean;
  display_kind: string | null;
  /** From the session: the platform (`sessions.source`), the chat type and the start time; null when the session row is missing. */
  platform: string | null;
  chat_type: string | null;
  /**
   * The session's chat id (`sessions.chat_id`): an identifier, sent to the control plane only, beside the rows of a DM
   * session (archive_push.ts dm_chats, the DM proof, lead RULED L74580), never in a line; null when Hermes kept none.
   */
  chat_id: string | null;
  /**
   * The message's platform id (`messages.platform_message_id`): on a resident's row the relay delivered, the relay's own id
   * for that message (Hermes's relay adapter takes the frame's message_id, the connector's router_queue id, and the gateway
   * keeps it on the user row it persists). Sent only beside a DM row on a platform the control plane can prove (dm_msgs,
   * the per-row tie, lead RULED L74765), never in a line; null when Hermes kept none.
   */
  relay_id: string | null;
  started_at: number | null;
  /** The root of the session's parent chain (lineageRoot), and whether the walk broke. */
  lineage_root?: string;
  lineage_cut?: boolean;
}

export type StoreError =
  | "store_missing" | "store_not_file" | "store_unopenable" | "store_not_wal" | "store_schema" | "store_busy"
  | "store_not_table" | "store_swapped" | "store_as_root" | "store_timeout" | "store_read_failed";

export class StoreReadError extends Error {
  constructor(readonly code: StoreError) {
    super(code);
  }
}

const TRANSIENT = /SQLITE_(BUSY|LOCKED|IOERR|PROTOCOL)/;

function transient(err: unknown): boolean {
  const code = (err as { code?: unknown })?.code;
  return typeof code === "string" && TRANSIENT.test(code);
}

function retrying<T>(fn: () => T): T {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return fn();
    } catch (err) {
      if (!transient(err) || attempt >= READ_RETRIES) throw err;
      Bun.sleepSync(READ_RETRY_MS);
    }
  }
}

/** Content as Hermes stores it, decoded (hermes_state.py `_decode_content`); an undecodable JSON form stays the raw string. */
export function decodeContent(raw: unknown): unknown {
  if (typeof raw === "string" && raw.startsWith(CONTENT_JSON_PREFIX)) {
    try {
      return JSON.parse(raw.slice(CONTENT_JSON_PREFIX.length));
    } catch {
      return raw;
    }
  }
  return raw ?? null;
}

/** A read-only handle on the store, closed by `close()`. */
export interface StoreHandle {
  /** The highest `messages.id`, or 0 for an empty store. */
  maxId(): number;
  /** Up to `limit` rows with `id > mark`, in id order, every role, each with its session's fields; stops once the text passes CONTENT_CAP. */
  rowsAfter(mark: number, limit: number): StoreRow[];
  /** The handle itself, for the test that a write through it is refused. */
  readonly db: Database;
  close(): void;
}

const euid = (): number => (typeof process.geteuid === "function" ? process.geteuid() : -1);
type Ident = { dev: number; ino: number };
const same = (a: Ident, b: Ident): boolean => a.dev === b.dev && a.ino === b.ino;

/** lstat one of the three files: a regular file, one link, this user's. Absent: null. Anything else: the code. */
function checkFile(path: string, uid: number): Stats | null {
  let meta: Stats;
  try {
    meta = lstatSync(path);
  } catch {
    return null;
  }
  if (!meta.isFile() || meta.nlink !== 1 || (uid >= 0 && meta.uid !== uid)) throw new StoreReadError("store_not_file");
  return meta;
}

/** The device and inode of every descriptor this process holds that is a regular file. */
function openFiles(): Ident[] {
  const dir = process.platform === "linux" ? "/proc/self/fd" : "/dev/fd";
  const out: Ident[] = [];
  for (const entry of readdirSync(dir)) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const st = fstatSync(Number(entry)); // fstat: a stat of /dev/fd/<n> gives another device number on macOS
      if (st.isFile()) out.push({ dev: st.dev, ino: st.ino });
    } catch {
      // the directory's own descriptor, or one closed meanwhile
    }
  }
  return out;
}

function checkSchema(db: Database): void {
  const kinds = db.query("SELECT name, type, sql FROM sqlite_master WHERE name IN ('messages', 'sessions')").all() as { name: string; type: string; sql: string | null }[];
  for (const table of ["messages", "sessions"]) {
    const found = kinds.filter((k) => k.name === table);
    if (found.length !== 1 || found[0]!.type !== "table" || /^\s*CREATE\s+VIRTUAL/i.test(found[0]!.sql ?? "")) throw new StoreReadError("store_not_table");
  }
  const columns = (table: string) => (db.query(`PRAGMA table_info(${table})`).all() as { name: string; type: string; pk: number }[])
    .map((c) => [c.name, c.type.toUpperCase(), c.pk]);
  const equal = (a: unknown[][], b: readonly (readonly unknown[])[]) => a.length === b.length && a.every((c, i) => c.every((v, j) => v === b[i]![j]));
  if (!equal(columns("messages"), HERMES_MESSAGES_COLUMNS) || !equal(columns("sessions"), HERMES_SESSIONS_COLUMNS)) throw new StoreReadError("store_schema");
  const pk = (db.query("PRAGMA index_list(sessions)").all() as { origin: string }[]).some((i) => i.origin === "pk");
  if (!pk) throw new StoreReadError("store_schema");
}

const ROWS_SQL = `SELECT m.id AS id, m.session_id AS session_id, m.role AS role,
  CASE WHEN m.role IN ('user', 'assistant') THEN substr(CAST(m.content AS BLOB), 1, ${CONTENT_CAP + 1}) END AS content, m.timestamp AS timestamp,
  m.observed AS observed, m.active AS active, m.compacted AS compacted, m._compressed_summary AS compressed,
  m.display_kind AS display_kind, m.platform_message_id AS relay_id, s.source AS platform, s.chat_type AS chat_type, s.chat_id AS chat_id, s.started_at AS started_at
  FROM messages m LEFT JOIN sessions s ON s.id = m.session_id WHERE m.id > ? ORDER BY m.id LIMIT ?`;

/**
 * Open `$HERMES_HOME/state.db` read-only, or throw a StoreReadError with its code (the checks in the header).
 */
export function openStore(home: string, hooks: { beforeOpen?: () => void; afterOpen?: () => void } = {}): StoreHandle {
  const uid = euid();
  if (uid === 0) throw new StoreReadError("store_as_root");
  const path = storePath(home);
  const first = checkFile(path, uid);
  if (first === null) throw new StoreReadError("store_missing");
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw new StoreReadError("store_not_file");
  }
  try {
    if (!same(fstatSync(fd), first)) throw new StoreReadError("store_swapped");
    // review-b VERDICT L74480 S3: the file's own header says its journal mode (bytes 18 and 19, the write and read
    // format versions: 2 is WAL, 1 the rollback journal). A store Hermes keeps in DELETE mode (a WAL-reset SQLite, a
    // cross-VM filesystem, `database.journal_mode: delete`) has no -wal and -shm, so it would otherwise read as one no
    // gateway has open (store_unopenable, retried for ever) instead of the refusal it is (store_not_wal, counted).
    const header = Buffer.alloc(100);
    if (readSync(fd, header, 0, 100, 0) === 100 && header.subarray(0, 16).toString("latin1") === "SQLite format 3\0" && (header[18] !== 2 || header[19] !== 2)) {
      throw new StoreReadError("store_not_wal");
    }
  } finally {
    closeSync(fd); // before SQLite opens the file: closing it later would drop SQLite's own POSIX locks on it
  }
  const wal = checkFile(`${path}-wal`, uid);
  const shm = checkFile(`${path}-shm`, uid);
  if (wal === null || shm === null) throw new StoreReadError("store_unopenable");
  hooks.beforeOpen?.(); // tests: a swap between the check and the open
  const before = openFiles();
  let db: Database;
  try {
    db = retrying(() => new Database(path, SQL.SQLITE_OPEN_READONLY | SQL.SQLITE_OPEN_NOFOLLOW));
  } catch (err) {
    const again = [checkFile(path, uid), checkFile(`${path}-wal`, uid), checkFile(`${path}-shm`, uid)];
    if (!again.every((a, i) => a !== null && same(a, [first, wal, shm][i]!))) throw new StoreReadError("store_swapped");
    throw new StoreReadError(transient(err) ? "store_busy" : (err as { code?: string })?.code === "SQLITE_CANTOPEN_SYMLINK" ? "store_not_file" : "store_unopenable");
  }
  const checked = [first, wal, shm];
  const moved = (): boolean => {
    try {
      const again = [checkFile(path, uid), checkFile(`${path}-wal`, uid), checkFile(`${path}-shm`, uid)];
      return !again.every((a, i) => a !== null && same(a, checked[i]!));
    } catch {
      return true;
    }
  };
  const fail = (code: StoreError): never => {
    db.close();
    throw new StoreReadError(code);
  };
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    db.exec("PRAGMA query_only = 1");
    const mode = retrying(() => (db.query("PRAGMA journal_mode").get() as { journal_mode?: string } | null)?.journal_mode);
    // The files SQLite opened (the store, and with the first read its -wal and -shm) are the ones checked, and the
    // paths still name them.
    hooks.afterOpen?.(); // tests: the store's path swapped once SQLite has opened the checked files
    const now = openFiles();
    const opened = now.filter((f) => !before.some((b) => same(b, f)));
    if (!now.some((f) => same(f, first)) || !opened.every((f) => checked.some((c) => same(c, f)))) fail("store_swapped");
    if (moved()) fail("store_swapped");
    if (String(mode).toLowerCase() !== "wal") fail("store_not_wal");
    retrying(() => checkSchema(db));
  } catch (err) {
    if (err instanceof StoreReadError) {
      try { db.close(); } catch { /* closed by fail */ }
      throw err;
    }
    fail(moved() ? "store_swapped" : transient(err) ? "store_busy" : "store_unopenable");
  }
  const rows = db.query(ROWS_SQL);
  const max = db.query("SELECT COALESCE(MAX(id), 0) AS n FROM messages");
  const parentQ = db.query("SELECT parent_session_id AS p FROM sessions WHERE id = ?");
  const parentOf = (x: string): string | null | undefined => {
    const r = parentQ.get(x) as { p: unknown } | null;
    return r === null ? undefined : typeof r.p === "string" ? r.p : null;
  };
  return {
    db,
    maxId: () => Number((retrying(() => max.get()) as { n: number }).n),
    rowsAfter: (mark: number, limit: number) => retrying(() => {
      const out: StoreRow[] = [];
      const lineage = new Map<string, { root: string; cut: boolean }>();
      let text = 0;
      for (const r of rows.iterate(mark, limit) as IterableIterator<Record<string, unknown>>) {
        // Bytes, cut in SQL (a text function would stop at the NUL of Hermes's JSON prefix); UTF-8 as Hermes wrote it.
        const bytes = r.content instanceof Uint8Array ? r.content : null;
        const tooLarge = bytes !== null && bytes.length > CONTENT_CAP;
        const raw = bytes === null ? null : tooLarge ? "" : new TextDecoder().decode(bytes);
        out.push({
          id: Number(r.id),
          session_id: String(r.session_id),
          role: String(r.role),
          content: tooLarge ? null : decodeContent(raw),
          too_large: tooLarge,
          timestamp: Number(r.timestamp),
          observed: Number(r.observed ?? 0) !== 0,
          shown: Number(r.active ?? 1) === 1 || Number(r.compacted ?? 0) === 1,
          compressed_summary: Number(r.compressed ?? 0) !== 0,
          display_kind: typeof r.display_kind === "string" ? r.display_kind : null,
          platform: typeof r.platform === "string" ? r.platform : null,
          chat_type: typeof r.chat_type === "string" ? r.chat_type : null,
          chat_id: typeof r.chat_id === "string" ? r.chat_id : typeof r.chat_id === "number" && Number.isSafeInteger(r.chat_id) ? String(r.chat_id) : null,
          relay_id: typeof r.relay_id === "string" ? r.relay_id : typeof r.relay_id === "number" && Number.isSafeInteger(r.relay_id) ? String(r.relay_id) : null,
          started_at: typeof r.started_at === "number" ? r.started_at : null,
        });
        const sid = String(r.session_id);
        if (!lineage.has(sid)) lineage.set(sid, lineageRoot(sid, parentOf));
        const l = lineage.get(sid)!;
        out[out.length - 1]!.lineage_root = l.root;
        out[out.length - 1]!.lineage_cut = l.cut;
        text += bytes === null ? 0 : bytes.length;
        if (text > CONTENT_CAP) break; // the wire's 1 MiB a batch: rows past it are the next batch's
      }
      return out;
    }),
    close: () => {
      rows.finalize();
      max.finalize();
      parentQ.finalize();
      db.close();
    },
  };
}

/** Open, run `fn`, close: the handle lives only for one read. */
export function withStore<T>(home: string, fn: (store: StoreHandle) => T): T {
  const store = openStore(home);
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

const SELF = fileURLToPath(import.meta.url);

export type StoreRead = { max: number } | { rows: StoreRow[] };

/**
 * One bounded read in a child process: `max` (the highest id) or `read` (rows after `mark`). The child has only
 * HERMES_HOME and PATH, is killed past `timeoutMs`, and its output is refused past READ_MAX_OUTPUT.
 */
export function readStore(home: string, op: { max: true } | { mark: number; limit: number }, timeoutMs: number = READ_TIMEOUT_MS): StoreRead {
  const args = "max" in op ? ["max"] : ["read", String(op.mark), String(op.limit)];
  const child = spawnSync(process.execPath, ["--no-env-file", SELF, ...args], {
    env: { HERMES_HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin" },
    timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: READ_MAX_OUTPUT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
  });
  if (child.error && (child.error as NodeJS.ErrnoException).code === "ETIMEDOUT") throw new StoreReadError("store_timeout");
  if (child.signal === "SIGKILL") throw new StoreReadError("store_timeout");
  if (child.error || typeof child.stdout !== "string") throw new StoreReadError("store_read_failed");
  let out: { ok?: boolean; error?: string; max?: number; rows?: StoreRow[] };
  try {
    out = JSON.parse(child.stdout) as typeof out;
  } catch {
    throw new StoreReadError("store_read_failed");
  }
  if (!out.ok) throw new StoreReadError((typeof out.error === "string" ? out.error : "store_read_failed") as StoreError);
  return "max" in op ? { max: Number(out.max) } : { rows: out.rows ?? [] };
}

if (import.meta.main) {
  const [op, mark, limit] = process.argv.slice(2);
  const home = process.env.HERMES_HOME ?? "";
  let out: Record<string, unknown>;
  try {
    if (!home) throw new StoreReadError("store_missing");
    if (op === "max") out = { ok: true, max: withStore(home, (s) => s.maxId()) };
    else if (op === "read" && /^\d{1,15}$/.test(mark ?? "") && /^[1-9]\d{0,3}$/.test(limit ?? "")) out = { ok: true, rows: withStore(home, (s) => s.rowsAfter(Number(mark), Number(limit))) };
    else out = { ok: false, error: "store_read_failed" };
  } catch (err) {
    out = { ok: false, error: err instanceof StoreReadError ? err.code : "store_read_failed" };
  }
  process.stdout.write(JSON.stringify(out), () => process.exit(0));
}
