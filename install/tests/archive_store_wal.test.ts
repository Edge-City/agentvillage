/**
 * Slice 7 item 7.0 (Discord spec v2.2 D15, "Reading the session store"): the pusher's read-only open of
 * `$HERMES_HOME/state.db` beside a running gateway. A real SQLite file in WAL mode is held open by a writer process
 * while the pusher reads: with the pinned Hermes checkout (CI's .test-deps/hermes-agent, AV_HERMES_JOBAPI_TEST_DIR,
 * else the local reference) the writer is Hermes's own SessionDB; without it, a plain Python sqlite3 writer with the
 * same two tables. Each read returns every row past a given id, the writer is never blocked (no error, no slow
 * commit, a reader holding its snapshot open included), the open never writes, and `sessions` holds the platform,
 * the chat type and the start time.
 */
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openStore, StoreReadError, storePath, withStore } from "../archive_store";

const ref = process.env.AV_HERMES_JOBAPI_TEST_DIR ?? "/Users/carter/dev/hermes-agent-ref-v2026.9.24";
const HERMES = existsSync(join(ref, "hermes_state.py"));
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const scratch = (): string => {
  const root = mkdtempSync(join(tmpdir(), "av-test-archive-store-"));
  roots.push(root);
  return root;
};

/**
 * The writer: opens the store once and keeps it open until its stdin closes. It appends `count` user and assistant
 * rows, a few milliseconds apart, timing every commit, then prints one line with the counts and the slowest commit.
 */
const WRITER = String.raw`
import json, os, sqlite3, sys, time
mode, home, count = sys.argv[1], sys.argv[2], int(sys.argv[3])
if mode == "hermes":
    sys.path.insert(0, sys.argv[4])
    from pathlib import Path
    from hermes_state import SessionDB
    db = SessionDB(Path(home) / "state.db")
    db.create_session("sess-dm", "discord", chat_type="dm", user_id="u-1")
    db.create_session("sess-group", "telegram", chat_type="group", user_id="u-2")
    def append(sid, role, text):
        db.append_message(sid, role, text)
else:
    conn = sqlite3.connect(os.path.join(home, "state.db"), isolation_level=None, timeout=5)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, user_id TEXT, chat_type TEXT, started_at REAL NOT NULL)")
    conn.execute("CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, "
                 "timestamp REAL NOT NULL, observed INTEGER DEFAULT 0, active INTEGER NOT NULL DEFAULT 1, compacted INTEGER NOT NULL DEFAULT 0, "
                 "_compressed_summary INTEGER NOT NULL DEFAULT 0, display_kind TEXT)")
    now = time.time()
    conn.execute("INSERT INTO sessions VALUES ('sess-dm', 'discord', 'u-1', 'dm', ?), ('sess-group', 'telegram', 'u-2', 'group', ?)", (now, now))
    def append(sid, role, text):
        conn.execute("BEGIN IMMEDIATE")
        conn.execute("INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)", (sid, role, text, time.time()))
        conn.execute("COMMIT")
print(json.dumps({"ready": True}), flush=True)
sys.stdin.readline()
slowest, errors, n = 0.0, 0, 0
for i in range(count):
    started = time.monotonic()
    try:
        append("sess-dm" if i % 2 == 0 else "sess-group", "user" if i % 3 else "assistant", "synthetic row %d" % i)
        n += 1
    except Exception as e:
        errors += 1
    slowest = max(slowest, time.monotonic() - started)
    time.sleep(0.004)
print(json.dumps({"n": n, "errors": errors, "slowest_ms": round(slowest * 1000, 1)}), flush=True)
sys.stdin.readline()
`;

