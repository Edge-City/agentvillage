/**
 * The keep-awake lease (docs/sleep-mode.md, "The keep-awake lease"). Under sleep mode Hermes suspends its own box when
 * it is idle, and a job `fire` runs (`hermes cron run`) is another process its idle rule does not see. Two things
 * Hermes gives us (read at v2026.9.24, never run by us):
 *
 * - `$HERMES_HOME/state/dashboard_clients.heartbeat`, whose modified time counts as inbound activity
 *   (gateway/scale_to_zero.py DASHBOARD_CLIENT_HEARTBEAT_REL; folded into the idle clock in gateway/run_shutdown.py
 *   `_scale_to_zero_is_idle`). Hermes clamps a future time to its own "now" at every idle check
 *   (`dashboard_client_last_seen`: `min(st_mtime, current)`), so a time set ahead holds the box awake until that
 *   time plus the idle timeout, with no process of ours alive.
 * - `gateway_state: "draining"` in `$HERMES_HOME/gateway_state.json` (gateway/status.py `_RUNTIME_STATUS_FILE`),
 *   written before it starts to go down, and its normal word written back if it abandons the sleep. After a suspend
 *   it accepted, and the wake that follows, Hermes leaves `draining` on disk until a resident's message arrives
 *   (gateway/run_shutdown.py), so the word alone cannot tell a drain under way from one long over.
 *
 * The lease is: read the heartbeat's prior time and set it to now plus the lease's length, never moving it back, then
 * read the gateway's state. A lease cannot be given back early: another holder (a control-plane command that took its
 * own, longer hold) may rely on the later time, so nothing here ever moves it back. "Never back" is a read then a set,
 * so it is done under a lock file beside the heartbeat (withLeaseLock): two holders racing would otherwise leave the
 * earlier time. A `draining` read is settled by the lease itself (sleep.ts takeLease): a prior time within
 * LEASE_LIVE_MS means Hermes was not idle, so no drain can be under way and the word is stale; otherwise wait
 * DRAIN_SETTLE_MS and touch again. Whether the touch holds a real Hermes awake, that it stops a new drain, and that a
 * drain freezes the box within the settle wait, only a run on a real box shows.
 */
import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, futimesSync, lstatSync, mkdirSync, openSync, readSync, unlinkSync, writeSync, type Stats } from "node:fs";
import { join } from "node:path";
import { Worker, isMainThread, workerData } from "node:worker_threads";

/** The heartbeat, relative to HERMES_HOME (Hermes's DASHBOARD_CLIENT_HEARTBEAT_REL). The control plane's lease prefix pairs with it. */
export const HEARTBEAT_REL = "state/dashboard_clients.heartbeat";
export const heartbeatPath = (home: string): string => join(home, HEARTBEAT_REL);
/**
 * The lock that makes a touch's read-compare-set one step across processes (withLeaseLock), beside the heartbeat. A
 * regular file made with O_CREAT|O_EXCL (never through a link), mode 0600, holding `<pid> <token>`; removed at the
 * step's end. Anyone else who sets the heartbeat's time must take it the same way (docs/sleep-mode.md).
 */
