/**
 * The install as one flight (v3 image boxes): `--attempt <id>` on install/install.ts.
 *
 * A control plane that runs the install over an exec whose answer may be lost cannot tell, from a
 * missing receipt alone, whether the install failed, was killed, or is still running. With
 * `--attempt <id>` the install, before it changes anything:
 *
 *   1. reads the image's ref, `/opt/av-box/OVERLAY_REF` (`IMAGE_REF_FILE`): a regular file, not a
 *      link, at most 4096 bytes, a 40-hex commit after the ASCII whitespace around it is stripped.
 *      Missing or misshapen: exit 2, `{"ok":false,"error":"image-ref-missing"}`;
 *   2. makes `$HERMES_HOME/av-events/` when missing (0700). A link or a non-directory there: exit 2,
 *      `{"ok":false,"error":"attempt-path-invalid"}`;
 *   3. takes the exclusive lock `av-events/install.lock`. Held by a live installer: nothing is
 *      changed, exit 4, `{"ok":false,"error":"install-running","attempt":"<its id>"}`. A lock whose
 *      holder is dead is taken over. A lock file that cannot be read is held (`"attempt":null`); one
 *      that cannot be parsed is held until it is 15 minutes old, then taken over with one line on stderr;
 *   4. writes `av-events/install-attempt.json` (0600): `{"attempt","pid","image_ref","state":"running",
 *      "started_at","ended_at":null}`;
 *   5. removes the receipt an earlier install left, `av-events/installed-overlay-ref`, and syncs the
 *      directory. From here until this attempt succeeds the image's supervisor finds no receipt and
 *      holds, so a re-install of the same ref that fails or is killed half-way never leaves a receipt
 *      beside a half-written overlay. A directory there is left alone (the supervisor never reads one as
 *      a ref). A receipt that cannot be removed: state `failed`, the lock released, exit 2,
 *      `{"ok":false,"error":"attempt-setup-failed"}`, before the install has changed anything.
 *
 * At the end of the run (`finish`, on the process's `exit` event, so every exit path the process lives
 * to see: a return, `process.exitCode`, `process.exit(n)` anywhere, an uncaught throw):
 *
 *   - success (main() ran to its end, no promise rejection went unhandled, the exit code is 0): FIRST the receipt `av-events/installed-overlay-ref`
 *     (the image's ref and a newline, 0644), THEN the record's state `succeeded`, then the lock is
 *     released. A receipt that cannot be written makes the install fail (state `failed`, exit 1, one
 *     line on stderr). A record that cannot then be set `succeeded` gives exit 1 and one line on stderr,
 *     the lock released and this install's own receipt kept (the install itself completed); the record
 *     keeps what it last held;
 *   - any other end (the install itself did not complete): state `failed`, the lock released, no receipt
 *     (step 5 removed any earlier one);
 *   - killed outright: nothing. The record stays `running` with a dead pid, the lock stays with a
 *     dead holder and there is no receipt, so the box stays in HOLD. The control plane's read tells this
 *     apart, and the next attempt takes the lock over.
 *
 * Without `--attempt` nothing here is read, written or checked (`beginInstallAttempt` returns null).
 *
 * The files are the agent's own and can be forged; that gains it only a repeat or a skip of an install
 * of files it can already edit. The control plane checks the pid in /proc as root, and the image's
 * supervisor compares the receipt with the image's own ref. Every write is temp, fsync, rename.
 *
 * The lock: a complete lock file is put in place by link(2) from a private temp file, which fails with
 * EEXIST when a lock exists (an O_EXCL create that is never seen half written). A lock whose holder is
 * dead is removed only by the one installer that wins an O_EXCL marker named after that dead lock's
 * bytes, and only while the lock still holds those bytes; so a takeover never removes a live lock. A
 * marker left by an installer killed while clearing is passed over (the next in a short chain), never
 * removed while another installer could be racing for it (`clearDeadLock`).
 * (skills/index-network/scripts/state-lock.ts is not used: its staleness is the lock's age, and an
 * install runs up to the exec's 600 s; here a holder is dead or alive by its pid, and only a lock with no
 * usable pid goes by its age.)
 */

import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

import { readFlag } from "./args";
import { hermesHome } from "./paths";

