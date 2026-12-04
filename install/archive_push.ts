#!/usr/bin/env bun
/**
 * THE ARCHIVE PUSHER (Discord spec v2.2 D15, slice 7 items 7.5, 7.5b, 7.6, with the errata after v2.2 and the lead's
 * rulings L73090, L73100, L73119, L73293). A process on the box that sends the new part of Hermes's session store to
 * the connector's archive intake (cp `src/archive-intake.js`, the wire in its header comment). Run as the agent,
 * never as root, only with the switch on (archive_option.ts):
 *
 *   bun install/archive_push.ts start [--no-watch]   once after each start or resume (spawned by `sleep.ts wake`):
 *                                                    the empty offer, the delta, then the watcher (unless one runs)
 *   bun install/archive_push.ts push                 one push now (by hand), no watcher
 *   bun install/archive_push.ts status               the counters, one line
 *
 * THE ONE RULE (D15): the store on the volume is the source, and the mark moves only on the intake's answer: a
 * RECEIPT for rows it wrote, or a DISCARD the recorded answer authorises (rows it will not take). A `wait` moves it
 * only up to the first young row. Nothing here can hold a box awake beyond one lease or lose a row it was given.
 *
 * - The mark is `messages.id` (7.5b), in `$HERMES_HOME/state/archive.mark` (JSON, written temp, fsync, rename), with
 *   the consent intervals the pusher has seen. At a take naming an interval it has not seen, it rewinds the mark to
 *   the start of the store, ONCE for that interval (errata 21:22Z (1), RULED L73293), and records it in the same
 *   write. The paired cp replays a recorded take only while its interval is the one open now, and answers the same
 *   marks afresh under a newer one (its A2/A3 fold): so a quiet box's start offer at an unchanged mark learns a new
 *   grant, and a one-row batch after the rewind gets the new grant's take. A guard stays for an intake that does
 *   not (one built before that fold): an answer naming an older interval the pusher has seen is stale, no row is
 *   sent under it, and the batch is offered again one row shorter so its marks are new.
 * - One pusher under a lock file (`state/archive.lock`); the two triggers queue behind it.
 * - Offer, then rows. Each start sends the empty offer (`sessions: []`, from = to = the mark). A batch is at most 500
 *   rows of the store and 1 MiB of plain JSONL; the offer lists the sessions of the rows that could be sent, with no
 *   text. Rows sent are `user` and `assistant` only, of the sessions `take` lists, off `skip_platforms`, redacted
 *   (archive_redaction.ts: the data estate's module, fetched from the control plane at install and checked against
 *   the image's pin; with no matching copy nothing is sent), and gzip, base64, with `plain_sha`. Everything else in
 *   the batch is discarded when the answer arrives. `reach_from`: null means no bound, and the paired cp always
 *   answers null (A137, the spec's 4 Dec 02:47Z consolidation item 6: a new agreement reaches the resident's own
 *   still-held material past any withdrawal). A non-null one (an older intake's answer, errata 21:22Z (2), a
 *   brief whose text limits time, or, lead ANSWER L74148 S5, an executed withdrawal deletion: the cp answers that
 *   withdrawal's instant + 1 ms, so nothing at or before it returns) is honoured: rows before it are not sent. `withdrawn_gaps` (a brief whose text keeps
 *   withdrawn intervals out, Agent Village's av2 notice) are honoured too: rows inside one are not sent. That conditional filter is kept on purpose (Codex L73687): removing it
 *   would widen an answer given under the old wording.
 * - A11 (errata (5), RULED L73293, this lane's first test): a `user` row is sent only when the pusher can show it is
 *   the resident's own; what it cannot tell stays out, counted. See `residentOwn`. S4 (lead ANSWER L74148): an
 *   `assistant` row only from the resident's own conversation with the agent (a DM, or a mention exchange on Discord);
 *   group, channel, thread, cron and api sessions' rows stay out, counted. See `ownConversation`. And (lead ANSWER
 *   L74485) an agent row of a DM, or of any session off Discord, only on a platform the resident's brief names as a way
 *   the agent connects: the take's `dm_platforms` (the cp's AGENT_DM_PLATFORMS_BY_BRIEF; the Mox brief Discord and
 *   Telegram, India's av2 briefs Telegram). Others stay out, counted `platform_not_in_brief`; a take without the list
 *   (an older cp) names none, so none go: fail closed. The cp refuses them again (422 `row_platform_not_in_brief`).
 * - Triggers (D15 "When the pusher runs"): never on a timer that could wake anything, never in front of a sleep. Once
 *   after each start or resume (`start`), and about 20 s after a turn ends (the watcher: it looks at the store's
 *   files every 5 s and pushes once `messages` has stopped growing for 20 s with rows past the mark; a process inside
 *   the box, frozen with it, that calls nothing while the store is quiet). The 30-second keep-awake lease
 *   (`sleep.ts hold`) is taken on the FIRST attempt of a trigger only; `busy` from it: nothing this time. A failure
 *   (no network, 5xx, 408, 409, 429) is retried at 30 s, then 2 minutes, then left for the next trigger; any other
 *   refusal is left for the next trigger. The mark never moves on a failure.
 * - THE DM PROOF (lead RULED L74580; cp archive-intake.js proveDm): the control plane admits a row of a session typed
 *   `dm`, and any row off Discord, only when its own relay recorded that conversation (Discord only; Telegram DM rows
 *   are refused, `dm_platform_unprovable`). Each rows request carries `dm_chats`, every DM session's chat id once (Hermes
 *   `sessions.chat_id`, archive_store.ts), beside the plain rows and never in a line: lines are stored as sent. The
 *   refusal is per row: the receipt names the unproven sessions (`unproven_sessions`) and counts by code (`left_out`),
 *   tallied into the status; the mark moves past the whole batch, so no later row waits on an unrecorded conversation.
 *   Each unproven session with a chat id is HELD in the mark file (`held`: first and last refused ids), written before
 *   the mark moves, and each later run's CATCH-UP offers its rows again (alone, at marks of their own, catchUpMarks)
 *   until a receipt admits them, i.e. once the relay has recorded the conversation: that is how a conversation's
 *   earlier rows come back. A stored receipt (an answer replayed for marks already written) names no session: if its
 *   `kept` is short of the rows sent, every DM session sent with a chat id is held (over-send, never lose; repeats are
 *   the estate's to drop). A new interval's rewind re-sends from the store's start and empties the list.
 * - Each line carries `lineage_root`, the root of its session's parent_session_id chain (archive_store.ts lineageRoot,
 *   lead ANSWER L74302 (3)), and `lineage_cut: true` when that walk broke (counted in the status). Each rows request
 *   carries `redaction_sha`, the module sha of the redaction module that made it (archive_redaction.ts); the paired cp
 *   refuses any other (422 `redaction_pin_mismatch`), and the mark does not move.
 * - What the operator sees (D15): `$HERMES_HOME/av-events/archive-status.json`: batches, messages and bytes today,
 *   the oldest take still without a receipt, the last answer and error codes, the rows left out by reason, the rows
 *   sent with a broken lineage walk. Codes and
 *   counts only: no text, no session or interval id. stderr lines are codes and counts too; never the key or text.
 */