export const LEASE_LOCK_REL = "state/dashboard_clients.heartbeat.lock";
export const leaseLockPath = (home: string): string => join(home, LEASE_LOCK_REL);
/** A touch waits at most this long for the lock, in all; then it fails `lease-locked` and sets nothing. */
export const LEASE_LOCK_WAIT_MS = 2_000;
/** A lock this old (or dated this far ahead), or whose holder's pid is not alive, is taken over. The step it guards is a few system calls. */
export const LEASE_LOCK_STALE_MS = 3_000;
/** The wait between tries for a held lock. */
export const LEASE_LOCK_POLL_MS = 1;
/** The gateway's runtime status file, directly under HERMES_HOME (gateway/status.py `_RUNTIME_STATUS_FILE`). */
export const GATEWAY_STATE_FILE = "gateway_state.json";
/** How often a command that holds the lease renews it while it lives. */
export const LEASE_TOUCH_MS = 20_000;
/** `fire`'s lease: now plus this at its start and at each renewal, so a `fire` killed outright, or finished, leaves at most this. */
export const FIRE_LEASE_MS = 60_000;
/** The gateway state file is read up to this many bytes; a larger one is unreadable. */
export const GATEWAY_STATE_MAX_BYTES = 64 * 1024;
/** An unreadable gateway state file is read once more after this (Hermes replaces it whole, temp file then rename). */
export const GATEWAY_STATE_RETRY_MS = 200;
/**
 * A heartbeat whose prior time is at or after now minus this (or ahead of now) is live: Hermes was not idle that long,
 * and it starts a drain only after at least a minute idle, so a `draining` read then is stale and the lease goes on.
 */
export const LEASE_LIVE_MS = 40_000;
/**
 * A `draining` read with no live heartbeat waits this long, then touches again and goes on: a real drain freezes the
 * box within 15 s of starting (the process resumes after the wake that follows), and the first touch stops a new one.
 */
export const DRAIN_SETTLE_MS = 20_000;

/**
 * A lease step that refused: `lease-as-root` (the process runs as root; nothing was made or opened), `lease-not-file`
 * (the heartbeat is a link or not a regular file), `lease-not-dir` (`state` is not a real folder) or `lease-locked`
 * (another holder kept the lease's lock for LEASE_LOCK_WAIT_MS; nothing was set).
 */
export class LeaseError extends Error {
  constructor(readonly code: "lease-as-root" | "lease-not-file" | "lease-not-dir" | "lease-locked") {
    super(code);
  }
}

let euidForTests: number | undefined;

/** Tests only: answer `uid` as this process's effective uid; no argument restores the real one. */
export function useEffectiveUidForTests(uid?: number): void {
  euidForTests = uid;
}

/** This process's effective uid (the tests' stand-in when set); null where the platform has none. */
function effectiveUid(): number | null {
  if (euidForTests !== undefined) return euidForTests;
  return typeof process.geteuid === "function" ? process.geteuid() : null;
}

/** A lease failure as one word: LeaseError's code, else the error's errno code (`EACCES`, ...), else `error`. Never a path. */
export function leaseErrorCode(err: unknown): string {
  if (err instanceof LeaseError) return err.code;
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code) ? code : "error";
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** `state/` under `home`, made (0700) when missing; LeaseError `lease-not-dir` when it is not a real folder (a link is not followed). */
function stateFolder(home: string): void {
  const dir = join(home, "state");
  let folder = lstatOrNull(dir);
  if (!folder) {
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    folder = lstatSync(dir);
  }
  if (!folder.isDirectory()) throw new LeaseError("lease-not-dir");
}

/** The lock file's first bytes (at most 128), read without following a link; null when it cannot be read as a regular file. */
function readLockBody(path: string): string | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    if (!fstatSync(fd).isFile()) return null;
    const bytes = Buffer.alloc(128);
    const n = readSync(fd, bytes, 0, bytes.length, 0);
    return bytes.subarray(0, n).toString("latin1");
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** `<pid>` or `<pid> <token>` (a newline after is allowed); anything else names no holder. */
function parseLockBody(body: string | null): { pid: number | null; token: string | null } {
  const match = /^([1-9][0-9]{0,9})(?: ([0-9A-Za-z_.-]{1,64}))?\n?$/.exec(body ?? "");
  return match ? { pid: Number(match[1]), token: match[2] ?? null } : { pid: null, token: null };
}

/** Whether a process with this pid is alive on this host (signal 0 sends nothing; EPERM is another user's, alive). */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

type LockSeen = { dev: number; ino: number; mtimeMs: number; token: string | null; stale: boolean };