async function startWriter(home: string, count: number) {
  const script = join(home, "..", "writer.py");
  writeFileSync(script, WRITER);
  const env: Record<string, string> = { ...(process.env as Record<string, string>), HERMES_HOME: home, HOME: home };
  delete env.PYTHONHOME;
  delete env.PYTHONPATH;
  const proc = Bun.spawn(["python3", "-I", script, HERMES ? "hermes" : "plain", home, String(count), ref], {
    env, stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  const reader = proc.stdout.getReader();
  let buffer = "";
  const line = async (): Promise<Record<string, unknown>> => {
    for (;;) {
      const at = buffer.indexOf("\n");
      if (at >= 0) {
        const out = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        return JSON.parse(out) as Record<string, unknown>;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error(`writer ended: ${await new Response(proc.stderr).text()}`);
      buffer += new TextDecoder().decode(value);
    }
  };
  expect(await line()).toEqual({ ready: true });
  return {
    go: () => { proc.stdin.write("go\n"); proc.stdin.flush(); },
    summary: line,
    stop: async () => { proc.stdin.write("stop\n"); proc.stdin.end(); return proc.exited; },
  };
}

test("7.0: read-only reads beside a live writer return every row past the mark and never block it", async () => {
  const root = scratch();
  const home = join(root, "home");
  Bun.spawnSync(["mkdir", "-p", home]);
  const COUNT = 300;
  const writer = await startWriter(home, COUNT);
  // The store is WAL, as the gateway leaves it.
  expect(new Database(storePath(home), { readonly: true }).query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
  writer.go();
  let mark = 0;
  const seen: number[] = [];
  let heldSnapshot = false;
  const summary = writer.summary();
  let finished: Record<string, unknown> | null = null;
  void summary.then((s) => { finished = s; });
  while (finished === null) {
    withStore(home, (store) => {
      const rows = store.rowsAfter(mark, 500);
      for (const row of rows) {
        expect(row.id).toBeGreaterThan(mark);
        mark = row.id;
        seen.push(row.id);
        // `sessions` gives the platform, the chat type and a start time for every row (7.0's second check).
        expect([row.platform, row.chat_type, typeof row.started_at]).toEqual(
          row.session_id === "sess-dm" ? ["discord", "dm", "number"] : ["telegram", "group", "number"]);
        expect(typeof row.timestamp).toBe("number");
      }
      expect(store.maxId()).toBeGreaterThanOrEqual(mark);
    });
    if (!heldSnapshot && seen.length > 20) {
      // A reader that keeps its snapshot open for 800 ms while the writer goes on: the writer is not blocked
      // (its slowest commit, below), and the reader sees one consistent snapshot throughout.
      heldSnapshot = true;
      const store = openStore(home);
      store.db.exec("BEGIN");
      const before = store.maxId();
      Bun.sleepSync(800);
      expect(store.maxId()).toBe(before);
      store.db.exec("COMMIT");
      store.close();
    }
    await Bun.sleep(15);
  }
  const done = finished as unknown as { n: number; errors: number; slowest_ms: number };
  expect(done.errors).toBe(0);
  expect(done.n).toBe(COUNT);
  // A commit that waited on the reader's snapshot would take the 800 ms; WAL commits here take a few milliseconds.
  expect(done.slowest_ms).toBeLessThan(400);
  // Every row the writer committed is read, once, in id order.
  const last = withStore(home, (store) => {
    for (const row of store.rowsAfter(mark, 500)) {
      mark = row.id;
      seen.push(row.id);
    }
    return store.maxId();
  });
  expect(seen.length).toBe(COUNT);
  expect(mark).toBe(last);
  expect(new Set(seen).size).toBe(COUNT);
  expect(seen).toEqual([...seen].sort((a, b) => a - b));
  expect(heldSnapshot).toBe(true);
  expect(await writer.stop()).toBe(0);
}, 60_000);

/** A plain WAL store with the columns the pusher reads, written by bun:sqlite. */
function plainStore(home: string, journal: "wal" | "delete" = "wal"): Database {
  const db = new Database(storePath(home), { create: true });
  db.exec(`PRAGMA journal_mode=${journal}`);
  db.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, chat_type TEXT, started_at REAL NOT NULL)");
  db.exec("CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, timestamp REAL NOT NULL, "
    + "observed INTEGER DEFAULT 0, active INTEGER NOT NULL DEFAULT 1, compacted INTEGER NOT NULL DEFAULT 0, _compressed_summary INTEGER NOT NULL DEFAULT 0, display_kind TEXT)");
  db.exec("INSERT INTO sessions VALUES ('s-1', 'discord', 'dm', 1000)");
  const add = db.query("INSERT INTO messages (session_id, role, content, timestamp) VALUES ('s-1', ?, ?, ?)");
  add.run("user", "synthetic", 1001);
  add.run("assistant", `\u0000json:${JSON.stringify([{ type: "text", text: "parts" }])}`, 1002);
  add.finalize();
  return db;
}

const digest = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

test("7.0: the open never writes: a write through the handle is refused and the store's bytes are unchanged", () => {
  const home = scratch();
  const writer = plainStore(home); // held open, as the gateway holds it
  const before = { db: digest(storePath(home)), wal: digest(`${storePath(home)}-wal`) };
  const store = openStore(home);
  expect(() => store.db.exec("INSERT INTO messages (session_id, role, content, timestamp) VALUES ('s-1', 'user', 'x', 1)")).toThrow(/readonly|read-only|query_only|attempt to write/i);
  expect(() => store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)")).toThrow(); // nor may it run a checkpoint
  const rows = store.rowsAfter(0, 10);
  expect(rows.map((r) => [r.id, r.role, r.content])).toEqual([[1, "user", "synthetic"], [2, "assistant", [{ type: "text", text: "parts" }]]]);
  store.close();
  expect({ db: digest(storePath(home)), wal: digest(`${storePath(home)}-wal`) }).toEqual(before);
  writer.close();
});

test("7.0: a store not in WAL mode is refused before any read (a reader's lock would block the writer there)", () => {
  const home = scratch();
  plainStore(home, "delete").close();
  expect(() => openStore(home)).toThrow(new StoreReadError("store_not_wal"));
});

test("7.0: a WAL store with no -wal and -shm (no gateway has it open) is not opened, and nothing is created", () => {
  const home = scratch();
  const db = plainStore(home);
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  for (const side of ["-wal", "-shm"]) rmSync(`${storePath(home)}${side}`, { force: true });
  const before = readdirSync(home).sort();
  expect(() => openStore(home)).toThrow(new StoreReadError("store_unopenable"));
  expect(readdirSync(home).sort()).toEqual(before);
});

test("7.0: no store, a link at the store's path, and a store without the columns are refused", () => {
  const home = scratch();
  expect(() => openStore(home)).toThrow(new StoreReadError("store_missing"));
  const other = scratch();
  plainStore(other).close();
  symlinkSync(storePath(other), storePath(home));
  expect(() => openStore(home)).toThrow(new StoreReadError("store_not_file"));
  const bare = scratch();
  const db = new Database(storePath(bare), { create: true });
  db.exec("PRAGMA journal_mode=wal");
  db.exec("CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL)");
  db.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT)");
  expect(() => openStore(bare)).toThrow(new StoreReadError("store_schema"));
  db.close();
});