/** The image's overlay ref, written as root at build time (the box image's supervisor reads the same file). */
export const IMAGE_REF_FILE = "/opt/av-box/OVERLAY_REF";
/** Where a holder's command line is read (Linux). Absent (macOS): a live pid is enough. */
export const PROC_ROOT = "/proc";
export const REF_MAX_BYTES = 4096;
export const ATTEMPT_FLAG = "--attempt";
export const ATTEMPT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const COMMIT_RE = /^[0-9a-f]{40}$/;

export const EVENTS_DIR_NAME = "av-events";
export const LOCK_NAME = "install.lock";
export const RECORD_NAME = "install-attempt.json";
export const RECEIPT_NAME = "installed-overlay-ref";

export const EXIT_ATTEMPT_REFUSED = 2;
export const EXIT_INSTALL_RUNNING = 4;

/** Bounded retries while two installers race over one dead lock (each round is microseconds). */
const LOCK_ROUNDS = 50;
const LOCK_BACKOFF_MS = 20;

type AttemptState = "running" | "succeeded" | "failed";

class AttemptRefusal extends Error {
  constructor(readonly word: "attempt-path-invalid" | "attempt-setup-failed", readonly detail: string) {
    super(word);
    this.name = "AttemptRefusal";
  }
}

function errCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" ? code : err instanceof Error ? err.name : "error";
}

/** Python's bytes.strip(): the ASCII whitespace only, as the supervisor strips the same files. */
function stripAsciiWhitespace(text: string): string {
  return text.replace(/^[ \t\n\r\v\f]+|[ \t\n\r\v\f]+$/g, "");
}

/** One line to stdout, written now (the process exits right after). */
function printNow(fd: 1 | 2, line: string): void {
  const buf = Buffer.from(`${line}\n`, "utf8");
  let off = 0;
  while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
}

function refuse(word: string, code: number, extra: Record<string, unknown> = {}): never {
  printNow(1, JSON.stringify({ ok: false, error: word, ...extra }));
  process.exit(code);
}

/**
 * The flag's value: null without the flag; the usage refusal (stderr, exit 1, as the installer's other
 * bad arguments) for a value that is not 1 to 64 of [A-Za-z0-9_-] or a flag given twice.
 */
export function readAttemptId(argv: string[] = process.argv): string | null {
  const given = argv.slice(2).filter((a) => a === ATTEMPT_FLAG || a.startsWith(`${ATTEMPT_FLAG}=`)).length;
  if (given === 0) return null;
  if (given > 1) {
    console.error(`error: ${ATTEMPT_FLAG} given ${given} times; give it once`);
    process.exit(1);
  }
  const id = readFlag(ATTEMPT_FLAG) ?? "";
  if (!ATTEMPT_ID_RE.test(id)) {
    console.error(`error: ${ATTEMPT_FLAG} takes 1 to 64 characters of A-Z, a-z, 0-9, _ and - (got ${id.length} characters that are not)`);
    process.exit(1);
  }
  return id;
}

/**
 * Read at most `max` + 1 bytes from a regular file opened without following a link, with the mtime of the
 * file they were read from (fstat of the same descriptor); null otherwise.
 */
function readSmallFileStat(path: string, max: number): { data: Buffer; mtimeMs: number } | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    const buf = Buffer.alloc(max + 1);
    let n = 0;
    while (n < buf.length) {
      const got = readSync(fd, buf, n, buf.length - n, null);
      if (got === 0) break;
      n += got;
    }
    return { data: buf.subarray(0, n), mtimeMs: st.mtimeMs };
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** Read at most `max` + 1 bytes from a regular file opened without following a link; null otherwise. */
function readSmallFile(path: string, max: number): Buffer | null {
  return readSmallFileStat(path, max)?.data ?? null;
}

/** The image's ref, or null when it is missing, not a regular file, a link, oversized or not a 40-hex commit. */
export function readImageRef(path: string = IMAGE_REF_FILE): string | null {
  const data = readSmallFile(path, REF_MAX_BYTES);
  if (data === null || data.length > REF_MAX_BYTES) return null;
  const ref = stripAsciiWhitespace(data.toString("utf8"));
  return COMMIT_RE.test(ref) ? ref : null;
}

