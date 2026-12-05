/**
 * Test fixtures for the archive pusher: a session store with Hermes v2026.9.24's two tables (archive_store.ts's
 * column lists), written in WAL mode by bun:sqlite, and synthetic rows. No text here is anyone's.
 */
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";

import { CONTENT_JSON_PREFIX, HERMES_MESSAGES_COLUMNS, HERMES_SESSIONS_COLUMNS, storePath } from "../archive_store";

/** The CREATE TABLE statements, column for column as Hermes declares them. */
export function hermesDdl(): string[] {
  const cols = (list: readonly (readonly [string, string, number])[], pk: string) =>
    list.map(([name, type, isPk]) => `${name} ${type}${isPk ? pk : ""}`).join(", ");
  return [
    `CREATE TABLE sessions (${cols(HERMES_SESSIONS_COLUMNS, " PRIMARY KEY")})`,
    `CREATE TABLE messages (${cols(HERMES_MESSAGES_COLUMNS, " PRIMARY KEY AUTOINCREMENT")})`,
  ];
}

export interface SessionSpec { id: string; source: string; chat_type?: string | null; chat_id?: string | null; started_at?: number; parent_session_id?: string | null }
export interface MessageSpec {
  session_id: string;
  role: string;
  content?: unknown;
  timestamp: number;
  observed?: boolean;
  active?: boolean;
  compacted?: boolean;
  compressed_summary?: boolean;
  display_kind?: string | null;
  /** messages.platform_message_id: on a relay-delivered resident row, the relay's own id for it (the per-row DM proof). */
  platform_message_id?: string | null;
}

/** A live store: the writer connection stays open (the gateway's), so the WAL sidecars exist. */
export class FakeStore {
  readonly db: Database;
  /** `existing`: open a store already there (a restored volume), adding no table. */
  constructor(readonly home: string, journal: "wal" | "delete" = "wal", existing = false) {
    mkdirSync(home, { recursive: true });
    this.db = new Database(storePath(home), existing ? { readwrite: true } : { create: true });
    this.db.exec(`PRAGMA journal_mode=${journal}`);
    if (!existing) for (const ddl of hermesDdl()) this.db.exec(ddl);
  }
  session(s: SessionSpec): this {
    this.db.query("INSERT INTO sessions (id, source, chat_type, chat_id, started_at, parent_session_id) VALUES (?, ?, ?, ?, ?, ?)")
      .run(s.id, s.source, s.chat_type === undefined ? "dm" : s.chat_type, s.chat_id ?? null, s.started_at ?? 1_000, s.parent_session_id ?? null);
    return this;
  }
  /** Append one message; its id. Content in list or dict form is stored the way Hermes stores it. */
  add(m: MessageSpec): number {
    const content = m.content === undefined ? null : typeof m.content === "string" || m.content === null ? m.content : `${CONTENT_JSON_PREFIX}${JSON.stringify(m.content)}`;
    const r = this.db.query(`INSERT INTO messages (session_id, role, content, timestamp, observed, active, compacted, _compressed_summary, display_kind, platform_message_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(m.session_id, m.role, content as string | null, m.timestamp, m.observed ? 1 : 0,
      m.active === false ? 0 : 1, m.compacted ? 1 : 0, m.compressed_summary ? 1 : 0, m.display_kind ?? null, m.platform_message_id ?? null);
    return Number(r.lastInsertRowid);
  }
  close(): void {
    this.db.close();
  }
}
