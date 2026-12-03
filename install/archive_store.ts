/**
 * The archive pusher's read of Hermes's session store (Discord spec v2.2 D15 "Reading the session store", slice 7
 * item 7.0). The pusher reads `$HERMES_HOME/state.db` beside a running gateway, so the open must never write and
 * never take a lock the gateway waits on. Read at Hermes v2026.9.24 (f97608f):
 *
 * - The store is SQLite in WAL mode on the box: the image's Hermes links SQLite 3.53.4 (its Dockerfile), outside the
 *   WAL-reset range, so `apply_wal_with_fallback` (hermes_state_wal.py) keeps or enables WAL; a store left in DELETE
 *   mode by `database.journal_mode: delete`, a cross-VM filesystem or a vulnerable SQLite is refused here
 *   (`store_not_wal`): in DELETE mode a reader's shared lock does block the writer's commit.
 * - In WAL mode a reader never blocks the writer and the writer never blocks a reader (sqlite.org/wal.html). The open
 *   is SQLITE_OPEN_READONLY (bun:sqlite `readonly: true`), so no statement can write and no checkpoint is run, not
 *   even at close; `PRAGMA query_only` is set as a second guard. A store whose `-wal` and `-shm` are absent (no
 *   gateway has it open and the last close removed them) cannot be opened read-only, and nothing is created:
 *   `store_unopenable`, tried again at the next trigger.
 * - Each read is one SELECT, so the read snapshot lives for one statement; no transaction is held across calls and
 *   the handle is closed after the batch is read.
 * - Hermes's own read-only openers (dashboard routers, `collect_state_db_stats`, hermes_state_readpool.py) open the
 *   live store the same way and retry a transient IOERR or BUSY a few times; so does this one (READ_RETRIES).
 * - `messages.id` is `INTEGER PRIMARY KEY AUTOINCREMENT` (hermes_state_common.py SCHEMA_SQL): it only grows and is
 *   never reused, so it is the mark (7.5b). `sessions` holds the platform (`source`), the chat type (`chat_type`) and
 *   the start time (`started_at`). Content in list or dict form is stored as `"\x00json:" + JSON`
 *   (hermes_state.py `_CONTENT_JSON_PREFIX`); it is decoded here.
 */
import { Database } from "bun:sqlite";
import { lstatSync } from "node:fs";
import { join } from "node:path";

export const STORE_FILE = "state.db";
export const storePath = (home: string): string => join(home, STORE_FILE);
/** Hermes's prefix for list or dict content (hermes_state.py `_CONTENT_JSON_PREFIX`). */
export const CONTENT_JSON_PREFIX = "\x00json:";
/** A busy or transient I/O error on the open or a read is tried this many times in all, READ_RETRY_MS apart. */
export const READ_RETRIES = 5;
export const READ_RETRY_MS = 50;
/** SQLite's own wait on a lock, per statement: short, and a read-only WAL reader takes none the writer holds. */
export const BUSY_TIMEOUT_MS = 200;

/** The columns the pusher reads; a store without any of them is refused (`store_schema`). */
export const MESSAGE_COLUMNS = ["id", "session_id", "role", "content", "timestamp", "observed", "active", "compacted", "_compressed_summary", "display_kind"] as const;
export const SESSION_COLUMNS = ["id", "source", "chat_type", "started_at"] as const;

/** One message row with its session's fields, as the pusher needs them. Nothing else is read. */
export interface StoreRow {
  id: number;
  session_id: string;
  role: string;
  /** Decoded: a string, a list or dict of content parts, or null. */
  content: unknown;
  timestamp: number;
  observed: boolean;
  /** Hermes's display rule: shown when active, or compacted into a summary (`_DISPLAY_ACTIVE_CLAUSE`). */
  shown: boolean;
  compressed_summary: boolean;
  display_kind: string | null;
  /** From the session: the platform (`sessions.source`), the chat type and the start time; null when the session row is missing. */
  platform: string | null;
  chat_type: string | null;
  started_at: number | null;
}

export type StoreError = "store_missing" | "store_not_file" | "store_unopenable" | "store_not_wal" | "store_schema" | "store_busy";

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
  /** Up to `limit` rows with `id > mark`, in id order, every role, each with its session's fields. */
  rowsAfter(mark: number, limit: number): StoreRow[];
  /** The handle itself, for the test that a write through it is refused. */
  readonly db: Database;
  close(): void;
}

function columns(db: Database, table: string): Set<string> {
  return new Set((db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
}

const ROWS_SQL = `SELECT m.id AS id, m.session_id AS session_id, m.role AS role, m.content AS content, m.timestamp AS timestamp,
  m.observed AS observed, m.active AS active, m.compacted AS compacted, m._compressed_summary AS compressed,
  m.display_kind AS display_kind, s.source AS platform, s.chat_type AS chat_type, s.started_at AS started_at
  FROM messages m LEFT JOIN sessions s ON s.id = m.session_id WHERE m.id > ? ORDER BY m.id LIMIT ?`;

/**
 * Open `$HERMES_HOME/state.db` read-only, or throw a StoreReadError with its code. The path is not followed through
 * a link (the agent owns the home; a link could point the pusher at another file).
 */
export function openStore(home: string): StoreHandle {
  const path = storePath(home);
  let meta;
  try {
    meta = lstatSync(path);
  } catch {
    throw new StoreReadError("store_missing");
  }
  if (!meta.isFile()) throw new StoreReadError("store_not_file");
  let db: Database;
  try {
    db = retrying(() => new Database(path, { readonly: true, create: false }));
  } catch (err) {
    throw new StoreReadError(transient(err) ? "store_busy" : "store_unopenable");
  }
  const fail = (code: StoreError): never => {
    db.close();
    throw new StoreReadError(code);
  };
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    db.exec("PRAGMA query_only = 1");
    const mode = retrying(() => (db.query("PRAGMA journal_mode").get() as { journal_mode?: string } | null)?.journal_mode);
    if (String(mode).toLowerCase() !== "wal") fail("store_not_wal");
    const m = retrying(() => columns(db, "messages"));
    const s = retrying(() => columns(db, "sessions"));
    if (!MESSAGE_COLUMNS.every((c) => m.has(c)) || !SESSION_COLUMNS.every((c) => s.has(c))) fail("store_schema");
  } catch (err) {
    if (err instanceof StoreReadError) throw err;
    fail(transient(err) ? "store_busy" : "store_unopenable");
  }
  const rows = db.query(ROWS_SQL);
  const max = db.query("SELECT COALESCE(MAX(id), 0) AS n FROM messages");
  return {
    db,
    maxId: () => Number((retrying(() => max.get()) as { n: number }).n),
    rowsAfter: (mark: number, limit: number) =>
      (retrying(() => rows.all(mark, limit)) as Record<string, unknown>[]).map((r) => ({
        id: Number(r.id),
        session_id: String(r.session_id),
        role: String(r.role),
        content: decodeContent(r.content),
        timestamp: Number(r.timestamp),
        observed: Number(r.observed ?? 0) !== 0,
        shown: Number(r.active ?? 1) === 1 || Number(r.compacted ?? 0) === 1,
        compressed_summary: Number(r.compressed ?? 0) !== 0,
        display_kind: typeof r.display_kind === "string" ? r.display_kind : null,
        platform: typeof r.platform === "string" ? r.platform : null,
        chat_type: typeof r.chat_type === "string" ? r.chat_type : null,
        started_at: typeof r.started_at === "number" ? r.started_at : null,
      })),
    close: () => {
      rows.finalize();
      max.finalize();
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