function lstatOrNull(path: string) {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

/** `$HERMES_HOME/av-events`, made 0700 when missing; null when it is a link or not a directory. */
function eventsDir(): string | null {
  const dir = join(hermesHome(), EVENTS_DIR_NAME);
  let st = lstatOrNull(dir);
  if (st === null) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch {
      // judged below
    }
    st = lstatOrNull(dir);
  }
  return st !== null && st.isDirectory() && !st.isSymbolicLink() ? dir : null;
}

function syncDir(dir: string): void {
  try {
    const fd = openSync(dir, constants.O_RDONLY);
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // best effort: the file itself was synced before its rename
  }
}

function writeFileFresh(path: string, text: string, mode: number): void {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  try {
    const buf = Buffer.from(text, "utf8");
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
    fchmodSync(fd, mode);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function unlinkQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // gone already
  }
}

/** Temp, fsync, rename (and the directory synced): a reader sees the old file or the new one, whole. */
export function writeFileAtomic(dir: string, name: string, text: string, mode: number): void {
  const temp = join(dir, `.${name}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileFresh(temp, text, mode);
    renameSync(temp, join(dir, name));
  } catch (err) {
    unlinkQuietly(temp);
    throw err;
  }
  syncDir(dir);
}

/**
 * Whether `pid` may be a live installer other than this process. It is not only when the pid is unusable or
 * this process, is gone (kill gives ESRCH), has ended and only waits for its parent to collect it (an empty
 * cmdline and a /proc stat that says so), or is live with a /proc cmdline read whole, non-empty and naming
 * no install/install.ts; a holder that cannot be identified (any other kill error, a cmdline unreadable,
 * empty or past the bound) is alive.
 */
export function installerAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return false;
  // A pid reused after a restart can be this very process: it holds no lock yet, so the holder is gone.
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    const code = errCode(err);
    if (code === "ESRCH") return false;
    if (code !== "EPERM") return true;
  }
  const proc = lstatOrNull(PROC_ROOT);
  if (proc === null || !proc.isDirectory()) return true;
  const max = 1 << 16;
  const cmdline = readSmallFile(join(PROC_ROOT, String(pid), "cmdline"), max);
  if (cmdline?.length === 0 && ended(pid)) return false;
  if (cmdline === null || cmdline.length === 0 || cmdline.length > max) return true;
  return cmdline
    .toString("utf8")
    .split("\0")
    .some((arg) => arg === "install/install.ts" || arg.endsWith("/install/install.ts"));
}

/** Whether /proc's stat of `pid` says it has ended (`Z` a zombie, `X` dead): the word after the last bracket of its name. */
function ended(pid: number): boolean {
  const stat = readSmallFile(join(PROC_ROOT, String(pid), "stat"), 4096)?.toString("latin1") ?? "";
  return /^\) [ZXx] /.test(stat.slice(stat.lastIndexOf(")")));
}

/** The most of a lock file that is read; a longer one cannot be read whole. */
const LOCK_MAX_BYTES = 1 << 16;

/**
 * How long a lock that is read but cannot be parsed counts as held, from its mtime: the 600 s the
 * installer's caller gives one install to run, plus that caller's last wait after it, plus a margin. Past
 * this no caller is still waiting on the install that could have written it, so it is taken over.
 */
export const UNPARSEABLE_LOCK_MAX_AGE_MS = 900_000;

/** The attempt id at the head of a lock as takeLock writes it, for a lock that was cut short. */
const ATTEMPT_HEAD_RE = /^\{"attempt":"([A-Za-z0-9_-]{1,64})"[,}]/;

type LockSeen =
  | { kind: "gone" }
  | { kind: "unreadable" }
  | { kind: "lock"; raw: Buffer; pid: number; attempt: string | null }
  | { kind: "unparseable"; raw: Buffer; ageMs: number; attempt: string | null };

/**
 * What is at the lock's path. A file there that cannot be read (no permission, an I/O error, past the
 * bound) is `unreadable`, unless a second look finds it gone. A file read whose bytes are not a JSON object
 * with a positive safe integer `pid` is `unparseable`, with its age from the mtime of the file the bytes
 * were read from.
 */
function readLock(path: string): LockSeen {
  const st = lstatOrNull(path);
  if (st === null) return { kind: "gone" };
  if (st.isSymbolicLink() || !st.isFile()) throw new AttemptRefusal("attempt-path-invalid", `${LOCK_NAME} is not a regular file`);
  const read = readSmallFileStat(path, LOCK_MAX_BYTES);
  if (read === null || read.data.length > LOCK_MAX_BYTES) {
    // Removed between the lstat and the read: gone. Otherwise a lock is there that cannot be read.
    return lstatOrNull(path) === null ? { kind: "gone" } : { kind: "unreadable" };
  }
  const raw = read.data;
  const text = raw.toString("utf8");
  let value: unknown;
  let json = true;
  try {
    value = JSON.parse(text);
  } catch {
    json = false;
  }
  const fields = json && value !== null && typeof value === "object" && !Array.isArray(value) ? (value as { pid?: unknown; attempt?: unknown }) : null;
  const named = fields !== null ? fields.attempt : json ? null : ATTEMPT_HEAD_RE.exec(text)?.[1];
  const attempt = typeof named === "string" && ATTEMPT_ID_RE.test(named) ? named : null;
  const pid = fields?.pid;
  if (typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0) return { kind: "lock", raw, pid, attempt };
  return { kind: "unparseable", raw, ageMs: Date.now() - read.mtimeMs, attempt };
}

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** How many takeover markers one dead lock may gather from installers killed while clearing it. */
const MARKER_CHAIN = 8;

/**
 * Remove the lock at `path` only while it still holds `deadRaw`, and only as the one installer that holds
 * the marker for those bytes. Returns having done it, or having found someone else at it.
 *
 * The markers are a chain, `<lock>.takeover-<hash>` then `.1`, `.2` and on. While the lock may still hold
 * the dead bytes no marker is removed by anyone but its maker: a clearer that finds a marker whose maker is
 * dead (killed while clearing) passes on to the next one. Removing it instead would let two racers that both
 * read it dead each remove the other's fresh marker, and both would clear (OV658 N1). So at most one live
 * installer is ever past the chain for these bytes, and nothing else removes the lock while it holds them:
 * the compare and the unlink below act as one step. The clearer that removes the dead lock (whose bytes,
 * random token and all, never come back) then removes the dead makers' markers before its own.
 */
export function clearDeadLock(dir: string, path: string, deadRaw: Buffer): void {
  const chain = `${path}.takeover-${createHash("sha256").update(deadRaw).digest("hex").slice(0, 32)}`;
  const markerAt = (i: number) => (i === 0 ? chain : `${chain}.${i}`);
  const temp = join(dir, `.${LOCK_NAME}.takeover.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  writeFileFresh(temp, `${JSON.stringify({ pid: process.pid })}\n`, 0o600);
  try {
    let held = -1;
    for (let i = 0; i < MARKER_CHAIN && held < 0; i++) {
      try {
        linkSync(temp, markerAt(i));
        held = i;
      } catch (err) {
        if (errCode(err) !== "EEXIST") throw err;
        const seen = readSmallFile(markerAt(i), 4096);
        let owner: unknown = null;
        try {
          owner = seen === null ? null : JSON.parse(seen.toString("utf8"))?.pid;
        } catch {
          owner = null;
        }
        // Gone meanwhile (its maker finished), or its maker is alive and at it: back off, read the lock again.
        if (seen === null || installerAlive(owner)) {
          sleepMs(LOCK_BACKOFF_MS);
          return;
        }
        // Its maker was killed at it: that marker stays, and the next one is tried.
      }
    }
    if (held < 0) throw new AttemptRefusal("attempt-setup-failed", `${LOCK_NAME} has ${MARKER_CHAIN} takeover markers left by killed installers`);
    try {
      const now = readSmallFile(path, 1 << 16);
      if (now !== null && now.equals(deadRaw)) {
        unlinkSync(path);
        for (let i = 0; i < held; i++) unlinkQuietly(markerAt(i));
      }
    } finally {
      unlinkQuietly(markerAt(held));
    }
  } finally {
    unlinkQuietly(temp);
  }
}

export type LockTaken = { held: true; token: string } | { held: false; attempt: string | null };

/**
 * The lock, or the live holder's attempt id. The lock is read first, so an installer that finds a live
 * holder writes nothing at all; the link is still the one atomic step that decides between racers.
 *
 * A lock file that is there and cannot be read is held (attempt null). One that is read but cannot be
 * parsed is held until it is `UNPARSEABLE_LOCK_MAX_AGE_MS` old (an age below zero or not a number, a clock
 * that moved, is held too), then taken over after one line to `log` naming its length and age only.
 */
export function takeLock(dir: string, id: string, startedAt: string, log?: (line: string) => void): LockTaken {
  const path = join(dir, LOCK_NAME);
  const token = randomBytes(16).toString("hex");
  const temp = join(dir, `.${LOCK_NAME}.${process.pid}.${token.slice(0, 12)}.tmp`);
  let staged = false;
  let told = false;
  try {
    for (let round = 0; round < LOCK_ROUNDS; round++) {
      const seen = readLock(path);
      if (seen.kind === "unreadable") return { held: false, attempt: null };
      if (seen.kind === "unparseable") {
        const old = Number.isFinite(seen.ageMs) && seen.ageMs >= UNPARSEABLE_LOCK_MAX_AGE_MS;
        if (!old) return { held: false, attempt: seen.attempt };
        if (!told) log?.(`install lock: unparseable, ${seen.raw.length} bytes, ${Math.floor(seen.ageMs / 1000)} s old: taken over`);
        told = true;
        clearDeadLock(dir, path, seen.raw);
        continue;
      }
      if (seen.kind === "lock") {
        if (installerAlive(seen.pid)) return { held: false, attempt: seen.attempt };
        clearDeadLock(dir, path, seen.raw);
        continue;
      }
      if (!staged) {
        writeFileFresh(temp, `${JSON.stringify({ attempt: id, pid: process.pid, token, started_at: startedAt })}\n`, 0o600);
        staged = true;
      }
      try {
        linkSync(temp, path);
        return { held: true, token };
      } catch (err) {
        if (errCode(err) !== "EEXIST") throw err;
      }
    }
    throw new AttemptRefusal("attempt-setup-failed", `${LOCK_NAME} stayed contended`);
  } finally {
    if (staged) unlinkQuietly(temp);
  }
}

function lockToken(path: string): string | null {
  const raw = readSmallFile(path, 1 << 16);
  if (raw === null) return null;
  try {
    const token = JSON.parse(raw.toString("utf8"))?.token;
    return typeof token === "string" ? token : null;
  } catch {
    return null;
  }
}

export class InstallAttempt {
  private completed = false;
  private rejected = false;
  private finished = false;

  constructor(
    readonly id: string,
    readonly imageRef: string,
    readonly dir: string,
    private readonly token: string,
    readonly startedAt: string,
  ) {}

  writeRecord(state: AttemptState, endedAt: string | null): void {
    const record = {
      attempt: this.id,
      pid: process.pid,
      image_ref: this.imageRef,
      state,
      started_at: this.startedAt,
      ended_at: endedAt,
    };
    writeFileAtomic(this.dir, RECORD_NAME, `${JSON.stringify(record)}\n`, 0o600);
  }

  writeReceipt(): void {
    writeFileAtomic(this.dir, RECEIPT_NAME, `${this.imageRef}\n`, 0o644);
  }

  /**
   * The receipt an earlier install left goes before this one changes anything, so until this attempt
   * succeeds the supervisor finds none and holds. A directory there is left: the supervisor never reads
   * one as a ref (box-image/supervisor.py `_ready`, install-ref-missing).
   */
  removeReceipt(): void {
    const path = join(this.dir, RECEIPT_NAME);
    try {
      unlinkSync(path);
    } catch (err) {
      if (errCode(err) === "ENOENT") return;
      if (lstatOrNull(path)?.isDirectory()) return;
      throw err;
    }
    syncDir(this.dir);
  }

  /** The lock goes only while it is still this attempt's. */
  release(): void {
    const path = join(this.dir, LOCK_NAME);
    if (lockToken(path) === this.token) unlinkQuietly(path);
  }

  /** The event loop drained (`beforeExit`): main() ran to its end. Not reached by process.exit or a throw. */
  complete(): void {
    this.completed = true;
  }

  /** A promise rejection nobody handled: never a success, whatever code the exit event is given. */
  reject(): void {
    this.rejected = true;
  }

  /** The end step, once, from the process's exit event: receipt first, then the record, then the lock. */
  finish(code: number): void {
    if (this.finished) return;
    this.finished = true;
    let succeeded = this.completed && !this.rejected && code === 0;
    if (succeeded) {
      try {
        this.writeReceipt();
      } catch (err) {
        succeeded = false;
        printNow(2, `error: the install's receipt (${EVENTS_DIR_NAME}/${RECEIPT_NAME}) could not be written (${errCode(err)}); attempt ${this.id} failed`);
        process.exitCode = 1;
      }
    }
    try {
      this.writeRecord(succeeded ? "succeeded" : "failed", new Date().toISOString());
    } catch (err) {
      printNow(2, `error: the install's attempt record (${EVENTS_DIR_NAME}/${RECORD_NAME}) could not be written (${errCode(err)})`);
      if (succeeded) process.exitCode = 1;
    }
    this.release();
  }
}

/**
 * Before the install changes anything: null without `--attempt` (nothing read, written or checked);
 * otherwise the image's ref read, the lock taken, the record written `running`, the earlier receipt
 * removed, and the end step armed
 * on the process's exit. Refusals print one JSON line on stdout and exit (2, or 4 for a live install).
 */
export function beginInstallAttempt(argv: string[] = process.argv): InstallAttempt | null {
  const id = readAttemptId(argv);
  if (id === null) return null;
  const imageRef = readImageRef();
  if (imageRef === null) refuse("image-ref-missing", EXIT_ATTEMPT_REFUSED);
  const dir = eventsDir();
  if (dir === null) refuse("attempt-path-invalid", EXIT_ATTEMPT_REFUSED);
  const startedAt = new Date().toISOString();
  let taken: LockTaken;
  try {
    // stderr: stdout carries the refusal line and the install's own lines, which are read.
    taken = takeLock(dir, id, startedAt, (line) => printNow(2, line));
  } catch (err) {
    if (err instanceof AttemptRefusal) {
      printNow(2, `error: install attempt ${id}: ${err.detail}`);
      refuse(err.word, EXIT_ATTEMPT_REFUSED);
    }
    printNow(2, `error: install attempt ${id}: the lock could not be taken (${errCode(err)})`);
    refuse("attempt-setup-failed", EXIT_ATTEMPT_REFUSED);
  }
  if (!taken.held) refuse("install-running", EXIT_INSTALL_RUNNING, { attempt: taken.attempt });
  const attempt = new InstallAttempt(id, imageRef, dir, taken.token, startedAt);
  try {
    attempt.writeRecord("running", null);
  } catch (err) {
    attempt.release();
    printNow(2, `error: install attempt ${id}: the attempt record could not be written (${errCode(err)})`);
    refuse("attempt-setup-failed", EXIT_ATTEMPT_REFUSED);
  }
  // The record says running first, so a kill from here on reads as proven ended, never as an earlier success.
  try {
    attempt.removeReceipt();
  } catch (err) {
    try {
      attempt.writeRecord("failed", new Date().toISOString());
    } catch {
      // the record stays running with this pid, dead once it exits: proven ended all the same
    }
    attempt.release();
    printNow(2, `error: install attempt ${id}: the earlier receipt (${EVENTS_DIR_NAME}/${RECEIPT_NAME}) could not be removed (${errCode(err)})`);
    refuse("attempt-setup-failed", EXIT_ATTEMPT_REFUSED);
  }
  // Every end the process lives to see reaches `exit` once: a return, process.exitCode, process.exit(n)
  // anywhere, an uncaught throw. Success also needs `beforeExit` (the loop drained, so main() returned) and
  // no unhandled rejection: Bun 1.4 hands `exit` the code 0 for a rejection that then exits 1, so the
  // rejection is marked and rethrown (it still ends the process as it would have). main() makes no promise.
  process.on("beforeExit", () => attempt.complete());
  process.on("unhandledRejection", (reason) => {
    attempt.reject();
    throw reason;
  });
  process.on("exit", (code) => attempt.finish(code));
  return attempt;
}
