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
 *   written before it starts to go down, and its normal word written back if it abandons the sleep.
 *
 * The lease is: set the heartbeat's time to now plus the lease's length, never moving it back, then read the gateway's
 * state; `draining` means "going down", and nothing runs. A lease cannot be given back early: another holder (a
 * control-plane command that took its own, longer hold) may rely on the later time, so nothing here ever moves it back.
 * A touch that lands before Hermes's last idle check makes it abandon the sleep; one that lands after finds
 * `draining` already on disk. Whether the touch holds a real Hermes awake, and how soon `draining` reaches the disk,
 * only a run on a real box shows.
 */
import { closeSync, constants, fstatSync, futimesSync, lstatSync, mkdirSync, openSync, readSync, type Stats } from "node:fs";
import { join } from "node:path";
import { Worker, isMainThread, workerData } from "node:worker_threads";

/** The heartbeat, relative to HERMES_HOME (Hermes's DASHBOARD_CLIENT_HEARTBEAT_REL). The control plane's lease prefix pairs with it. */
export const HEARTBEAT_REL = "state/dashboard_clients.heartbeat";
export const heartbeatPath = (home: string): string => join(home, HEARTBEAT_REL);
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
 * A lease step that refused: `lease-as-root` (the process runs as root; nothing was made or opened), `lease-not-file`
 * (the heartbeat is a link or not a regular file) or `lease-not-dir` (`state` is not a real folder).
 */
export class LeaseError extends Error {
  constructor(readonly code: "lease-as-root" | "lease-not-file" | "lease-not-dir") {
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

/**
 * Hold the box awake until `untilMs` (epoch ms) plus Hermes's idle timeout: the heartbeat's modified time becomes the
 * later of its current time and `untilMs`, never earlier. `state/` and the file are made when missing; `state/` must
 * be a real folder (not followed when a link) and the file is opened without following a link. Run as the agent: as
 * root (effective uid 0) it throws `lease-as-root` before it makes or opens anything, since any path under the agent's
 * home can be swapped under a root call; the file is then the agent's by construction, and ownership is never changed.
 * Throws LeaseError for a link or a non-regular file at the path (the link's target is not touched), or the
 * filesystem's error.
 */
export function touchLease(home: string, untilMs: number): void {
  if (effectiveUid() === 0) throw new LeaseError("lease-as-root");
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
  let fd: number;
  try {
    fd = openSync(heartbeatPath(home), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_CREAT, 0o600);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // O_NOFOLLOW on a link: ELOOP (Linux, macOS), EMLINK (FreeBSD); O_CREAT on a folder: EISDIR.
    if (code === "ELOOP" || code === "EMLINK" || code === "EISDIR") throw new LeaseError("lease-not-file");
    throw err;
  }
  try {
    const meta = fstatSync(fd);
    if (!meta.isFile()) throw new LeaseError("lease-not-file");
    futimesSync(fd, new Date(), new Date(Math.max(meta.mtimeMs, untilMs)));
  } finally {
    closeSync(fd);
  }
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

type KeeperData = { avSleepLeaseKeeper: true; home: string; everyMs: number; aheadMs: number; stop: Int32Array };

/**
 * Renew the lease every `everyMs` until `stop`: touchLease to now plus `aheadMs` (never back, so a longer hold set
 * earlier stays). From a worker thread of this process: the commands that hold the lease are synchronous (a `hermes
 * cron run` blocks this thread for minutes), so a timer on this thread would not fire while they wait. The thread dies
 * with the process, so a command killed outright stops renewing and its lease ends at most `aheadMs` later. A failed
 * renewal is said once on stderr and changes nothing else. A renewal already under way when `stop` is called may
 * still land a moment after.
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
      Atomics.store(stop, 0, 1);
      void worker.terminate();
    },
  };
}

// The keeper's thread (keepLease): this module, started as a worker with its data.
if (!isMainThread && (workerData as KeeperData | null)?.avSleepLeaseKeeper === true) {
  const { home, everyMs, aheadMs, stop } = workerData as KeeperData;
  let said = false;
  const timer = setInterval(() => {
    if (Atomics.load(stop, 0) === 1) {
      clearInterval(timer);
      return;
    }
    try {
      touchLease(home, Date.now() + aheadMs);
    } catch (err) {
      if (!said) process.stderr.write(`sleep lease: a keep-awake renewal failed (${leaseErrorCode(err)})\n`);
      said = true;
    }
  }, everyMs);
}
