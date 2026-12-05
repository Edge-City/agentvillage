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
import { existsSync, linkSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CONTENT_CAP, openStore, readStore, StoreReadError, storePath, withStore } from "../archive_store";
import { FakeStore, hermesDdl } from "./archive_fixtures";

const ref = process.env.AV_HERMES_JOBAPI_TEST_DIR ?? "/Users/carter/dev/hermes-agent-ref-v2026.9.24";
const HERMES = existsSync(join(ref, "hermes_state.py"));
/**
 * review-b VERDICT L74480 M1 (bun CI red: `journal_mode` `delete` where this test wanted `wal`). Hermes's SessionDB
 * keeps a store out of WAL when the SQLite its Python links has the WAL-reset bug, 3.7.0 to 3.51.2 (hermes_state_wal.py
 * `is_sqlite_wal_reset_vulnerable`, used by `apply_wal_with_fallback`). CI's setup-python 3.11 on Ubuntu links the
 * system SQLite (3.45.1 on 24.04, in that range); the box image's Hermes links 3.53.4 and this Mac's Python 3.54.0,
 * both outside it. So the test was wrong, not the code: the live-writer test needs a writer that keeps WAL, as the
 * box's does. Asked of the writer's own Python and the pinned Hermes: when Hermes would refuse WAL there, the live
 * writer is the plain sqlite3 one (WAL by pragma), and a test of its own checks that the pusher refuses the store
 * Hermes leaves in DELETE mode (`store_not_wal`, the box's S3 case).
 */
const VULNERABLE = HERMES && (() => {
  const env = { ...(process.env as Record<string, string>) };
  delete env.PYTHONHOME;
  delete env.PYTHONPATH;
  const r = Bun.spawnSync(["python3", "-I", "-c", "import sys; sys.path.insert(0, sys.argv[1]); from hermes_state_wal import is_sqlite_wal_reset_vulnerable as v; import sqlite3; print('yes' if v() else 'no', sqlite3.sqlite_version)", ref], { env });
  const out = r.stdout.toString().trim();
  if (r.exitCode !== 0 || !/^(yes|no) /.test(out)) throw new Error(`could not ask the writer's Python about its SQLite: ${r.stderr.toString().slice(0, 200)}`);
  console.error(`archive_store_wal: writer SQLite ${out.split(" ")[1]}, WAL-reset vulnerable: ${out.split(" ")[0]}`);
  return out.startsWith("yes");
})();
/** The live writer: Hermes's own SessionDB where it keeps WAL, else the plain sqlite3 writer. */
const WRITER_MODE = HERMES && !VULNERABLE ? "hermes" : "plain";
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
    for ddl in json.loads(sys.argv[5]):
        conn.execute(ddl)
    now = time.time()
    conn.execute("INSERT INTO sessions (id, source, user_id, chat_type, started_at) VALUES ('sess-dm', 'discord', 'u-1', 'dm', ?), ('sess-group', 'telegram', 'u-2', 'group', ?)", (now, now))
    def append(sid, role, text):
        conn.execute("BEGIN IMMEDIATE")
        conn.execute("INSERT INTO messages (session_id, role, content, timestamp, observed, active, compacted, _compressed_summary) VALUES (?, ?, ?, ?, 0, 1, 0, 0)", (sid, role, text, time.time()))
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