/**
 * The lock at `path` as it is now (lstat: a link is looked at, never followed); null when there is none. Stale: older
 * than LEASE_LOCK_STALE_MS, dated more than that ahead, or naming a holder pid (not this process's) that is not alive.
 */
function inspectLock(path: string, now: number): LockSeen | null {
  const meta = lstatOrNull(path);
  if (!meta) return null;
  const age = now - meta.mtimeMs;
  const { pid, token } = parseLockBody(readLockBody(path));
  const dead = pid !== null && pid !== process.pid && !pidAlive(pid);
  return { dev: meta.dev, ino: meta.ino, mtimeMs: meta.mtimeMs, token, stale: dead || age > LEASE_LOCK_STALE_MS || age < -LEASE_LOCK_STALE_MS };
}

/** Remove the stale lock `seen`, only when the file at the path is still that one (same file, time and token). True when removed. */
function takeOverLock(path: string, seen: LockSeen): boolean {
  const meta = lstatOrNull(path);
  if (!meta || meta.dev !== seen.dev || meta.ino !== seen.ino || meta.mtimeMs !== seen.mtimeMs) return false;
  if (parseLockBody(readLockBody(path)).token !== seen.token) return false;
  try {
    unlinkSync(path);
    return true;
  } catch {
    // Gone already, or it cannot be removed (a folder at the path): the wait's deadline ends it.
    return false;
  }
}

/** Make the lock file with `body`: true when made, false when something is at the path already (a link included: O_EXCL never follows one). */
function createLock(path: string, body: string): boolean {
  let fd: number;
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
  try {
    writeSync(fd, body);
  } catch (err) {
    closeSync(fd);
    try {
      unlinkSync(path);
    } catch {
      // the stale rule takes it over
    }
    throw err;
  }
  closeSync(fd);
  return true;
}

/**
 * Run `fn` holding the lease's lock (LEASE_LOCK_REL), so that a read-compare-set of the heartbeat's time is one step
 * against every other holder, in this process or another. A held lock is waited for, LEASE_LOCK_POLL_MS between
 * tries, at most LEASE_LOCK_WAIT_MS in all, then LeaseError `lease-locked` and `fn` is not run. A stale lock (see
 * inspectLock) is taken over. The lock is removed at the end, only while it still holds this call's token. Refused as
 * root, as touchLease is; `state/` must exist (touchLease makes it).
 */
export function withLeaseLock<T>(home: string, fn: () => T): T {
  if (effectiveUid() === 0) throw new LeaseError("lease-as-root");
  const path = leaseLockPath(home);
  const token = randomBytes(9).toString("hex");
  const deadline = Date.now() + LEASE_LOCK_WAIT_MS;
  while (!createLock(path, `${process.pid} ${token}\n`)) {
    const seen = inspectLock(path, Date.now());
    const removed = seen !== null && seen.stale && takeOverLock(path, seen);
    if (Date.now() >= deadline) throw new LeaseError("lease-locked");
    if (seen !== null && !removed) pauseMs(LEASE_LOCK_POLL_MS);
  }
  try {
    return fn();
  } finally {
    if (parseLockBody(readLockBody(path)).token === token) {
      try {
        unlinkSync(path);
      } catch {
        // already gone
      }
    }
  }
}

/** Open the heartbeat without following a link (`create`: make it when missing, 0600); null when missing and not `create`. */
function openHeartbeat(path: string, create: boolean): number | null {
  try {
    return openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | (create ? constants.O_CREAT : 0), 0o600);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" && !create) return null;
    // O_NOFOLLOW on a link: ELOOP (Linux, macOS), EMLINK (FreeBSD); O_CREAT on a folder: EISDIR.
    if (code === "ELOOP" || code === "EMLINK" || code === "EISDIR") throw new LeaseError("lease-not-file");
    throw err;
  }
}

/**
 * The heartbeat's time becomes the later of its current time and `untilMs`. Answers the time it had before (epoch ms),
 * or null when there was no heartbeat (made now). Run only under withLeaseLock.
 */