import { createHash, createHmac, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { archivePushOn, archiveSwitchWordOn, relayOffReason } from "./archive_option";
import { loadRedaction, redactionDir, type Redaction } from "./archive_redaction";
import { readStore, StoreReadError, type StoreRow, storePath } from "./archive_store";
import { hermesHome } from "./paths";
import { dotenvFileValue, sleepModeOn } from "./sleep_switch";

export const MARK_REL = "state/archive.mark";
export const LOCK_REL = "state/archive.lock";
export const WATCH_REL = "state/archive.watch";
export const STATUS_REL = "av-events/archive-status.json";
export const OFFER_PATH = "/relay/archive/offer";
export const ROWS_PATH = "/relay/archive/rows";
/** The wire's limits (archive-intake.js MAX_MESSAGES, MAX_PLAIN, MAX_SESSIONS). */
export const MAX_ROWS = 500;
export const MAX_PLAIN = 1024 * 1024;
/** The first attempt's keep-awake lease (D15), seconds. */
export const LEASE_S = 30;
/** The retries after a failure (D15): 30 s, then 2 minutes, then the next trigger. */
export const RETRY_MS: readonly number[] = [30_000, 120_000];
/** A turn has ended when `messages` has not grown for this long. */
export const TURN_QUIET_MS = 20_000;
/** How often the watcher looks at the store's files (a stat each; the store is opened only when they change). */
export const WATCH_POLL_MS = 5_000;
export const REQUEST_TIMEOUT_MS = 30_000;
export const MAX_ANSWER_BYTES = 64 * 1024;
/** A run gives the lock back after this many batches; the watcher goes on at once. */
export const MAX_BATCHES_PER_RUN = 40;
/** How long `start` waits for the lock. */
export const START_LOCK_WAIT_MS = 300_000;
/** Seen intervals kept in the mark file. */
export const MAX_INTERVALS = 50;
/** DM sessions whose rows the control plane could not prove yet, kept in the mark file for the catch-up (the oldest dropped past it). */
export const MAX_HELD_DM = 100;
/** Catch-up batches a run sends at most (held sessions still unproven go to the back of the list). */
export const CATCHUP_PER_RUN = 4;
/** Marks a catch-up tries when the first are a written batch's (catchUpMarks). */
export const CATCHUP_MARK_TRIES = 4;

/**
 * A11: the platforms whose `user` rows the box can show are its resident's own. Discord: the connector routes by
 * author, so a box receives only its own resident's messages (spec D5; errata 21:22Z (5)). Every other platform in
 * Hermes's own session fields can put other people's words, or an author the box cannot check, in a `user` row:
 * group, channel and thread sessions (`sessions.chat_type`; a shared session prefixes each row `[sender]`,
 * gateway/session.py `is_shared_multi_user_session`), channel history folded into the row (`channel_context`,
 * gateway/run_inbound.py), and a DM whose counterpart is whoever that platform's allow-list admits (config the agent
 * can write); a cron, cli or api session's `user` row is a prompt built by a script, which can quote other residents'
 * data. Those rows stay out.
 */
export const AUTHOR_ROUTED_PLATFORMS: ReadonlySet<string> = new Set(["discord"]);

/**
 * S4 (review-b; lead ANSWER L74148): the agent's own rows go only from the resident's own conversations with their
 * agent: direct messages, and a mention exchange as spec 4.6b says. On an author-routed platform (Discord through the
 * connector) every session is one of those: the box receives only its resident's DMs and mentions. Elsewhere, only a
 * session Hermes typed `dm` (`sessions.chat_type`) on one of these person-to-agent chat platforms (Hermes v2026.9.24
 * gateway/config.py `Platform`). Out, on every platform: group, channel and thread sessions (the agent's reply restates
 * other people's words), and cron, api, cli, webhook and local sessions (`cron`, `api_server`, `cli`, `webhook`,
 * `local`, ...: a script-built prompt that can quote other residents' data). Email is left out too (a thread can carry
 * other people's mail), and so is a platform or chat type the box does not know.
 */
export const DM_PLATFORMS: ReadonlySet<string> = new Set([
  "telegram", "whatsapp", "whatsapp_cloud", "slack", "signal", "mattermost", "matrix", "sms", "dingtalk", "feishu", "wecom",
  "weixin", "bluebubbles", "qqbot", "yuanbao",
]);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SESSION_RE = /^[A-Za-z0-9_.:@-]{1,128}$/;
const PLATFORM_RE = /^[a-z][a-z0-9_]{0,31}$/;
const CHAT_TYPE_RE = /^[a-z_]{1,32}$/;
const INTERVAL_RE = /^[0-9]{1,19}$/;
/** A session's chat id as the rows body's dm_chats carries it (the cp's CHAT_ID). */
const CHAT_ID_RE = /^-?[A-Za-z0-9_.:@]{1,64}$/;
const sha256hex = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");
/** Store errors a later attempt may not meet (a busy store, one no gateway has open yet, a read past its time). */
const STORE_RETRYABLE: ReadonlySet<string> = new Set(["store_busy", "store_unopenable", "store_timeout"]);

// ── the box's relay key ─────────────────────────────────────────────────────────────────────────────────────────────

export interface Relay {
  /** The connector's http(s) base, from GATEWAY_RELAY_URL the way Hermes derives it (gateway/relay/media.py). */
  base: string;
  id: string;
  secret: string;
}

/** Hermes's dial URL normalisation (`_ws_dial_url`) then its connector base (`media_base_url`). */
export function connectorBase(url: string): string {
  let raw = url.trim();
  if (raw.startsWith("https://")) raw = `wss://${raw.slice(8)}`;
  else if (raw.startsWith("http://")) raw = `ws://${raw.slice(7)}`;
  raw = raw.replace(/\/+$/, "");
  if (!raw.endsWith("/relay")) raw = `${raw}/relay`;
  if (raw.startsWith("ws://")) raw = `http://${raw.slice(5)}`;
  else if (raw.startsWith("wss://")) raw = `https://${raw.slice(6)}`;
  return raw.slice(0, -"/relay".length);
}

/** The relay key from one environment, or null. Plain http only to this host (text goes over it). */
export function relayFromEnv(env: NodeJS.ProcessEnv = process.env): Relay | null {
  const url = env.GATEWAY_RELAY_URL?.trim();
  const id = env.GATEWAY_RELAY_ID?.trim();
  const secret = env.GATEWAY_RELAY_SECRET?.trim();
  if (!url || !id || !secret || !UUID.test(id)) return null;
  const base = connectorBase(url);
  let parsed: URL;
  try {
    parsed = new URL(base);
  } catch {
    return null;
  }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) return null;
  return { base, id, secret };
}

/** The two relay names read from `$HERMES_HOME/.env` first (review-b S1). */
export const RELAY_DOTENV_NAMES = ["GATEWAY_RELAY_ID", "GATEWAY_RELAY_SECRET"] as const;

/**
 * The relay key as the box really has it (review-b S1). The control plane writes GATEWAY_RELAY_ID and
 * GATEWAY_RELAY_SECRET into `$HERMES_HOME/.env` only (cp fly-provision.js envStep, `driver.setEnv`; its create allow
 * list refuses both), and Hermes's relay adapter reads them after loading that file over its environment
 * (`load_hermes_dotenv`, override). So each of the two is that file's value when the file assigns it (even blank,
 * which is unset, as Hermes then sees it), else the process environment's: the same source and order as the gateway,
 * and the custody decision `hermes` in plugins/av-approval/custody_keys.json. GATEWAY_RELAY_URL stays the process
 * environment's only (the machine's create env): `.env` is the agent's to write, and the URL decides where the text
 * goes. A `.env` that cannot be read is as if it assigned nothing.
 */
export function relayFor(home: string, env: NodeJS.ProcessEnv = process.env): Relay | null {
  const pick = (name: (typeof RELAY_DOTENV_NAMES)[number]): string | undefined => {
    let fromFile: string | undefined;
    try {
      fromFile = dotenvFileValue(name, home);
    } catch {
      fromFile = undefined;
    }
    return fromFile !== undefined ? fromFile : env[name];
  };
  return relayFromEnv({ GATEWAY_RELAY_URL: env.GATEWAY_RELAY_URL, GATEWAY_RELAY_ID: pick("GATEWAY_RELAY_ID"), GATEWAY_RELAY_SECRET: pick("GATEWAY_RELAY_SECRET") });
}

/** The string a request's signature covers (archive-intake.js `signedString`). */
export const signedString = (method: string, path: string, ts: string, bodySha: string): string => `${method}\n${path}\n${ts}\n${bodySha}`;

/** Hex HMAC-SHA256 under the relay secret as UTF-8 bytes (relay-boxes.js `hmacHex`). */
export function sign(secret: string, method: string, path: string, ts: string, body: Buffer): string {
  return createHmac("sha256", Buffer.from(secret, "utf8")).update(signedString(method, path, ts, sha256hex(body)), "utf8").digest("hex");
}

// ── files: the mark, the lock, the status ───────────────────────────────────────────────────────────────────────────

/** A directory under the home, made 0700 if missing; a link or a non-directory is refused. */
function ownDir(home: string, rel: string): string {
  const dir = join(home, rel);
  try {
    const meta = lstatSync(dir);
    if (!meta.isDirectory()) throw new Error("dir_invalid");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("dir_invalid");
    mkdirSync(dir, { mode: 0o700, recursive: false });
  }
  return dir;
}

/** Write a file whole: a new temp file beside it (O_EXCL, no link followed), fsync, rename, fsync the folder. */
export function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = openSync(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, path);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* gone */ }
    throw err;
  }
  const dfd = openSync(dirname(path), constants.O_RDONLY);
  try { fsyncSync(dfd); } finally { closeSync(dfd); }
}