async function startWriter(home: string, count: number, mode: "hermes" | "plain" = WRITER_MODE) {
  const script = join(home, "..", "writer.py");
  writeFileSync(script, WRITER);
  const env: Record<string, string> = { ...(process.env as Record<string, string>), HERMES_HOME: home, HOME: home };
  delete env.PYTHONHOME;
  delete env.PYTHONPATH;
  const proc = Bun.spawn(["python3", "-I", script, mode, home, String(count), ref, JSON.stringify(hermesDdl())], {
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

/** A live store with two rows (one in list form), its writer connection held open as the gateway holds it. */
function liveStore(home: string, journal: "wal" | "delete" = "wal"): FakeStore {
  const store = new FakeStore(home, journal).session({ id: "s-1", source: "discord" });
  store.add({ session_id: "s-1", role: "user", content: "synthetic", timestamp: 1001 });
  store.add({ session_id: "s-1", role: "assistant", content: [{ type: "text", text: "parts" }], timestamp: 1002 });
  return store;
}

const digest = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

test.if(VULNERABLE)("M1 / S3 (review-b VERDICT L74480): on a SQLite with the WAL-reset bug Hermes's own SessionDB leaves the store in DELETE mode, and the pusher refuses it (store_not_wal) before any read", async () => {
  const root = scratch();
  const home = join(root, "home");
  Bun.spawnSync(["mkdir", "-p", home]);
  const writer = await startWriter(home, 1, "hermes");
  expect(new Database(storePath(home), { readonly: true }).query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" });
  expect(() => withStore(home, (s) => s.rowsAfter(0, 1))).toThrow("store_not_wal");
  writer.go();
  await writer.summary();
  expect(await writer.stop()).toBe(0);
}, 60_000);

test("7.0: the open never writes: a write and a checkpoint through the handle are refused, the store's bytes unchanged", () => {
  const home = scratch();
  const writer = liveStore(home);
  const before = { db: digest(storePath(home)), wal: digest(`${storePath(home)}-wal`) };
  const store = openStore(home);
  expect(() => store.db.exec("INSERT INTO messages (session_id, role, content, timestamp) VALUES ('s-1', 'user', 'x', 1)")).toThrow(/readonly|read-only|query_only|attempt to write/i);
  expect(() => store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)")).toThrow();
  // Not only query_only: with it switched off the handle still cannot write, because the open itself is read-only.
  store.db.exec("PRAGMA query_only = 0");
  expect(() => store.db.exec("INSERT INTO messages (session_id, role, content, timestamp) VALUES ('s-1', 'user', 'x', 1)")).toThrow(/readonly|read-only|attempt to write/i);
  const rows = store.rowsAfter(0, 10);
  expect(rows.map((r) => [r.id, r.role, r.content])).toEqual([[1, "user", "synthetic"], [2, "assistant", [{ type: "text", text: "parts" }]]]);
  store.close();
  expect({ db: digest(storePath(home)), wal: digest(`${storePath(home)}-wal`) }).toEqual(before);
  writer.close();
});

test("7.0: a store not in WAL mode is refused before any read (a reader's lock would block the writer there)", () => {
  const home = scratch();
  const writer = liveStore(home, "delete");
  // S3 (review-b VERDICT L74480): with no sidecars, as Hermes leaves a DELETE-mode store, the file's header refuses it
  // (not store_unopenable, which is retried for ever and never counted)
  expect(() => openStore(home)).toThrow(new StoreReadError("store_not_wal"));
  // and with empty sidecars beside it, the same
  writeFileSync(`${storePath(home)}-wal`, "");
  writeFileSync(`${storePath(home)}-shm`, "");
  expect(() => openStore(home)).toThrow(new StoreReadError("store_not_wal"));
  writer.close();
});

test("7.0: a WAL store with no -wal and -shm (no gateway has it open) is not opened, and nothing is created", () => {
  const home = scratch();
  const db = liveStore(home);
  db.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  for (const side of ["-wal", "-shm"]) rmSync(`${storePath(home)}${side}`, { force: true });
  const before = readdirSync(home).sort();
  expect(() => openStore(home)).toThrow(new StoreReadError("store_unopenable"));
  expect(readdirSync(home).sort()).toEqual(before);
});

test("7.0: no store, and a link at the store's path, are refused", () => {
  const home = scratch();
  expect(() => openStore(home)).toThrow(new StoreReadError("store_missing"));
  const other = scratch();
  const writer = liveStore(other);
  symlinkSync(storePath(other), storePath(home));
  symlinkSync(`${storePath(other)}-wal`, `${storePath(home)}-wal`);
  symlinkSync(`${storePath(other)}-shm`, `${storePath(home)}-shm`);
  expect(() => openStore(home)).toThrow(new StoreReadError("store_not_file"));
  writer.close();
});

test("7.0: a link at the -wal or the -shm, and a second hard link to the store, are refused", () => {
  for (const side of ["-wal", "-shm"]) {
    const home = scratch();
    const writer = liveStore(home);
    const elsewhere = join(scratch(), "moved");
    renameSync(`${storePath(home)}${side}`, elsewhere);
    symlinkSync(elsewhere, `${storePath(home)}${side}`);
    expect(() => openStore(home)).toThrow(new StoreReadError("store_not_file"));
    writer.close();
  }
  const home = scratch();
  const writer = liveStore(home);
  linkSync(storePath(home), join(home, "second-name.db"));
  expect(() => openStore(home)).toThrow(new StoreReadError("store_not_file"));
  writer.close();
});

test("7.0: a store swapped for another between the check and the open is detected", () => {
  const home = scratch();
  const writer = liveStore(home);
  const other = scratch();
  const otherWriter = liveStore(other);
  otherWriter.add({ session_id: "s-1", role: "user", content: "another store", timestamp: 1003 });
  expect(() => openStore(home, {
    beforeOpen: () => {
      // The agent renames another store, with its sidecars, over the one just checked.
      for (const side of ["", "-wal", "-shm"]) renameSync(`${storePath(other)}${side}`, `${storePath(home)}${side}`);
    },
  })).toThrow(new StoreReadError("store_swapped"));
  writer.close();
  otherWriter.close();
});

test("7.0: the store's path swapped for another file once SQLite has opened the checked one is detected (the second lstat)", () => {
  const home = scratch();
  const writer = liveStore(home);
  const other = scratch();
  const otherWriter = liveStore(other);
  otherWriter.add({ session_id: "s-1", role: "user", content: "another store", timestamp: 1004 });
  expect(() => openStore(home, {
    afterOpen: () => {
      // SQLite holds the checked files; the agent now renames another store over the path. Every descriptor is still a
      // checked file, so only the paths' second lstat can see it.
      renameSync(storePath(other), storePath(home));
    },
  })).toThrow(new StoreReadError("store_swapped"));
  // The same at the -wal and the -shm, which SQLite's own moved-file check (the main file only) does not watch.
  // Each side on a fresh, whole store: reusing the one swapped above left a mix of three stores' files, which SQLite
  // could answer busy before the hook ran (seen once in four local runs as `store_busy`).
  for (const side of ["-wal", "-shm"]) {
    const h = scratch();
    const hw = liveStore(h);
    const o = scratch();
    const ow = liveStore(o);
    expect(() => openStore(h, { afterOpen: () => renameSync(`${storePath(o)}${side}`, `${storePath(h)}${side}`) })).toThrow(new StoreReadError("store_swapped"));
    ow.close();
    hw.close();
  }
  writer.close();
  otherWriter.close();
});

test("7.0: messages or sessions as a view or a virtual table (store_not_table), or with columns that are not Hermes's (store_schema), are refused", () => {
  const cases: [string, (db: FakeStore) => void, string][] = [
    ["a view named messages", (s) => { s.db.exec("ALTER TABLE messages RENAME TO m2"); s.db.exec("CREATE VIEW messages AS SELECT * FROM m2"); }, "store_not_table"],
    ["a view named sessions", (s) => { s.db.exec("ALTER TABLE sessions RENAME TO s2"); s.db.exec("CREATE VIEW sessions AS SELECT * FROM s2"); }, "store_not_table"],
    ["an extra column", (s) => s.db.exec("ALTER TABLE messages ADD COLUMN extra TEXT"), "store_schema"],
    ["a missing column", (s) => s.db.exec("ALTER TABLE sessions DROP COLUMN tool_names"), "store_schema"],
    ["a column of another type", (s) => {
      s.db.exec("ALTER TABLE messages RENAME TO m2");
      s.db.exec(hermesDdl()[1]!.replace("timestamp REAL", "timestamp TEXT"));
    }, "store_schema"],
    ["a sessions table with no primary key", (s) => {
      s.db.exec("ALTER TABLE sessions RENAME TO s2");
      s.db.exec(hermesDdl()[0]!.replace("id TEXT PRIMARY KEY", "id TEXT"));
    }, "store_schema"],
  ];
  for (const [name, change, want] of cases) {
    const home = scratch();
    const store = liveStore(home);
    change(store);
    let code = "opened";
    try {
      openStore(home).close();
    } catch (err) {
      code = (err as StoreReadError).code;
    }
    expect([name, code]).toEqual([name, want]);
    store.close();
  }
});

test("7.0: the bounded read: a child process gives the same rows, text is cut at the cap, and a read past its time is killed", () => {
  const home = scratch();
  const writer = liveStore(home);
  writer.add({ session_id: "s-1", role: "user", content: "x".repeat(CONTENT_CAP + 5), timestamp: 1004 });
  writer.add({ session_id: "s-1", role: "tool", content: "tool output, never read", timestamp: 1005 });
  writer.add({ session_id: "s-1", role: "user", content: "after the cap", timestamp: 1006 });
  const inProcess = withStore(home, (s) => s.rowsAfter(0, 500));
  const child = readStore(home, { mark: 0, limit: 500 });
  expect("rows" in child && child.rows).toEqual(inProcess);
  expect(inProcess.map((r) => [r.id, r.too_large, r.content === null])).toEqual([[1, false, false], [2, false, false], [3, true, true]]);
  // The read stopped at the row that passed the cap: rows 4 and 5 are the next batch's. A tool row's text is never read.
  expect(withStore(home, (s) => s.rowsAfter(3, 500)).map((r) => [r.id, r.role, r.content])).toEqual([[4, "tool", null], [5, "user", "after the cap"]]);
  expect(readStore(home, { max: true })).toEqual({ max: 5 });
  expect(() => readStore(home, { max: true }, 1)).toThrow(new StoreReadError("store_timeout"));
  expect(() => readStore(scratch(), { max: true })).toThrow(new StoreReadError("store_missing"));
  writer.close();
});