function setLater(home: string, untilMs: number): number | null {
  const path = heartbeatPath(home);
  const existing = openHeartbeat(path, false);
  const fd = existing ?? openHeartbeat(path, true)!;
  try {
    const meta = fstatSync(fd);
    if (!meta.isFile()) throw new LeaseError("lease-not-file");
    const prior = existing === null ? null : meta.mtimeMs;
    futimesSync(fd, new Date(), new Date(Math.max(meta.mtimeMs, untilMs)));
    return prior;
  } finally {
    closeSync(fd);
  }
}

/**
 * Hold the box awake until `untilMs` (epoch ms) plus Hermes's idle timeout: the heartbeat's modified time becomes the
 * later of its current time and `untilMs`, never earlier. The read of the current time and the set are one step under
 * the lease's lock (withLeaseLock), so two holders racing (a `fire` renewing and a `hold`) cannot leave the earlier of
 * their times. `state/` and the file are made when missing; `state/` must be a real folder (not followed when a link)
 * and the file is opened without following a link. Run as the agent: as root (effective uid 0) it throws
 * `lease-as-root` before it makes or opens anything, since any path under the agent's home can be swapped under a root
 * call; the files are then the agent's by construction, and ownership is never changed. Throws LeaseError for a link or
 * a non-regular file at the path (the link's target is not touched), `lease-locked` when the lock stayed held for
 * LEASE_LOCK_WAIT_MS (nothing set), or the filesystem's error. Answers the heartbeat's time before this touch, read in
 * the same locked step (epoch ms; null when there was no heartbeat), for the `draining` rule (heartbeatLive).
 */
export function touchLease(home: string, untilMs: number): number | null {
  if (effectiveUid() === 0) throw new LeaseError("lease-as-root");
  stateFolder(home);
  return withLeaseLock(home, () => setLater(home, untilMs));
}

/**
 * Whether a heartbeat's prior time (touchLease's answer) is live at `now`: at or after `now - LEASE_LIVE_MS`, a time
 * ahead of now included; none is not live. Rounded to the millisecond, as the times are set.
 */
export function heartbeatLive(prior: number | null, now: number): boolean {
  return prior !== null && Math.round(prior) >= now - LEASE_LIVE_MS;
}

/** What the gateway's state file says: `draining` (going down), `not-draining`, or `state-unreadable` (callers treat it as busy). */
export type GatewayDrain = "draining" | "not-draining" | "state-unreadable";

function readGatewayStateOnce(home: string): "draining" | "not-draining" | "unreadable" {
  let fd: number;
  try {
    fd = openSync(join(home, GATEWAY_STATE_FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    // No file: no gateway has run on this home, so nothing can suspend itself.
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? "not-draining" : "unreadable";
  }
  try {
    const meta = fstatSync(fd);
    if (!meta.isFile() || meta.size > GATEWAY_STATE_MAX_BYTES) return "unreadable";
    const bytes = Buffer.alloc(GATEWAY_STATE_MAX_BYTES + 1);
    let count = 0;
    for (;;) {
      const n = readSync(fd, bytes, count, bytes.length - count, count);
      if (n === 0) break;
      count += n;
      if (count > GATEWAY_STATE_MAX_BYTES) return "unreadable";
    }
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, count)));
    if (!value || typeof value !== "object" || Array.isArray(value)) return "unreadable";
    return (value as Record<string, unknown>).gateway_state === "draining" ? "draining" : "not-draining";
  } catch {
    return "unreadable";
  } finally {
    closeSync(fd);
  }
}

/** Block this thread for `ms` (the retry's wait; the lease's callers are synchronous). */
export function pauseMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Whether the gateway is going down, read from `$HERMES_HOME/gateway_state.json` (at most 64 KB, not through a link):
 * a missing file is `not-draining`; an object whose `gateway_state` is `draining` is `draining`; a file that cannot be
 * read or is not a JSON object is read once more after GATEWAY_STATE_RETRY_MS, and still so is `state-unreadable`.
 */