function readSmall(path: string, max = 64 * 1024): string | null {
  try {
    const meta = lstatSync(path);
    if (!meta.isFile() || meta.size > max) return null;
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/**
 * A DM session the control plane did not prove yet (the DM proof, lead RULED L74580): its rows in [f, t] at or below
 * the mark were refused `dm_unproven` and are offered again by the catch-up until a receipt admits them.
 */
export interface HeldDm { s: string; f: number; t: number }

export interface MarkState {
  mark: number;
  /** Consent intervals seen in a take, oldest first; the last is the current one. */
  intervals: string[];
  /** DM sessions held for the catch-up, oldest first (absent in the file when none). */
  held?: HeldDm[];
}

const heldValid = (h: unknown): h is HeldDm => {
  const x = h as HeldDm;
  return !!x && typeof x === "object" && typeof x.s === "string" && SESSION_RE.test(x.s) && Number.isSafeInteger(x.f) && Number.isSafeInteger(x.t) && x.f >= 1 && x.f <= x.t;
};

export function readMark(home: string): MarkState {
  const raw = readSmall(join(home, MARK_REL));
  if (raw === null) return { mark: 0, intervals: [] };
  try {
    const v = JSON.parse(raw) as { v?: unknown; mark?: unknown; intervals?: unknown; held?: unknown };
    if (v.v === 1 && Number.isSafeInteger(v.mark) && (v.mark as number) >= 0 && Array.isArray(v.intervals)
      && v.intervals.every((i) => typeof i === "string" && INTERVAL_RE.test(i))
      && (v.held === undefined || (Array.isArray(v.held) && v.held.every(heldValid)))) {
      return { mark: v.mark as number, intervals: v.intervals as string[], ...(Array.isArray(v.held) && v.held.length ? { held: v.held as HeldDm[] } : {}) };
    }
  } catch {
    // a mark that does not read starts again from the store's start: the estate drops repeats (held rows are re-sent too)
  }
  return { mark: 0, intervals: [] };
}

export function writeMark(home: string, state: MarkState): void {
  ownDir(home, "state");
  const held = state.held ?? [];
  writeAtomic(join(home, MARK_REL), `${JSON.stringify({ v: 1, mark: state.mark, intervals: state.intervals.slice(-MAX_INTERVALS), ...(held.length ? { held } : {}) })}\n`);
}

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
};

export interface Held { release(): void }

/**
 * Which process a pid names, beyond the number (review-b VERDICT L74480 S4): on Linux the boot's id
 * (`/proc/sys/kernel/random/boot_id`) and the process's start time in clock ticks since boot (`/proc/<pid>/stat`,
 * field 22), so a pid reused after a restart, or by another process, is not the holder. null where /proc does not
 * say (not Linux, or no such process).
 */
export function processIdentity(pid: number): string | null {
  try {
    const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    return boot && start && /^[0-9]+$/.test(start) ? `${boot}:${start}` : null;
  } catch {
    return null;
  }
}

/** The locks this process holds, by path (its own pid in a lock file it does not hold is stale). */
const heldHere = new Set<string>();

/**
 * An exclusive file lock: `<pid> <token> <identity>` in a file made O_EXCL (no link followed). Released only by the
 * holder whose token is in the file. Taken over when the holder is gone (review-b VERDICT L74480 S4: a lock left by a
 * stop or restart, where no `finally` ran, must not stop the pusher for good):
 *   - its pid is not alive;
 *   - its pid is alive but is not the same process: the identity recorded in the file (boot id and start time) is not
 *     that pid's now (a pid reused after a restart, the new pusher's own or root's pid 1 included);
 *   - its pid is this process's own and this process does not hold that lock (a pusher restarted under the same pid);
 *   - the file names no pid it can read and is over 10 minutes old.
 * A lock file without an identity (an older pusher's) is judged by its pid alone, as before.
 */
export function tryFileLock(path: string, identityOf: (pid: number) => string | null = processIdentity): Held | null {
  const token = randomBytes(8).toString("hex");
  const mine = `${process.pid} ${token} ${identityOf(process.pid) ?? "-"}\n`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      try { writeSync(fd, mine); } finally { closeSync(fd); }
      heldHere.add(path);
      return {
        release: () => {
          if (readSmall(path) === mine) {
            heldHere.delete(path);
            try { unlinkSync(path); } catch { /* gone */ }
          }
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") return null;
      const held = readSmall(path, 256);
      const parts = (held ?? "").trim().split(" ");
      const pid = Number(parts[0]);
      const recorded = parts[2] && parts[2] !== "-" ? parts[2] : null;
      let old = false;
      try { old = Date.now() - lstatSync(path).mtimeMs > 600_000; } catch { /* gone */ }
      const stale = (): boolean => {
        if (!Number.isSafeInteger(pid) || pid <= 0 || !pidAlive(pid)) return true;
        if (pid === process.pid && !heldHere.has(path)) return true;
        if (recorded === null) return false;
        const now = identityOf(pid);
        return now !== null && now !== recorded;
      };
      const dead = held === null ? old : stale();
      if (!dead) return null;
      if (readSmall(path, 256) === held) {
        try { unlinkSync(path); } catch { /* raced */ }
      }
    }
  }
  return null;
}

export interface Status {
  v: 1;
  day: string;
  batches_today: number;
  messages_today: number;
  bytes_today: number;
  /** When a take with rows to send was first answered and has had no receipt or discard since; null when none. */
  oldest_take_unreceipted_at: string | null;
  last_offer_at: string | null;
  last_answer: "take" | "wait" | null;
  last_receipt_at: string | null;
  last_error: string | null;
  start_offers: number;
  rewinds: number;
  mark: number;
  /** Rows the pusher did not send, by reason, since the status file began. */
  left_out: Record<string, number>;
  /** Rows sent whose lineage walk broke (lineage_cut), since the status file began. */
  lineage_cut: number;
  /**
   * Runs ended because the store was refused (review-b VERDICT L74480 S3), by code (`store_not_wal`, `store_schema`,
   * ...), since the status file began. Such a run sends nothing, not even the start's empty offer, so the control
   * plane sees the box silent (archive_silent, 48 hours).
   */
  store_refused: Record<string, number>;
  /**
   * Runs refused because the box did not read as relay-only while the switch word was on (review-b VERDICT L74573 N1,
   * lead ANSWER L74575), by reason (archive_option.ts relayOffReason), since the status file began; and the last one.
   * A guard against an accident, from text the agent's own user can change: not proof of relay routing.
   */
  relay_refused: Record<string, number>;
  last_relay_refusal: { code: string; at: string } | null;
  /**
   * The DM proof (lead RULED L74580): DM sessions held for the catch-up now (rows the control plane refused
   * `dm_unproven`, offered again each run until admitted), and rows the catch-up got admitted, since the status began.
   * The refusals themselves are counted in left_out (dm_unproven, dm_platform_unprovable; dm_refused_unknown when a
   * stored receipt was short and named none).
   */
  dm_held: number;
  dm_admitted_late: number;
}

function readStatus(home: string, now: Date): Status {
  const day = now.toISOString().slice(0, 10);
  const blank: Status = { v: 1, day, batches_today: 0, messages_today: 0, bytes_today: 0, oldest_take_unreceipted_at: null, last_offer_at: null,
    last_answer: null, last_receipt_at: null, last_error: null, start_offers: 0, rewinds: 0, mark: 0, left_out: {}, lineage_cut: 0, store_refused: {}, relay_refused: {}, last_relay_refusal: null,
    dm_held: 0, dm_admitted_late: 0 };
  const raw = readSmall(join(home, STATUS_REL));
  let s: Status = blank;
  try {
    const v = raw ? (JSON.parse(raw) as Status) : null;
    if (v && v.v === 1 && typeof v.left_out === "object") s = { ...blank, ...v };
  } catch { /* a status that does not read starts again */ }
  if (s.day !== day) s = { ...s, day, batches_today: 0, messages_today: 0, bytes_today: 0 };
  return s;
}

/** The reason a switch-on box is refused for relay-only, or null (the switch word off, or the box relay-only). */
export const relayRefusalReason = (env: NodeJS.ProcessEnv, home: string): string | null => (archiveSwitchWordOn(env) ? relayOffReason(env, home) : null);

/** A refusal counted into the status file on its own (callers that hold no run's status snapshot). */
export function noteRelayRefusalCode(home: string, code: string, now: Date = new Date()): void {
  const s = readStatus(home, now);
  writeStatus(home, { ...s, relay_refused: { ...s.relay_refused, [code]: (s.relay_refused?.[code] ?? 0) + 1 }, last_relay_refusal: { code, at: now.toISOString() } });
}

/** A switch-on box refused for relay-only: its reason counted and kept as the last (never a value, only a code). */
export function noteRelayRefusal(home: string, env: NodeJS.ProcessEnv, now: Date = new Date()): string | null {
  const code = relayRefusalReason(env, home);
  if (code) noteRelayRefusalCode(home, code, now);
  return code;
}

function writeStatus(home: string, s: Status): void {
  try {
    ownDir(home, "av-events");
    writeAtomic(join(home, STATUS_REL), `${JSON.stringify(s)}\n`);
  } catch {
    // the status is the operator's view; a failure to write it never stops a push
  }
}

// ── a batch ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/** One JSONL line, with only the keys the intake takes (archive-intake.js LINE_KEYS). */
export interface Line {
  id: number;
  session_id: string;
  role: "user" | "assistant";
  content: string;
  timestamp: number;
  platform: string;
  chat_type?: string;
  session_started_at: number;
  /** The root of the session's parent chain on the box (archive_store.ts lineageRoot; lead ANSWER L74302 (3)). */
  lineage_root?: string;
  /** Present, true, only when the walk broke: lineage_root is then the last id it reached. */
  lineage_cut?: true;
}

export interface OfferSession {
  session_id: string;
  platform: string;
  started_at: number;
  first_id: number;
  last_id: number;
  count: number;
  oldest_at: number;
  newest_at: number;
  chat_type?: string;
}

export interface Batch {
  from: number;
  to: number;
  /** Every store row in (from, to], any role. */
  rows: StoreRow[];
  /** The rows that could be sent, redacted, in id order. */
  lines: Line[];
  sessions: OfferSession[];
  /** Rows of this batch that will never be sent, by reason. */
  leftOut: Record<string, number>;
  /** False when there is no pinned redaction: then nothing is sent. */
  redacted: boolean;
  /**
   * The DM proof (lead RULED L74580): each DM session's chat id (Hermes `sessions.chat_id`), once per session, for the
   * rows request's `dm_chats`, beside the plain rows and never in a line. A DM session with no chat id has none here
   * and the control plane refuses its rows.
   */
  dmChats: Record<string, string>;
}

/**
 * Whether the control plane proves a line against its relay's record (archive-intake.js needsDmProof): a row of a session
 * typed `dm`, and any row off Discord (the box sends no other there).
 */
export const needsDmProof = (l: { platform: string; chat_type?: string }): boolean => l.chat_type === "dm" || l.platform !== "discord";

/**
 * A11 (errata 21:22Z (5), RULED L73293): whether a `user` row is shown to be the resident's own. Not when Hermes
 * marks it observed (a group member's message it saw), not when Hermes injected it (`display_kind` other than
 * `steer`, which is the resident's own message sent mid-run), and only on a platform whose connector routes by author.
 */
export function residentOwn(row: StoreRow): boolean {
  if (row.observed) return false;
  if (row.display_kind !== null && row.display_kind !== "steer") return false;
  return row.platform !== null && AUTHOR_ROUTED_PLATFORMS.has(row.platform);
}

/** S4: whether an `assistant` row is of the resident's own conversation with their agent (see DM_PLATFORMS). */
export function ownConversation(row: StoreRow): boolean {
  if (row.platform === null) return false;
  if (AUTHOR_ROUTED_PLATFORMS.has(row.platform)) return true;
  return row.chat_type === "dm" && DM_PLATFORMS.has(row.platform);
}

/** A message's text, as the India archive reads it (data `src/jobs/archive.ts` messageText): a string, or its text parts joined. */
export function messageText(content: unknown): string | null {
  if (content === null || content === undefined) return null;
  if (typeof content === "string") return content;
  const parts = Array.isArray(content) ? content : [content];
  const texts: string[] = [];
  for (const part of parts) {
    if (typeof part === "string") texts.push(part);
    else if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") texts.push((part as { text: string }).text);
  }
  return texts.length ? texts.join("\n") : null;
}

const lineBytes = (line: Line): number => Buffer.byteLength(`${JSON.stringify(line)}\n`, "utf8");

/** The batch from the rows after `from` (id order, at most MAX_ROWS), cut so its lines fit MAX_PLAIN. */
export function formBatch(rows: StoreRow[], from: number, redaction: Redaction | null): Batch {
  const leftOut: Record<string, number> = {};
  const out = (why: string) => { leftOut[why] = (leftOut[why] ?? 0) + 1; };
  const candidates: StoreRow[] = [];
  const reason = new Map<number, string>();
  for (const row of rows) {
    let why: string | null = null;
    if (row.role !== "user" && row.role !== "assistant") why = row.role === "tool" ? "tool" : "other_role";
    else if (!row.shown) why = "not_shown";
    else if (row.platform === null || !PLATFORM_RE.test(row.platform) || !SESSION_RE.test(row.session_id)
      || typeof row.started_at !== "number" || !Number.isFinite(row.started_at) || !Number.isFinite(row.timestamp)) why = "session_unreadable";
    else if (row.role === "user" && !residentOwn(row)) why = "user_unknown_author";
    else if (row.role === "assistant" && !ownConversation(row)) why = "assistant_not_own_conversation";
    else if (row.too_large) why = "too_large";
    if (why) reason.set(row.id, why);
    else candidates.push(row);
  }
  // Redaction before the offer (D15): the data repo's rules on the candidate rows, in order.
  const kept = new Map<number, unknown>();
  if (redaction) {
    const decisions = redaction.transcript(candidates.map((r) => ({ role: r.role, content: r.content, _compressed_summary: r.compressed_summary, display_kind: r.display_kind })));
    candidates.forEach((r, i) => {
      const d = decisions[i]!;
      if (d.kept === null) reason.set(r.id, `redacted_${d.rule ?? "drop"}`);
      else kept.set(r.id, d.kept.content);
    });
  } else {
    for (const r of candidates) kept.set(r.id, r.content);
  }
  const lines: Line[] = [];
  let to = from;
  let plain = 0;
  for (const row of rows) {
    let line: Line | null = null;
    if (!reason.has(row.id)) {
      const text = messageText(kept.get(row.id));
      if (text === null || text === "") reason.set(row.id, "no_text");
      else {
        line = { id: row.id, session_id: row.session_id, role: row.role as "user" | "assistant", content: text, timestamp: row.timestamp,
          platform: row.platform!, ...(row.chat_type && CHAT_TYPE_RE.test(row.chat_type) ? { chat_type: row.chat_type } : {}),
          session_started_at: row.started_at!,
          ...(typeof row.lineage_root === "string" && SESSION_RE.test(row.lineage_root) ? { lineage_root: row.lineage_root, ...(row.lineage_cut ? { lineage_cut: true as const } : {}) } : {}) };
        if (lineBytes(line) > MAX_PLAIN) {
          reason.set(row.id, "too_large");
          line = null;
        }
      }
    }
    if (line) {
      const size = lineBytes(line);
      if (plain + size > MAX_PLAIN) break; // this row and the rest are the next batch's
      plain += size;
      lines.push(line);
    }
    to = row.id;
    const why = reason.get(row.id);
    if (why) out(why);
  }
  const dmChats: Record<string, string> = {};
  const chatOf = new Map(rows.map((r) => [r.session_id, r.chat_id ?? null]));
  for (const l of lines) {
    const chat = chatOf.get(l.session_id);
    if (needsDmProof(l) && typeof chat === "string" && CHAT_ID_RE.test(chat)) dmChats[l.session_id] = chat;
  }
  const bySession = new Map<string, OfferSession>();
  for (const l of lines) {
    const s = bySession.get(l.session_id);
    if (!s) bySession.set(l.session_id, { session_id: l.session_id, platform: l.platform, started_at: l.session_started_at, first_id: l.id, last_id: l.id,
      count: 1, oldest_at: l.timestamp, newest_at: l.timestamp, ...(l.chat_type ? { chat_type: l.chat_type } : {}) });
    else {
      s.last_id = l.id;
      s.count += 1;
      s.oldest_at = Math.min(s.oldest_at, l.timestamp);
      s.newest_at = Math.max(s.newest_at, l.timestamp);
    }
  }
  return { from, to, rows: rows.filter((r) => r.id <= to), lines, sessions: [...bySession.values()], leftOut, redacted: redaction !== null, dmChats };
}

// ── the wire ────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface Gap { from: string; to: string }
export interface Take { interval_id: string; brief_version?: string; from_at?: string; reach_from: string | null; withdrawn_gaps: Gap[]; sessions: string[]; dm_platforms: string[] }
export type Answer = { take: Take; skip_platforms: string[] } | { take: null; wait: { settle_s: number } };

/** The intake's answer to an offer, checked; null when it is not one. */
export function parseAnswer(body: unknown): Answer | null {
  if (!body || typeof body !== "object") return null;
  const b = body as { take?: unknown; wait?: unknown; skip_platforms?: unknown };
  if (b.take === null) {
    const settle = (b.wait as { settle_s?: unknown } | undefined)?.settle_s;
    return typeof settle === "number" && Number.isFinite(settle) && settle >= 0 ? { take: null, wait: { settle_s: settle } } : null;
  }
  const t = b.take as Record<string, unknown> | undefined;
  if (!t || typeof t !== "object" || typeof t.interval_id !== "string" || !INTERVAL_RE.test(t.interval_id)) return null;
  if (!Array.isArray(t.sessions) || !t.sessions.every((s) => typeof s === "string")) return null;
  const reach = t.reach_from ?? null;
  if (reach !== null && (typeof reach !== "string" || Number.isNaN(Date.parse(reach)))) return null;
  const skip = b.skip_platforms ?? [];
  if (!Array.isArray(skip) || !skip.every((p) => typeof p === "string")) return null;
  // withdrawn_gaps (cp: a brief whose text keeps withdrawn intervals out): absent means none; a malformed one is no answer
  const gaps = t.withdrawn_gaps ?? [];
  if (!Array.isArray(gaps) || !gaps.every((g) => g && typeof g === "object" && typeof (g as Gap).from === "string" && typeof (g as Gap).to === "string"
    && !Number.isNaN(Date.parse((g as Gap).from)) && !Number.isNaN(Date.parse((g as Gap).to)))) return null;
  // dm_platforms (lead ANSWER L74485): absent means none (fail closed); a malformed one is no answer
  const dm = t.dm_platforms ?? [];
  if (!Array.isArray(dm) || !dm.every((p) => typeof p === "string" && PLATFORM_RE.test(p))) return null;
  return { take: { ...(t as unknown as Take), reach_from: reach as string | null, withdrawn_gaps: gaps as Gap[], sessions: t.sessions as string[], dm_platforms: dm as string[] },
    skip_platforms: skip as string[] };
}

/**
 * Lead ANSWER L74485: an agent row of a DM, or of any session off Discord (the box sends no other agent row there),
 * goes only on a platform the brief names for the agent (`dm_platforms`). The cp checks the same.
 */
export const briefLeavesOut = (l: Line, dmPlatforms: readonly string[]): boolean =>
  l.role === "assistant" && (l.platform !== "discord" || l.chat_type === "dm") && !dmPlatforms.includes(l.platform);

/**
 * The lines a take answer takes: of the listed sessions, off the skipped platforms, at or after `reach_from` when it is
 * not null (null: no bound), and outside every `withdrawn_gaps` interval (a brief whose text keeps withdrawn time out).
 */
export function takenLines(batch: Batch, answer: { take: Take; skip_platforms: string[] }): Line[] {
  const listed = new Set(answer.take.sessions);
  const skip = new Set(answer.skip_platforms);
  const reach = answer.take.reach_from === null ? null : Date.parse(answer.take.reach_from);
  const gaps = (answer.take.withdrawn_gaps ?? []).map((g) => [Date.parse(g.from), Date.parse(g.to)] as const);
  const dm = answer.take.dm_platforms ?? [];
  return batch.lines.filter((l) => listed.has(l.session_id) && !skip.has(l.platform) && (reach === null || l.timestamp * 1000 >= reach)
    && !gaps.some(([f, t]) => l.timestamp * 1000 >= f && l.timestamp * 1000 < t) && !briefLeavesOut(l, dm));
}

/** The lines of a take's listed sessions left out only because the brief does not name their platform (counted). */
export const notInBrief = (batch: Batch, answer: { take: Take }): number =>
  batch.lines.filter((l) => answer.take.sessions.includes(l.session_id) && briefLeavesOut(l, answer.take.dm_platforms ?? [])).length;

export type Post = (path: string, body: unknown) => Promise<{ status: number; body: unknown } | { error: "network" }>;

/** A signed POST to the connector (archive-intake.js "Signature"). */
export function signedPost(relay: Relay, fetchFn: typeof fetch = fetch, clock: () => number = Date.now): Post {
  return async (path, body) => {
    const url = `${relay.base}${path}`;
    const bytes = Buffer.from(JSON.stringify(body), "utf8");
    const ts = String(Math.floor(clock() / 1000));
    try {
      const res = await fetchFn(url, {
        method: "POST", body: bytes, redirect: "error", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: { "content-type": "application/json", "x-relay-id": relay.id, "x-relay-ts": ts, "x-relay-sig": sign(relay.secret, "POST", new URL(url).pathname, ts, bytes) },
      });
      const text = (await res.text()).slice(0, MAX_ANSWER_BYTES);
      let parsed: unknown = null;
      try { parsed = JSON.parse(text); } catch { /* not JSON */ }
      return { status: res.status, body: parsed };
    } catch {
      return { error: "network" };
    }
  };
}

const RETRYABLE_STATUS = new Set([408, 409, 429]);

/**
 * The marks of a catch-up batch (the DM proof): (first row - 1, last row] of the held session's rows it carries, or, on
 * try `k` after the control plane answered a written batch's stored receipt for those marks (a batch of the forward pass
 * can have had exactly them), marks no earlier try used: the from mark lowered by k, and past 0 the to mark raised.
 * Neither ever cuts the rows sent: every line stays in (from, to].
 */
export function catchUpMarks(from: number, to: number, k: number): [number, number] {
  const back = Math.min(k, from);
  return [from - back, to + (k - back)];
}

/** A receipt as the pusher reads it. */
interface Receipt { acked_through?: unknown; kept?: unknown; plain_sha?: unknown; left_out?: unknown; unproven_sessions?: unknown }

export interface RunResult {
  /** done: nothing past the mark; more: the batch cap; held_*: rows kept for later; else an error code. */
  code: string;
  retryable: boolean;
  batches: number;
  /** held_young: when the held rows are old enough to be discarded by the next `wait`. */
  holdUntilMs?: number;
  /** archive_push_off because the box stopped reading as relay-only (archive_option.ts relayOffReason). */
  reason?: string;
}

export interface PushContext {
  home: string;
  post: Post;
  redaction: Redaction | null;
  clock?: () => number;
  /** The store read (default: archive_store.ts readStore, in a child process). */
  read?: (home: string, mark: number, limit: number) => StoreRow[];
  log?: (line: string) => void;
  /**
   * The switch and relay-only, read again before each batch, each trigger attempt and each watcher push (the running
   * command passes `archivePushOn(env, home)`; `.env` can change under a long-lived watcher). False: nothing more is
   * sent (`archive_push_off`), and the watcher ends. Absent (tests): always on.
   */
  stillOn?: () => boolean;
  /**
   * Why `stillOn` said no, when the switch word is on and the box no longer reads as relay-only (review-b L74573 N1,
   * L74581, Codex L74582): a code, counted into the run's own status (never a second writer of the status file).
   */
  offReason?: () => string | null;
}

const defaultRead = (home: string, mark: number, limit: number): StoreRow[] => {
  const r = readStore(home, { mark, limit });
  return "rows" in r ? r.rows : [];
};

function httpCode(res: { status: number; body: unknown }): string {
  const code = (res.body as { code?: unknown } | null)?.code;
  return `http_${res.status}${typeof code === "string" && /^[a-z_]{1,40}$/.test(code) ? `_${code}` : ""}`;
}

/**
 * One run: the empty offer when asked, then batches until nothing is past the mark, a batch is held, an error, or
 * MAX_BATCHES_PER_RUN. The caller holds the lock. The mark is written only on a receipt or a discard.
 */
export async function pushRun(ctx: PushContext, opts: { emptyOffer?: boolean } = {}): Promise<RunResult> {
  const clock = ctx.clock ?? Date.now;
  const read = ctx.read ?? defaultRead;
  const log = ctx.log ?? ((l: string) => console.error(l));
  const status = readStatus(ctx.home, new Date(clock()));
  let state = readMark(ctx.home);
  let batches = 0;
  const finish = (r: RunResult): RunResult => {
    status.mark = state.mark;
    status.dm_held = (state.held ?? []).length;
    status.last_error = r.retryable || !["done", "more", "held_young"].includes(r.code) ? r.code : null;
    writeStatus(ctx.home, status);
    log(`archive-push: run code=${r.code} batches=${r.batches}`);
    return r;
  };
  const move = (to: number, why: "receipt" | "discard") => {
    if (to <= state.mark) return;
    state = { ...state, mark: to };
    writeMark(ctx.home, state);
    status.oldest_take_unreceipted_at = null;
    if (why === "discard") log(`archive-push: discard to=${to}`);
  };
  /**
   * A take's interval against the ones seen: `new` (rewind once, recorded with the mark), `current`, or `stale` (a
   * recorded answer naming an older interval the pusher has already moved past).
   */
  const interval = (id: string): "new" | "current" | "stale" => {
    if (state.intervals[state.intervals.length - 1] === id) return "current";
    if (state.intervals.includes(id)) return "stale";
    const moved = state.mark > 0;
    // a rewind re-sends every row from the store's start under the new grant: no session is held any more
    state = { mark: 0, intervals: [...state.intervals, id].slice(-MAX_INTERVALS) };
    writeMark(ctx.home, state);
    if (!moved) return "current"; // already at the store's start: this answer is the new interval's
    status.rewinds += 1;
    log("archive-push: rewind to=0");
    return "new";
  };
  const offer = async (body: unknown): Promise<Answer | RunResult> => {
    const res = await ctx.post(OFFER_PATH, body);
    if ("error" in res) return { code: "network", retryable: true, batches };
    if (res.status !== 200) return { code: httpCode(res), retryable: res.status >= 500 || RETRYABLE_STATUS.has(res.status), batches };
    const answer = parseAnswer(res.body);
    if (!answer) return { code: "answer_invalid", retryable: false, batches };
    status.last_offer_at = new Date(clock()).toISOString();
    status.last_answer = answer.take ? "take" : "wait";
    return answer;
  };

  // ── the DM proof (lead RULED L74580): held sessions and the receipt's answer ──
  const heldOf = (): HeldDm[] => state.held ?? [];
  const setHeld = (held: HeldDm[]) => {
    let h = held;
    if (h.length > MAX_HELD_DM) {
      // past the cap the sessions held longest go (their rows stay out, counted)
      status.left_out.dm_held_dropped = (status.left_out.dm_held_dropped ?? 0) + (h.length - MAX_HELD_DM);
      h = h.slice(h.length - MAX_HELD_DM);
    }
    state = { ...state, held: h };
    writeMark(ctx.home, state);
  };
  /** Hold `sessions`' rows among `sent` (only a session with a chat id: one without can never be proven). */
  const hold = (sent: Line[], sessions: Set<string>, dmChats: Record<string, string>) => {
    const held = [...heldOf()];
    for (const sid of sessions) {
      if (!dmChats[sid]) continue;
      const ids = sent.filter((l) => l.session_id === sid).map((l) => l.id);
      if (!ids.length) continue;
      const i = held.findIndex((h) => h.s === sid);
      if (i >= 0) held[i] = { s: sid, f: Math.min(held[i]!.f, ...ids), t: Math.max(held[i]!.t, ...ids) };
      else held.push({ s: sid, f: Math.min(...ids), t: Math.max(...ids) });
    }
    setHeld(held);
  };
  /**
   * The sessions a receipt for `sent` leaves unproven. A fresh receipt with any row refused names them
   * (`unproven_sessions`) and counts the refusals by code (`left_out`, tallied when `count`). A receipt without the list
   * (a stored one, answered again for marks already written, or a control plane without the proof) whose `kept` is short
   * of the lines sent: every DM session sent with a chat id, as the rows it refused cannot be told apart (over-send,
   * never lose: a row admitted twice is a repeat the estate drops).
   */
  const unprovenIn = (receipt: Receipt, sent: Line[], dmChats: Record<string, string>, count: boolean): Set<string> => {
    const list = receipt.unproven_sessions;
    if (Array.isArray(list) && list.every((x) => typeof x === "string")) {
      const left = receipt.left_out;
      if (count && left && typeof left === "object") {
        for (const [k, n] of Object.entries(left as Record<string, unknown>)) {
          if (/^dm_[a-z_]{1,36}$/.test(k) && Number.isSafeInteger(n) && (n as number) > 0) status.left_out[k] = (status.left_out[k] ?? 0) + (n as number);
        }
      }
      return new Set(list as string[]);
    }
    const kept = receipt.kept as number;
    if (kept < sent.length) {
      if (count) status.left_out.dm_refused_unknown = (status.left_out.dm_refused_unknown ?? 0) + (sent.length - kept);
      return new Set(sent.filter((l) => dmChats[l.session_id]).map((l) => l.session_id));
    }
    return new Set();
  };
  /** The rows request: the plain lines, and each DM session's chat id once (dm_chats), beside them and never in them. */
  const postRows = (from: number, to: number, grant: string, sent: Line[], dmChats: Record<string, string>, plain: Buffer) => {
    const chats = Object.fromEntries(Object.entries(dmChats).filter(([sid]) => sent.some((l) => l.session_id === sid)));
    return ctx.post(ROWS_PATH, {
      from_mark: from, to_mark: to, grant, plain_sha: sha256hex(plain), redaction: ctx.redaction!.rule,
      redaction_sha: ctx.redaction!.sha, gz: gzipSync(plain).toString("base64"), ...(Object.keys(chats).length ? { dm_chats: chats } : {}),
    });
  };
  const counted = (receipt: Receipt, plain: Buffer) => {
    if ((receipt.kept as number) > 0) {
      status.batches_today += 1;
      status.messages_today += receipt.kept as number;
      status.bytes_today += plain.length;
      status.last_receipt_at = new Date(clock()).toISOString();
    }
  };

  let offCode: string | null = null;
  const off = (): boolean => {
    if (ctx.stillOn === undefined || ctx.stillOn()) return false;
    const code = ctx.offReason?.() ?? null;
    if (code) {
      // into this run's own status, which finish() writes: a separate write would be overwritten by it (Codex L74582)
      status.relay_refused = { ...status.relay_refused, [code]: (status.relay_refused?.[code] ?? 0) + 1 };
      status.last_relay_refusal = { code, at: new Date(clock()).toISOString() };
      offCode = code;
    }
    return true;
  };
  const offResult = (): RunResult => ({ code: "archive_push_off", retryable: false, batches, ...(offCode ? { reason: offCode } : {}) });
  /** A store error ends the run; one the pusher refuses (not a busy or a timeout) is counted (S3). */
  const storeEnd = (err: unknown): RunResult => {
    const code = err instanceof StoreReadError ? err.code : "store_read_failed";
    const retryable = STORE_RETRYABLE.has(code);
    if (!retryable) status.store_refused = { ...status.store_refused, [code]: (status.store_refused?.[code] ?? 0) + 1 };
    return finish({ code, retryable, batches });
  };
  if (off()) return finish(offResult());
  if (opts.emptyOffer) {
    // S3 (review-b VERDICT L74480): a store the pusher refuses (Hermes left it out of WAL on a WAL-reset SQLite, or its
    // tables are not Hermes's, ...) sends nothing, not even the start's empty offer, which would keep the control
    // plane's archive_silent clear while the pusher is inert. The refusal is counted and logged by code.
    try {
      read(ctx.home, state.mark, 1);
    } catch (err) {
      if (!(err instanceof StoreReadError) || !STORE_RETRYABLE.has(err.code)) return storeEnd(err);
    }
    const a = await offer({ from_mark: state.mark, to_mark: state.mark, sessions: [] });
    if (!("take" in a)) return finish(a);
    status.start_offers += 1;
    if (a.take) interval(a.take.interval_id);
  }

  /**
   * THE CATCH-UP (the DM proof, lead RULED L74580: a conversation's earlier rows are admitted once the relay records it).
   * Each run, before the delta, the held sessions are offered again, the oldest first, at most CATCHUP_PER_RUN batches:
   * a held session's rows in [f, t] at or below the mark, read from the store again (from f - 1) and nothing else, at the
   * marks catchUpMarks gives, offered, then sent under the take with their chat id. A receipt that admits them moves the
   * session's f past the batch (gone once past t); one that still refuses it puts the session at the back of the list,
   * not tried again this run.
   * The mark never moves here. A stored receipt for other rows (the marks were a written batch's: no unproven list and
   * another plain_sha) is answered by other marks, up to CATCHUP_MARK_TRIES. No grant open, a new or a stale interval,
   * or an error ends the catch-up for this run (a new interval has rewound to the store's start: nothing is held then).
   */
  const catchUp = async (): Promise<RunResult | null> => {
    let sent = 0;
    let reads = 0;
    let k = 0;
    const rest = (h: HeldDm, f: number) => setHeld(f > h.t ? heldOf().slice(1) : [{ ...h, f }, ...heldOf().slice(1)]);
    const refused = new Set<string>(); // sessions still unproven this run: each is tried once a run
    const toBack = () => { const [h, ...more] = heldOf(); refused.add(h!.s); setHeld([...more, h!]); k = 0; };
    while (heldOf().length && sent < CATCHUP_PER_RUN && reads < MAX_BATCHES_PER_RUN && batches < MAX_BATCHES_PER_RUN) {
      if (off()) return finish(offResult());
      const h = heldOf()[0]!;
      if (refused.has(h.s)) break; // every held session tried this run
      const top = Math.min(h.t, state.mark);
      if (h.f > top) { setHeld(heldOf().slice(1)); continue; }
      let rows: StoreRow[];
      try {
        rows = read(ctx.home, h.f - 1, MAX_ROWS);
      } catch (err) {
        return storeEnd(err);
      }
      reads += 1;
      const pick = rows.filter((r) => r.session_id === h.s && r.id >= h.f && r.id <= top);
      if (!pick.length) { // none of its rows in this window (or none left in the store): past it
        rest(h, rows.length ? rows[rows.length - 1]!.id + 1 : top + 1);
        continue;
      }
      const batch = formBatch(pick, pick[0]!.id - 1, ctx.redaction);
      if (!batch.lines.length) { rest(h, batch.to + 1); continue; }
      const [from, to] = catchUpMarks(batch.from, batch.to, k);
      const a = await offer({ from_mark: from, to_mark: to, sessions: batch.sessions });
      if (!("take" in a)) return finish(a);
      batches += 1;
      sent += 1;
      if (!a.take || interval(a.take.interval_id) !== "current") return null;
      const send = takenLines(batch, a);
      if (!send.length) { rest(h, batch.to + 1); k = 0; continue; } // this grant takes none of them: as the delta would
      if (!batch.redacted) return finish({ code: "held_redaction_unavailable", retryable: false, batches });
      const plain = Buffer.from(send.map((l) => `${JSON.stringify(l)}\n`).join(""), "utf8");
      const res = await postRows(from, to, a.take.interval_id, send, batch.dmChats, plain);
      if ("error" in res) return finish({ code: "network", retryable: true, batches });
      if (res.status !== 200) return finish({ code: httpCode(res), retryable: res.status >= 500 || RETRYABLE_STATUS.has(res.status), batches });
      const receipt = res.body as Receipt | null;
      if (!receipt || receipt.acked_through !== to || typeof receipt.kept !== "number") return finish({ code: "receipt_invalid", retryable: false, batches });
      if (!Array.isArray(receipt.unproven_sessions) && receipt.plain_sha !== sha256hex(plain)) {
        k += 1; // another batch's stored receipt: these marks were written; other marks
        if (k >= CATCHUP_MARK_TRIES) toBack();
        continue;
      }
      k = 0;
      counted(receipt, plain);
      if (unprovenIn(receipt, send, batch.dmChats, false).has(h.s)) toBack();
      else {
        status.dm_admitted_late += receipt.kept;
        rest(h, batch.to + 1);
      }
    }
    return null;
  };
  if (heldOf().length) {
    const ended = await catchUp();
    if (ended) return ended;
  }

  let limit = MAX_ROWS;
  while (batches < MAX_BATCHES_PER_RUN) {
    if (off()) return finish(offResult());
    let rows: StoreRow[];
    try {
      rows = read(ctx.home, state.mark, limit);
    } catch (err) {
      return storeEnd(err);
    }
    if (rows.length === 0) return finish({ code: "done", retryable: false, batches });
    const batch = formBatch(rows, state.mark, ctx.redaction);
    const a = await offer({ from_mark: batch.from, to_mark: batch.to, sessions: batch.sessions });
    if (!("take" in a)) return finish(a);
    batches += 1;
    if (!a.take) {
      // `wait`: discard only rows older than settle_s; the mark stops in front of the first younger row (D15, T-A18).
      const cutoff = clock() / 1000 - a.wait.settle_s;
      const young = batch.rows.findIndex((r) => !(r.timestamp < cutoff));
      if (young < 0) {
        move(batch.to, "discard");
        tally(status, batch.leftOut);
        limit = MAX_ROWS;
        continue;
      }
      if (young > 0) move(batch.rows[young - 1]!.id, "discard");
      const holdUntilMs = Math.ceil((batch.rows[young]!.timestamp + a.wait.settle_s) * 1000) + 1_000;
      return finish({ code: "held_young", retryable: false, batches, holdUntilMs });
    }
    const which = interval(a.take.interval_id);
    if (which === "new") {
      limit = MAX_ROWS;
      continue; // rewound: offer again from the store's start
    }
    if (which === "stale") {
      // A recorded answer for these marks from before a later grant. Offer one row fewer: new marks, a fresh answer.
      if (batch.rows.length <= 1) return finish({ code: "held_stale", retryable: false, batches });
      limit = batch.rows.length - 1;
      continue;
    }
    limit = MAX_ROWS;
    const send = takenLines(batch, a);
    const outOfBrief = notInBrief(batch, a);
    if (outOfBrief > 0) batch.leftOut.platform_not_in_brief = (batch.leftOut.platform_not_in_brief ?? 0) + outOfBrief;
    if (send.length === 0) {
      move(batch.to, "discard");
      tally(status, batch.leftOut);
      continue;
    }
    if (!batch.redacted) return finish({ code: "held_redaction_unavailable", retryable: false, batches });
    status.oldest_take_unreceipted_at ??= new Date(clock()).toISOString();
    const plain = Buffer.from(send.map((l) => `${JSON.stringify(l)}\n`).join(""), "utf8");
    const res = await postRows(batch.from, batch.to, a.take.interval_id, send, batch.dmChats, plain);
    if ("error" in res) return finish({ code: "network", retryable: true, batches });
    if (res.status !== 200) return finish({ code: httpCode(res), retryable: res.status >= 500 || RETRYABLE_STATUS.has(res.status), batches });
    const receipt = res.body as Receipt | null;
    if (!receipt || receipt.acked_through !== batch.to || typeof receipt.kept !== "number") return finish({ code: "receipt_invalid", retryable: false, batches });
    // The DM proof: rows the control plane refused as unproven are held (in the mark file, written before the mark moves)
    // and offered again by the catch-up; the mark moves past them, so no later row waits on an unrecorded conversation.
    const unproven = unprovenIn(receipt, send, batch.dmChats, true);
    if (unproven.size) hold(send, unproven, batch.dmChats);
    move(batch.to, "receipt");
    tally(status, batch.leftOut);
    status.lineage_cut = (status.lineage_cut ?? 0) + send.filter((l) => l.lineage_cut).length;
    counted(receipt, plain);
  }
  return finish({ code: "more", retryable: false, batches });
}

function tally(status: Status, leftOut: Record<string, number>): void {
  for (const [k, n] of Object.entries(leftOut)) status.left_out[k] = (status.left_out[k] ?? 0) + n;
}

// ── triggers ────────────────────────────────────────────────────────────────────────────────────────────────────────

export type LeaseAnswer = "ok" | "busy" | "failed" | "skipped";

/** The keep-awake lease (sleep.ts `hold --for 30`), under sleep mode only. */
export async function takeLease(home: string): Promise<LeaseAnswer> {
  if (!sleepModeOn()) return "skipped";
  const { holdCommand } = await import("./sleep");
  const r = holdCommand(home, LEASE_S);
  return r.code === 0 ? "ok" : r.code === 4 ? "busy" : "failed";
}

export interface TriggerDeps extends PushContext {
  lease?: (home: string) => Promise<LeaseAnswer>;
  sleep?: (ms: number) => Promise<void>;
  /** How long to wait for the lock before giving up; 0: try once. */
  lockWaitMs?: number;
}

/**
 * One trigger: the run under the lock, with the lease taken once the lock is held, on the first attempt only (so a
 * trigger that waits on another pusher's lock holds the box awake for nothing, review-b S2); a retryable failure is
 * tried again at 30 s and 2 minutes, with no lease. `start` sends the empty offer once (on the attempt that first
 * gets an answer).
 */
export async function trigger(deps: TriggerDeps, kind: "start" | "turn"): Promise<RunResult & { attempts: number; lease: LeaseAnswer }> {
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  const clock = deps.clock ?? Date.now;
  let lease: LeaseAnswer = "skipped";
  let emptyOffer = kind === "start";
  let last: RunResult = { code: "lock_busy", retryable: true, batches: 0 };
  for (let attempt = 0; attempt <= RETRY_MS.length; attempt += 1) {
    if (attempt > 0) await sleep(RETRY_MS[attempt - 1]!);
    if (deps.stillOn && !deps.stillOn()) {
      // no run holds a status snapshot here (the lock is not taken yet): the refusal is written on its own
      const reason = deps.offReason?.() ?? null;
      if (reason) noteRelayRefusalCode(deps.home, reason, new Date(clock()));
      return { code: "archive_push_off", retryable: false, batches: 0, attempts: attempt, lease, ...(reason ? { reason } : {}) };
    }
    const lock = await waitLock(deps.home, deps.lockWaitMs ?? 0, sleep, clock);
    if (!lock) {
      last = { code: "lock_busy", retryable: false, batches: 0 };
      return { ...last, attempts: attempt + 1, lease };
    }
    try {
      if (attempt === 0) {
        lease = await (deps.lease ?? takeLease)(deps.home);
        if (lease === "busy") return { code: "lease_busy", retryable: false, batches: 0, attempts: 0, lease };
      }
      last = await pushRun(deps, { emptyOffer });
    } finally {
      lock.release();
    }
    if (emptyOffer && (last.batches > 0 || !last.retryable)) emptyOffer = false;
    if (!last.retryable) return { ...last, attempts: attempt + 1, lease };
  }
  return { ...last, attempts: RETRY_MS.length + 1, lease };
}

async function waitLock(home: string, waitMs: number, sleep: (ms: number) => Promise<void>, clock: () => number): Promise<Held | null> {
  ownDir(home, "state");
  const until = clock() + waitMs;
  for (;;) {
    const lock = tryFileLock(join(home, LOCK_REL));
    if (lock || clock() >= until) return lock;
    await sleep(500);
  }
}

/** The store's files as one string that changes when either changes. */
function storeSignature(home: string): string {
  const parts: string[] = [];
  for (const side of ["", "-wal"]) {
    try {
      const st = statSync(`${storePath(home)}${side}`);
      parts.push(`${st.size}:${st.mtimeMs}`);
    } catch {
      parts.push("-");
    }
  }
  return parts.join("|");
}

export interface WatchDeps extends TriggerDeps {
  /** The highest id now (default: a bounded read in a child process). */
  maxId?: (home: string) => number;
  /** Stop after this many polls (tests); default forever. */
  polls?: number;
}

/**
 * The turn trigger: a loop inside the box that stats the store's two files every WATCH_POLL_MS. When they change it
 * reads the highest id; once `messages` has stopped growing for TURN_QUIET_MS with rows past the mark, it runs a
 * push: the lease on the first attempt, then 30 s and 2 minutes, then it waits for the store to grow again. A batch
 * of young rows held by `wait` is offered again when they are old enough (a new trigger, with its lease).
 */
export async function watch(deps: WatchDeps): Promise<void> {
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  const clock = deps.clock ?? Date.now;
  const maxId = deps.maxId ?? ((home: string) => {
    const r = readStore(home, { max: true });
    return "max" in r ? r.max : 0;
  });
  let sig = "";
  let max = -1;
  let grewAt = 0;
  let nextAt = 0;
  let attempt = 0; // 0: a new trigger (lease); 1, 2: the retries
  let continuing = false;
  for (let poll = 0; deps.polls === undefined || poll < deps.polls; poll += 1) {
    const now = clock();
    const s = storeSignature(deps.home);
    if (s !== sig) {
      sig = s;
      try {
        const m = maxId(deps.home);
        if (m > max) {
          max = m;
          grewAt = now;
          attempt = 0;
          nextAt = 0;
        }
      } catch {
        sig = ""; // read again at the next poll
      }
    }
    if (max > readMark(deps.home).mark && now - grewAt >= TURN_QUIET_MS && now >= nextAt) {
      // The lock first, then the lease (review-b S2): a poll that finds another pusher at work takes no lease, so the
      // trigger's one lease is taken when it really runs, never once per 5 s poll while it waits.
      if (deps.stillOn && !deps.stillOn()) {
        // the switch went off, or the box is no longer relay-only: the watcher ends, its refusal noted by reason (Codex
        // L74586; no run holds a status snapshot here)
        const reason = deps.offReason?.() ?? null;
        if (reason) noteRelayRefusalCode(deps.home, reason, new Date(clock()));
        return;
      }
      let r: RunResult;
      const lock = tryFileLock(join(ownDir(deps.home, "state"), "archive.lock"));
      if (!lock) r = { code: "lock_busy", retryable: false, batches: 0 };
      else {
        try {
          const lease: LeaseAnswer = attempt === 0 && !continuing ? await (deps.lease ?? takeLease)(deps.home) : "skipped";
          continuing = false;
          r = lease === "busy" ? { code: "lease_busy", retryable: false, batches: 0 } : await pushRun(deps);
        } finally {
          lock.release();
        }
      }
      if (r.code === "archive_push_off") return;
      if (r.code === "lock_busy") nextAt = now + WATCH_POLL_MS;
      else if (r.code === "more") { nextAt = now; continuing = true; }
      else if (r.code === "held_young") { nextAt = r.holdUntilMs ?? now + 600_000; attempt = 0; }
      else if (r.retryable && attempt < RETRY_MS.length) { nextAt = now + RETRY_MS[attempt]!; attempt += 1; }
      else nextAt = Number.POSITIVE_INFINITY; // done, or given up: until the store grows again
    }
    await sleep(WATCH_POLL_MS);
  }
}

// ── the command ─────────────────────────────────────────────────────────────────────────────────────────────────────

const SELF = fileURLToPath(import.meta.url);

/**
 * `sleep.ts wake` calls this when the switch is on: the pusher's `start`, detached (its own session, no stdio), so
 * the wake ends at once and the pusher outlives the exec. It runs with the exec's environment: the machine's own,
 * which holds the switch and GATEWAY_RELAY_URL; the relay id and secret it reads from `$HERMES_HOME/.env` (`relayFor`).
 * Root never spawns it.
 */
export function spawnStart(env: NodeJS.ProcessEnv = process.env): "spawned" | "spawn-failed" | "as-root" {
  if (typeof process.geteuid === "function" && process.geteuid() === 0) return "as-root";
  try {
    const child = spawn(process.execPath, ["--no-env-file", SELF, "start"], { detached: true, stdio: "ignore", env });
    child.unref();
    return "spawned";
  } catch {
    return "spawn-failed";
  }
}

export async function runArchiveCommand(argv: string[], env: NodeJS.ProcessEnv = process.env, home: string = hermesHome()): Promise<{ code: number; out: Record<string, unknown> }> {
  const [command, ...rest] = argv;
  if (command === "status" && rest.length === 0) return { code: 0, out: { ok: true, ...readStatus(home, new Date()), ...readMark(home) } };
  if ((command !== "start" && command !== "push") || (command === "push" && rest.length > 0) || (command === "start" && rest.some((a) => a !== "--no-watch"))) {
    return { code: 2, out: { ok: false, error: "usage" } };
  }
  if (typeof process.geteuid === "function" && process.geteuid() === 0) return { code: 2, out: { ok: false, error: "as-root" } };
  if (!archivePushOn(env, home)) {
    const reason = noteRelayRefusal(home, env);
    return { code: 2, out: { ok: false, error: "archive-push-off", ...(reason ? { reason } : {}) } };
  }
  const relay = relayFor(home, env);
  if (!relay) return { code: 2, out: { ok: false, error: "relay-unset" } };
  let loaded = await loadRedaction(redactionDir(home));
  if ("error" in loaded && command === "start" && (loaded.error === "redaction_missing" || loaded.error === "redaction_module_pin_mismatch")) {
    // Not installed (or not the pinned bytes): fetch it again from the control plane, over the relay signature.
    const { installRedaction } = await import("./archive_redaction_install");
    console.error(`archive-push: redaction_install code=${await installRedaction({ relay, home })}`);
    loaded = await loadRedaction(redactionDir(home));
  }
  const redaction = "error" in loaded ? null : loaded;
  if ("error" in loaded) console.error(`archive-push: redaction code=${loaded.error}`);
  const deps: TriggerDeps = { home, post: signedPost(relay), redaction, lockWaitMs: command === "start" ? START_LOCK_WAIT_MS : 0,
    stillOn: () => archivePushOn(env, home), offReason: () => relayRefusalReason(env, home) };
  const r = await trigger(deps, command === "start" ? "start" : "turn");
  const out = { ok: !r.retryable && !r.code.startsWith("http_") && !["network", "answer_invalid", "receipt_invalid", "archive_push_off"].includes(r.code), code: r.code, ...(r.reason ? { reason: r.reason } : {}), batches: r.batches, attempts: r.attempts };
  if (command === "start" && !rest.includes("--no-watch")) {
    const watcher = tryFileLock(join(ownDir(home, "state"), "archive.watch"));
    if (watcher) {
      process.stdout.write(`${JSON.stringify({ ...out, watch: "started" })}\n`);
      try {
        await watch(deps);
      } finally {
        watcher.release();
      }
      return { code: 0, out };
    }
    return { code: 0, out: { ...out, watch: "running" } };
  }
  return { code: out.ok ? 0 : 1, out };
}

if (import.meta.main) {
  console.log = console.error; // stdout carries only the result line
  const r = await runArchiveCommand(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify(r.out)}\n`, () => process.exit(r.code));
}