export function readDraining(home: string, pause: (ms: number) => void = pauseMs): GatewayDrain {
  const first = readGatewayStateOnce(home);
  if (first !== "unreadable") return first;
  pause(GATEWAY_STATE_RETRY_MS);
  const second = readGatewayStateOnce(home);
  return second === "unreadable" ? "state-unreadable" : second;
}

/** The renewals while a command holds the lease. `stop` ends them (once; a second call does nothing); it moves nothing back. */
export interface LeaseKeeper {
  stop(): void;
}

/**
 * `stop` waits at most this long for a renewal under way: a touch's whole lock wait (LEASE_LOCK_WAIT_MS) and a second
 * for its few system calls on a slow machine.
 */
export const KEEPER_STOP_WAIT_MS = LEASE_LOCK_WAIT_MS + 1_000;
/** The word a keeper and its thread share, two bits: a renewal is under way; stop was called. A renewal begins only from 0. */
const KEEPER_RENEWING = 1, KEEPER_STOPPED = 2;

type KeeperData = { avSleepLeaseKeeper: true; home: string; everyMs: number; aheadMs: number; stop: Int32Array };

/**
 * Renew the lease every `everyMs` until `stop`: touchLease to now plus `aheadMs` (never back, so a longer hold set
 * earlier stays). From a worker thread of this process: the commands that hold the lease are synchronous (a `hermes
 * cron run` blocks this thread for minutes), so a timer on this thread would not fire while they wait. The thread dies
 * with the process, so a command killed outright stops renewing and its lease ends at most `aheadMs` later. A failed
 * renewal is said once on stderr and changes nothing else. A stopped keeper leaves no lock behind: `stop` begins no
 * further renewal and waits for one under way (KEEPER_STOP_WAIT_MS at most) before it ends the thread, since a thread
 * ended inside withLeaseLock would not remove the lock. So no renewal lands after `stop` returns.
 */
export function keepLease(home: string, everyMs: number = LEASE_TOUCH_MS, aheadMs: number = FIRE_LEASE_MS): LeaseKeeper {
  const stop = new Int32Array(new SharedArrayBuffer(4));
  const data: KeeperData = { avSleepLeaseKeeper: true, home, everyMs, aheadMs, stop };
  const worker = new Worker(new URL(import.meta.url), { workerData: data });
  let said = false;
  worker.on("error", () => {
    if (!said) process.stderr.write("sleep lease: the keep-awake renewals stopped (worker error)\n");
    said = true;
  });
  worker.unref();
  let stopped = false;
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      Atomics.or(stop, 0, KEEPER_STOPPED);
      const quit = Date.now() + KEEPER_STOP_WAIT_MS;
      while (Atomics.load(stop, 0) & KEEPER_RENEWING) {
        const left = quit - Date.now();
        if (left <= 0) break;
        Atomics.wait(stop, 0, KEEPER_RENEWING | KEEPER_STOPPED, left);
      }
      void worker.terminate();
    },
  };
}

// The keeper's thread (keepLease): this module, started as a worker with its data.
if (!isMainThread && (workerData as KeeperData | null)?.avSleepLeaseKeeper === true) {
  const { home, everyMs, aheadMs, stop } = workerData as KeeperData;
  let said = false;
  const timer = setInterval(() => {
    if (Atomics.compareExchange(stop, 0, 0, KEEPER_RENEWING) !== 0) {
      clearInterval(timer);
      return;
    }
    try {
      touchLease(home, Date.now() + aheadMs);
    } catch (err) {
      if (!said) process.stderr.write(`sleep lease: a keep-awake renewal failed (${leaseErrorCode(err)})\n`);
      said = true;
    } finally {
      Atomics.and(stop, 0, ~KEEPER_RENEWING);
      Atomics.notify(stop, 0);
    }
  }, everyMs);
}
