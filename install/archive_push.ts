#!/usr/bin/env bun
/**
 * THE ARCHIVE PUSHER (Discord spec v2.2 D15, slice 7 items 7.5, 7.5b, 7.6, with the errata after
 * v2.2). A process on the box that sends the new part of Hermes's session store to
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
 *   the start of the store, ONCE for that interval (errata 21:22Z (1)), and records it in the same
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
 *   brief whose text limits time, or an executed withdrawal deletion: the cp answers that
 *   withdrawal's instant + 1 ms, so nothing at or before it returns) is honoured: rows before it are not sent. `withdrawn_gaps` (a brief whose text keeps
 *   withdrawn intervals out, Agent Village's av2 notice) are honoured too: rows inside one are not sent. That conditional filter is kept on purpose: removing it
 *   would widen an answer given under the old wording.
 * - A11: a `user` row is sent only when the pusher can show it is the resident's own; what it cannot tell stays out,
 *   counted. See `residentOwn`. S4: an `assistant` row only from the resident's own conversation with the agent (a DM,
 *   or a mention exchange on Discord); off Discord, group, channel, thread, cron and api sessions' rows stay out,
 *   counted. See `ownConversation`. And an agent row of a DM, or of any session off Discord, only on a platform the
 *   resident's brief names as a way the agent connects: the take's `dm_platforms` (the cp's
 *   AGENT_DM_PLATFORMS_BY_BRIEF; the Mox brief Discord and Telegram, India's av2 briefs Telegram). Others stay out,
 *   counted `platform_not_in_brief`; a take without the list (an older cp) names none, so none go: fail closed. The cp
 *   refuses them again (422 `row_platform_not_in_brief`).
 * - Triggers (D15 "When the pusher runs"): never on a timer that could wake anything, never in front of a sleep. Once
 *   after each start or resume (`start`), and about 20 s after a turn ends (the watcher: it looks at the store's
 *   files every 5 s and pushes once `messages` has stopped growing for 20 s with rows past the mark; a process inside
 *   the box, frozen with it, that calls nothing while the store is quiet). The 30-second keep-awake lease
 *   (`sleep.ts hold`) is taken on the FIRST attempt of a trigger only; `busy` from it: nothing this time. A failure
 *   (no network, 5xx, 408, 409, 429) is retried at 30 s, then 2 minutes, then left for the next trigger; any other
 *   refusal is left for the next trigger. The mark never moves on a failure. One 409 is not retried: `marks_taken`, the
 *   control plane holds other rows at these marks (a box rebuilt empty counts its messages from 1 again), and the batch
 *   is offered again one row shorter. And while something is owed,
 *   the watcher runs a push with nothing past the mark on the owed cadence (OWED_IDLE_MIN_MS), with no lease:
 *   every run asks for what is owed, an idle one by the empty offer at its mark.
 * - THE DM PROOF, PER ROW (Discord spec switch 9 row 3 restated; cp archive-intake.js
 *   proveDm): the control plane admits a row only as a proven direct conversation's: on a platform it can prove (the
 *   take's `dm_provable`, Discord today), typed exactly `dm`, each resident row tied to the message the relay itself
 *   delivered (the relay's own id, which Hermes keeps on the user row as messages.platform_message_id), each agent row
 *   inside a session so tied. Every offer and rows request says `dm_proof: DM_PROOF_VERSION` (a cp holds a box without
 *   it at the offer, 409, so its mark never passes rows it could only refuse). Each rows request carries, beside the
 *   plain rows and never in a line, `dm_chats` (each sent DM session's chat id, Hermes `sessions.chat_id`) and `dm_msgs`
 *   (each sent resident DM row's relay id), ONLY for the take's dm_provable platforms: a Telegram chat id, which is the
 *   resident's own Telegram user id, is never sent. The refusal is per row and counted (the
 *   receipt's `left_out`, tallied into the status); the mark moves past the batch, so no later row waits on another.
 *   WHAT COMES BACK: the control plane, not the box, keeps what is owed: the agent rows of a session
 *   not yet tied (the agent wrote first, the resident has not answered, or every resident row of the session in that
 *   batch was refused). Each take answer lists some of it (`owed`,
 *   least recently tried first) with the supplement number to use; after its forward delta each run answers up to
 *   OWED_PER_RUN entries with a SUPPLEMENT (an idle run too, after asking): the same marks, only the owed sessions' rows, read again from the store, and
 *   `supplement: n`. The box keeps nothing for it: no list in the mark file, nothing to evict, a lost answer loses
 *   nothing. A supplement's failure ends the catch-up, never the run (its delta is already sent).
 *   WHAT NEVER COMES BACK (each counted in the status's left_out): rows off the provable platforms (Telegram and every
 *   other: `dm_platform_unprovable`); Discord rows typed group, thread, channel, forum or untyped (`dm_unproven_label`);
 *   rows of a session Hermes kept no chat id for (`dm_no_chat_id`); resident rows Hermes kept no relay id for (a message
 *   merged into another's turn, or a steer: `dm_no_relay_id`); rows the relay never delivered there, or of a session tied
 *   to another conversation (`dm_untied`); resident rows whose text is not what the relay delivered
 *   (`dm_content_mismatch`); resident rows the relay delivered before the take's reach_from or inside a withdrawn gap
 *   (`dm_delivered_before_reach`, `dm_delivered_in_gap`: no other time window); rows with a
 *   label the control plane does not know (`row_label_unknown`). Each of the five resident-row codes refuses that row
 *   only: its session's tied rows are admitted, and a session left with no tied resident row
 *   has its agent rows owed (above), not lost. India's av2 Telegram rows are `dm_platform_unprovable`: India's archive
 *   is its own path.
 *   Only a new grant's rewind sends any of them again, and the same rules apply then.
 * - Each line carries `lineage_root`, the root of its session's parent_session_id chain (archive_store.ts lineageRoot),
 *   and `lineage_cut: true` when that walk broke (counted in the status). Each rows request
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
/** An answer read whole up to this (a take of 500 sessions plus its owed list stays far inside it; longer is no answer). */
export const MAX_ANSWER_BYTES = 256 * 1024;
/** A run gives the lock back after this many batches; the watcher goes on at once. */
export const MAX_BATCHES_PER_RUN = 40;
/** How long `start` waits for the lock. */
export const START_LOCK_WAIT_MS = 300_000;
/** Seen intervals kept in the mark file. */
export const MAX_INTERVALS = 50;
/** Owed entries (the take's `owed`) a run answers with a supplement at most, after its forward delta. */
export const OWED_PER_RUN = 4;
/**
 * THE OWED CADENCE: when the watcher runs a push with nothing past the mark, only for what is
 * owed. A run that admitted owed rows, while the control plane still lists something, goes on at the next poll (more can be paid: the
 * control plane lists entries whose session is tied, the payable ones, first). A supplement that failed is tried again
 * at RETRY_MS (30 s, 2 min). Otherwise, while the control plane still says something is owed, once after OWED_IDLE_MIN_MS
 * (1 hour), doubling after each such run that admitted nothing, up to OWED_IDLE_MAX_MS (24 hours); back to 1 hour at
 * any forward push or any admission. Nothing owed: no owed run at all; and only the control plane says so (an answer
 * listing no entry, or a wait: no grant). An owed run that got no answer (a store read that failed first, store_busy,
 * store_unopenable or store_timeout among them; a request that failed) learnt nothing: it is tried again on the failed
 * supplement's backoff, and what was known owed stays owed. Why not a request per poll: an owed entry becomes
 * payable only when the resident writes in its session, and that message reaches the box as a new row, whose forward
 * push asks for and serves what is owed in the same run; the idle cadence is only a bounded catch for what that misses
 * (a supplement that failed past its retries, an answer lost, a batch the control plane confirmed later). Each owed run
 * sends one empty offer (a repeat of a recorded answer: nothing recorded or charged) and at most OWED_PER_RUN supplements
 * (an offer and a rows request each), so at most 9 requests an hour, falling to 9 a day, from a box owed rows it cannot
 * pay; and owed entries expire at the control plane's purge horizon (archive-records.js OWED_EXPIRE_MS, 90 days, or the
 * box's own retention when longer, at most OWED_EXPIRE_MAX_MS, 365 days: historyRetentionDays below).
 */
export const OWED_IDLE_MIN_MS = 3_600_000;
export const OWED_IDLE_MAX_MS = 86_400_000;
/** The DM proof this pusher speaks (cp archive-intake.js DM_PROOF_VERSION): dm_chats and dm_msgs for the take's dm_provable. */
export const DM_PROOF_VERSION = 1;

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
 * S4: the agent's own rows go only from the resident's own conversations with their
 * agent: direct messages, and a mention exchange as spec 4.6b says. On an author-routed platform (Discord through the
 * connector) every session is one of those: the box receives only its resident's DMs and mentions. Elsewhere, only a
 * session Hermes typed `dm` (`sessions.chat_type`) on one of these person-to-agent chat platforms (Hermes v2026.9.24
 * gateway/config.py `Platform`). Out, off Discord: group, channel and thread sessions (the agent's reply restates other
 * people's words), and cron, api, cli, webhook and local sessions (`cron`, `api_server`, `cli`, `webhook`,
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
/** The relay's id for a delivered message as dm_msgs carries it (the cp's RELAY_ID). */
const RELAY_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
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

/** The two relay names read from `$HERMES_HOME/.env` first. */
export const RELAY_DOTENV_NAMES = ["GATEWAY_RELAY_ID", "GATEWAY_RELAY_SECRET"] as const;

/**
 * The relay key as the box really has it. The control plane writes GATEWAY_RELAY_ID and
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

// ── the box's history retention ────────────────────────────────────────────────────────────

/** Hermes's own default (v2026.9.24 hermes_cli/config_defaults.py:2236 `auto_prune: True`, :2245 `retention_days: 90`). */
export const HERMES_RETENTION_DAYS_DEFAULT = 90;
/** config.yaml read at most this large (a larger one: the retention is not known, and none is sent). */
const CONFIG_MAX_BYTES = 1024 * 1024;
/** PyYAML's booleans (YAML 1.1 resolver: yes/no, true/false, on/off, three casings each; not y or n). */
const YAML_TRUE = /^(yes|Yes|YES|true|True|TRUE|on|On|ON)$/;
const YAML_FALSE = /^(no|No|NO|false|False|FALSE|off|Off|OFF)$/;

/**
 * What the pusher sends when it cannot read the box's retention: `retention_unreadable: true`
 * in the offer, no `retention_days`. The control plane keeps the box's owed entries 90 days and counts the box on its
 * status read.
 */
export const RETENTION_UNREADABLE = "unreadable" as const;
export type BoxRetention = number | null | typeof RETENTION_UNREADABLE;

/** The managed scope could not be looked up (a stat error other than absence: EACCES, EIO, ...). */
export const MANAGED_SCOPE_UNKNOWN = "unknown" as const;

/**
 * Hermes's managed scope (v2026.9.24 hermes_cli/managed_scope.py:45 get_managed_dir: `$HERMES_MANAGED_DIR` when non-empty
 * and a directory, else /etc/hermes when a directory), whose config.yaml load_config merges over the user's
 * (hermes_cli/config.py:2029). Returns its config.yaml's path; null when there is no scope (the directory is confirmed
 * absent, ENOENT or ENOTDIR, or is not a directory); MANAGED_SCOPE_UNKNOWN when the lookup failed any other way
 * (unknown is never read as absent; the retention is then unreadable, and counted).
 */
export function hermesManagedConfig(env: NodeJS.ProcessEnv = process.env, stat: (p: string) => { isDirectory(): boolean } = statSync): string | null | typeof MANAGED_SCOPE_UNKNOWN {
  const override = (env.HERMES_MANAGED_DIR ?? "").trim();
  const dir = override !== "" ? override : "/etc/hermes";
  try {
    return stat(dir).isDirectory() ? join(dir, "config.yaml") : null;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code === "ENOENT" || code === "ENOTDIR" ? null : MANAGED_SCOPE_UNKNOWN;
  }
}

/**
 * THE BOX'S HISTORY RETENTION, as the pinned Hermes reads it: how many days the store keeps an
 * ended session's messages, so how long a supplement can still be served. Hermes v2026.9.24 prunes at each gateway start
 * (gateway/run.py:4723 `_load_full_config().get("sessions") or {}`; :4733-4734 `maybe_auto_prune_and_vacuum(
 * retention_days=int(_sess_cfg.get("retention_days", 90)))`, only when `sessions.auto_prune` is true, :4732), reading
 * `$HERMES_HOME/config.yaml` over its defaults (hermes_cli/config.py:2028 load_config; :1508 _deep_merge: an unset key
 * keeps the default, an empty section is the defaults; config_defaults.py:2236 auto_prune True, :2245 retention_days 90);
 * a negative retention skips the prune (hermes_state_maintenance.py:396). Returns one of three:
 *   a whole number of days: what the store keeps (no file, or no `sessions` key: the default, 90);
 *   null: auto_prune off (or a negative retention): the store prunes nothing, so it keeps its history;
 *   RETENTION_UNREADABLE: this reader cannot tell. A config.yaml it cannot read: a flow mapping, a duplicate key, an
 *   anchor, `${VAR}` (Hermes expands it; this reader does not), a value that is not a plain whole number or boolean, a
 *   link, a larger file; `${...}` in either key's value, quoted or not (Hermes expands it in any string value,
 *   config.py:1604 _expand_env_vars). Or a managed-scope config.yaml present (hermesManagedConfig: Hermes merges it
 *   over the user's, and this reader does not read it), or a scope that could not be looked up. The offer then says `retention_unreadable: true`; the control plane keeps its
 *   own 90 days and counts the box on its status read.
 * Read by text, as archive_option.ts reads the relay's files: this script stays package-free. The control plane bounds
 * whatever is sent (archive-records.js OWED_EXPIRE_MS below, OWED_EXPIRE_MAX_MS above), so a wrong read can neither
 * shorten an owed entry's life below 90 days nor keep it for ever.
 */
export function historyRetentionDays(home: string, managed: string | null | typeof MANAGED_SCOPE_UNKNOWN = hermesManagedConfig()): BoxRetention {
  if (managed === MANAGED_SCOPE_UNKNOWN) return RETENTION_UNREADABLE; // the scope's lookup failed: never read as absent
  if (managed !== null) {
    try {
      lstatSync(managed);
      return RETENTION_UNREADABLE; // a managed-scope config.yaml: merged over the user's by Hermes, not read here
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return RETENTION_UNREADABLE;
    }
  }
  const path = join(home, "config.yaml");
  let meta;
  try {
    meta = lstatSync(path);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? HERMES_RETENTION_DAYS_DEFAULT : RETENTION_UNREADABLE;
  }
  if (!meta.isFile() || meta.size > CONFIG_MAX_BYTES) return RETENTION_UNREADABLE;
  const text = readSmall(path, CONFIG_MAX_BYTES);
  if (text === null) return RETENTION_UNREADABLE;
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  // the top-level `sessions:` key: exactly one, a block mapping (nothing after the colon but a comment)
  const tops = lines.map((l, i) => [l, i] as const).filter(([l]) => /^["']?sessions["']?\s*:/.test(l));
  if (tops.length === 0) return HERMES_RETENTION_DAYS_DEFAULT;
  if (tops.length > 1 || !/^sessions\s*:/.test(tops[0]![0])) return RETENTION_UNREADABLE;
  const [head, at] = tops[0]!;
  const rest = head.replace(/^sessions\s*:/, "").replace(/\s+#.*$/, "").trim();
  if (rest === "~" || rest === "null" || rest === "{}") return HERMES_RETENTION_DAYS_DEFAULT; // `or {}`: the defaults
  if (rest !== "") return RETENTION_UNREADABLE;
  const keys = new Map<string, string>();
  let indent: number | null = null;
  let under: string | null = null; // the key of `sessions:` whose value a deeper line would continue
  for (const line of lines.slice(at + 1)) {
    if (/^\s*(#.*)?$/.test(line)) continue;
    const lead = line.length - line.trimStart().length;
    if (lead === 0) break; // the next top-level key
    if (/^\s*\t/.test(line)) return RETENTION_UNREADABLE;
    indent ??= lead;
    if (lead !== indent) {
      if (lead < indent) return RETENTION_UNREADABLE; // a shallower line: unreadable
      // a deeper line is part of the value of the key before it (YAML: a multi-line plain scalar, a nested block): under
      // another key, skipped; under auto_prune or retention_days, this reader cannot read that value
      // (`auto_prune:` then an indented `true` or `"${PRUNE}"`, `retention_days: 3` then an indented `0`)
      if (under === "auto_prune" || under === "retention_days") return RETENTION_UNREADABLE;
      continue;
    }
    const m = /^\s+([A-Za-z_][A-Za-z0-9_]*)\s*:(?:\s+(.*?))?\s*$/.exec(line.replace(/\s+#.*$/, ""));
    if (!m) return RETENTION_UNREADABLE;
    under = m[1]!;
    if (m[1] !== "auto_prune" && m[1] !== "retention_days") continue;
    if (keys.has(m[1]!)) return RETENTION_UNREADABLE;
    // `${VAR}`, quoted or not: Hermes expands it (config.py:1604) to a value this reader cannot know
    if ((m[2] ?? "").includes("${")) return RETENTION_UNREADABLE;
    keys.set(m[1]!, m[2] ?? "");
  }
  const prune = keys.get("auto_prune");
  if (prune !== undefined) {
    const quoted = /^(["'])(.*)\1$/.exec(prune);
    // Hermes tests the value's truth (`if not cfg.get("auto_prune")`): a quoted string is true unless empty
    if (quoted ? quoted[2] === "" : YAML_FALSE.test(prune) || /^(|~|null|Null|NULL)$/.test(prune)) return null;
    if (!quoted && !YAML_TRUE.test(prune)) return RETENTION_UNREADABLE;
  }
  const days = keys.get("retention_days")?.replace(/^(["'])(.*)\1$/, "$2"); // int("365") is 365
  if (days === undefined) return HERMES_RETENTION_DAYS_DEFAULT;
  if (!/^-?[0-9]{1,9}$/.test(days)) return RETENTION_UNREADABLE;
  const n = Number(days);
  return n < 0 ? null : n;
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

export interface MarkState {
  mark: number;
  /** Consent intervals seen in a take, oldest first; the last is the current one. */
  intervals: string[];
}

export function readMark(home: string): MarkState {
  const raw = readSmall(join(home, MARK_REL));
  if (raw === null) return { mark: 0, intervals: [] };
  try {
    const v = JSON.parse(raw) as { v?: unknown; mark?: unknown; intervals?: unknown };
    if (v.v === 1 && Number.isSafeInteger(v.mark) && (v.mark as number) >= 0 && Array.isArray(v.intervals)
      && v.intervals.every((i) => typeof i === "string" && INTERVAL_RE.test(i))) {
      return { mark: v.mark as number, intervals: v.intervals as string[] };
    }
  } catch {
    // a mark that does not read starts again from the store's start: the estate drops repeats
  }
  return { mark: 0, intervals: [] };
}

export function writeMark(home: string, state: MarkState): void {
  ownDir(home, "state");
  writeAtomic(join(home, MARK_REL), `${JSON.stringify({ v: 1, mark: state.mark, intervals: state.intervals.slice(-MAX_INTERVALS) })}\n`);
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
 * Which process a pid names, beyond the number: on Linux the boot's id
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
 * holder whose token is in the file. Taken over when the holder is gone (a lock left by a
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
   * Runs ended because the store was refused, by code (`store_not_wal`, `store_schema`,
   * ...), since the status file began. Such a run sends nothing, not even the start's empty offer, so the control
   * plane sees the box silent (archive_silent, 48 hours).
   */
  store_refused: Record<string, number>;
  /**
   * Runs refused because the box did not read as relay-only while the switch word was on,
   * by reason (archive_option.ts relayOffReason), since the status file began; and the last one.
   * A guard against an accident, from text the agent's own user can change: not proof of relay routing.
   */
  relay_refused: Record<string, number>;
  last_relay_refusal: { code: string; at: string } | null;
  /**
   * What is owed: in the last run, the owed entries answered with a supplement (owed_served) and those
   * still waiting after it (owed_waiting: the control plane's count in the answer the run used, less those served);
   * owed_error: the code that ended the last run's catch-up early, or null; owed_admitted: rows supplements got admitted,
   * since the status began. The refusals themselves are counted in left_out by the control plane's codes.
   */
  owed_served: number;
  owed_waiting: number;
  owed_error: string | null;
  owed_admitted: number;
  /** Empty offers an idle run sent only to ask what is owed, since the status began. */
  owed_fetches: number;
}

function readStatus(home: string, now: Date): Status {
  const day = now.toISOString().slice(0, 10);
  const blank: Status = { v: 1, day, batches_today: 0, messages_today: 0, bytes_today: 0, oldest_take_unreceipted_at: null, last_offer_at: null,
    last_answer: null, last_receipt_at: null, last_error: null, start_offers: 0, rewinds: 0, mark: 0, left_out: {}, lineage_cut: 0, store_refused: {}, relay_refused: {}, last_relay_refusal: null,
    owed_served: 0, owed_waiting: 0, owed_error: null, owed_admitted: 0, owed_fetches: 0 };
  const raw = readSmall(join(home, STATUS_REL));
  let s: Status = blank;
  try {
    const v = raw ? (JSON.parse(raw) as Status) : null;
    if (v && v.v === 1 && typeof v.left_out === "object") {
      s = { ...blank, ...v };
      for (const k of ["dm_held", "dm_admitted_late"]) delete (s as unknown as Record<string, unknown>)[k]; // round 1's, gone
    }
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
  /** The root of the session's parent chain on the box (archive_store.ts lineageRoot). */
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
   * The DM proof's facts from the store, never in a line: each session's chat id (`sessions.chat_id`) and each row's relay
   * id (`messages.platform_message_id`). postRows sends only those of sent DM lines on the take's dm_provable platforms.
   */
  chats: Record<string, string>;
  relayIds: Record<number, string>;
}

/**
 * Whether a line's session chat id and relay id may go to the control plane:
 * a line typed `dm` on a platform the take names as provable (`dm_provable`; absent: none). Nothing else is sent.
 */
export const dmProvable = (l: { platform: string; chat_type?: string }, provable: readonly string[]): boolean => l.chat_type === "dm" && provable.includes(l.platform);

/**
 * A11 (errata 21:22Z (5)): whether a `user` row is shown to be the resident's own. Not when Hermes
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
  const chats: Record<string, string> = {};
  const relayIds: Record<number, string> = {};
  const rowOf = new Map(rows.map((r) => [r.id, r]));
  for (const l of lines) {
    const r = rowOf.get(l.id)!;
    if (typeof r.chat_id === "string" && CHAT_ID_RE.test(r.chat_id)) chats[l.session_id] = r.chat_id;
    if (l.role === "user" && typeof r.relay_id === "string" && RELAY_ID_RE.test(r.relay_id)) relayIds[l.id] = r.relay_id;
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
  return { from, to, rows: rows.filter((r) => r.id <= to), lines, sessions: [...bySession.values()], leftOut, redacted: redaction !== null, chats, relayIds };
}

// ── the wire ────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface Gap { from: string; to: string }
export interface Take { interval_id: string; brief_version?: string; from_at?: string; reach_from: string | null; withdrawn_gaps: Gap[]; sessions: string[]; dm_platforms: string[]; dm_provable: string[] }
/** One entry the control plane owes the box an answer for: a batch's marks, the sessions, the supplement n to use. */
export interface Owed { from: number; to: number; sessions: string[]; supplement: number }
export type Answer = { take: Take; skip_platforms: string[]; owed: Owed[]; owed_count: number } | { take: null; wait: { settle_s: number } };

/** The intake's answer to an offer, checked; null when it is not one. */
export function parseAnswer(body: unknown): Answer | null {
  if (!body || typeof body !== "object") return null;
  const b = body as { take?: unknown; wait?: unknown; skip_platforms?: unknown; owed?: unknown; owed_count?: unknown };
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
  // dm_platforms: absent means none (fail closed); a malformed one is no answer
  const dm = t.dm_platforms ?? [];
  if (!Array.isArray(dm) || !dm.every((p) => typeof p === "string" && PLATFORM_RE.test(p))) return null;
  // dm_provable: absent means none (no chat id or relay id is sent); a malformed one is no answer
  const provable = t.dm_provable ?? [];
  if (!Array.isArray(provable) || !provable.every((p) => typeof p === "string" && PLATFORM_RE.test(p))) return null;
  // owed: absent means none; a malformed one is no answer
  const owed = b.owed ?? [];
  const owedOk = (o: unknown): o is Owed => {
    const x = o as Owed;
    return !!x && typeof x === "object" && Number.isSafeInteger(x.from) && Number.isSafeInteger(x.to) && x.from >= 0 && x.to > x.from
      && Array.isArray(x.sessions) && x.sessions.length > 0 && x.sessions.every((sid) => typeof sid === "string" && SESSION_RE.test(sid))
      && Number.isSafeInteger(x.supplement) && x.supplement >= 1;
  };
  if (!Array.isArray(owed) || !owed.every(owedOk)) return null;
  const count = b.owed_count ?? owed.length;
  if (!Number.isSafeInteger(count) || (count as number) < owed.length) return null;
  return { take: { ...(t as unknown as Take), reach_from: reach as string | null, withdrawn_gaps: gaps as Gap[], sessions: t.sessions as string[], dm_platforms: dm as string[],
    dm_provable: provable as string[] }, skip_platforms: skip as string[], owed: owed as Owed[], owed_count: count as number };
}

/**
 * The brief's platforms: an agent row of a DM, or of any session off Discord (the box sends no other agent row there),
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

/** The control plane's answer (httpCode below) when it holds other rows at the marks offered or sent. */
const MARKS_TAKEN = "http_409_marks_taken";

/** A receipt as the pusher reads it. */
interface Receipt { acked_through?: unknown; kept?: unknown; plain_sha?: unknown; left_out?: unknown; supplement?: unknown }

/** What a run's catch-up did with what is owed (null on a result: the run saw no owed answer). */
export interface OwedRun {
  /** Every entry the control plane said was owed when this run asked (owed_count; 0: nothing owed). */
  count: number;
  /** Entries answered with a supplement. */
  served: number;
  /** The code that ended the catch-up early (or the idle offer's failure), or null. */
  error: string | null;
  /** Rows the supplements got admitted. */
  admitted: number;
}

export interface RunResult {
  /** done: nothing past the mark; more: the batch cap; held_*: rows kept for later; else an error code. */
  code: string;
  /**
   * What is owed, as this run's catch-up left it (the watcher's cadence); count 0 when every answer of
   * the run was a wait (no grant: nothing is owed); absent when no offer of the run was answered (a store error first, a
   * failed request): nothing learnt, so the watcher keeps what it knew.
   */
  owed?: OwedRun;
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
   * Why `stillOn` said no, when the switch word is on and the box no longer reads as relay-only:
   * a code, counted into the run's own status (never a second writer of the status file).
   */
  offReason?: () => string | null;
  /** The box's history retention: days, null for none, RETENTION_UNREADABLE when not readable (default: historyRetentionDays(home)). */
  retention?: () => BoxRetention;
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
 * MAX_BATCHES_PER_RUN; then what is owed (catchUp). The caller holds the lock. The mark is written only on a receipt or a
 * discard. EVERY run asks for what is owed: a run that made no offer (nothing past the mark)
 * sends the empty offer at its mark to learn it (`fetchOwed`, default on), so an idle run serves owed entries too.
 */
export async function pushRun(ctx: PushContext, opts: { emptyOffer?: boolean; fetchOwed?: boolean } = {}): Promise<RunResult> {
  const clock = ctx.clock ?? Date.now;
  const read = ctx.read ?? defaultRead;
  const log = ctx.log ?? ((l: string) => console.error(l));
  const status = readStatus(ctx.home, new Date(clock()));
  let state = readMark(ctx.home);
  let batches = 0;
  /** What this run's catch-up did, for the caller's cadence (RunResult.owed). */
  let owedOut: OwedRun | null = null;
  /** An offer of this run was answered (a take, or a wait: with no grant nothing is owed). */
  let answered = false;
  /** An answer of this run was a take. Answered with waits alone, the control plane has said nothing is owed (no grant). */
  let tookAny = false;
  /** Rows this run's forward receipts admitted (a resident row among them can tie a session owed entries wait on). */
  let admittedForward = 0;
  const finish = (r0: RunResult): RunResult => {
    // RunResult.owed: what the catch-up left; or, when every answer of this run was a wait, the control plane's own word
    // that nothing is owed (no grant: count 0, the one result that ends the watcher's owed cadence); absent
    // when no offer of this run was answered (nothing learnt).
    const r = owedOut ? { ...r0, owed: owedOut } : answered && !tookAny ? { ...r0, owed: { count: 0, served: 0, error: null, admitted: 0 } } : r0;
    status.mark = state.mark;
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
  // the box's history retention, read once a run and sent in every offer: the control plane keeps
  // an owed entry while the store can still serve it (max(90 days, this), bounded). Unreadable:
  // said as such, never as a number or as none, so the control plane keeps 90 days and counts the box
  const retention = (ctx.retention ?? (() => historyRetentionDays(ctx.home)))();
  const kept = retention === RETENTION_UNREADABLE ? { retention_unreadable: true } : { retention_days: retention };
  const offer = async (body: Record<string, unknown>): Promise<Answer | RunResult> => {
    const res = await ctx.post(OFFER_PATH, { ...body, ...kept });
    if ("error" in res) return { code: "network", retryable: true, batches };
    if (res.status !== 200) return { code: httpCode(res), retryable: res.status >= 500 || RETRYABLE_STATUS.has(res.status), batches };
    const answer = parseAnswer(res.body);
    if (!answer) return { code: "answer_invalid", retryable: false, batches };
    answered = true;
    if (answer.take) tookAny = true;
    status.last_offer_at = new Date(clock()).toISOString();
    status.last_answer = answer.take ? "take" : "wait";
    return answer;
  };

  // ── the DM proof: the rows request and the receipt's counts ──
  /**
   * The rows request: the plain lines; beside them, never in them, each sent DM session's chat id (dm_chats) and each
   * sent resident DM row's relay id (dm_msgs), only for lines `dmProvable` under the take (no Telegram
   * chat id ever leaves); `supplement` for an owed entry's answer.
   */
  const postRows = (from: number, to: number, take: Take, sent: Line[], batch: Batch, plain: Buffer, supplement = 0) => {
    const proven = sent.filter((l) => dmProvable(l, take.dm_provable ?? []));
    const chats = Object.fromEntries([...new Set(proven.map((l) => l.session_id))].filter((sid) => batch.chats[sid] !== undefined).map((sid) => [sid, batch.chats[sid]!]));
    const msgs = Object.fromEntries(proven.filter((l) => l.role === "user" && batch.relayIds[l.id] !== undefined).map((l) => [String(l.id), batch.relayIds[l.id]!]));
    return ctx.post(ROWS_PATH, {
      from_mark: from, to_mark: to, grant: take.interval_id, plain_sha: sha256hex(plain), redaction: ctx.redaction!.rule,
      redaction_sha: ctx.redaction!.sha, gz: gzipSync(plain).toString("base64"), dm_proof: DM_PROOF_VERSION,
      ...(Object.keys(chats).length ? { dm_chats: chats } : {}), ...(Object.keys(msgs).length ? { dm_msgs: msgs } : {}), ...(supplement ? { supplement } : {}),
    });
  };
  /** A fresh receipt's per-row refusals, by the control plane's codes, into the status's left_out. */
  const tallyRefused = (receipt: Receipt) => {
    const left = receipt.left_out;
    if (!left || typeof left !== "object") return;
    for (const [k, n] of Object.entries(left as Record<string, unknown>)) {
      if (/^(dm|row|supplement)_[a-z_]{1,36}$/.test(k) && Number.isSafeInteger(n) && (n as number) > 0) status.left_out[k] = (status.left_out[k] ?? 0) + (n as number);
    }
  };
  const counted = (receipt: Receipt, plain: Buffer) => {
    if ((receipt.kept as number) > 0) {
      status.batches_today += 1;
      status.messages_today += receipt.kept as number;
      status.bytes_today += plain.length;
      status.last_receipt_at = new Date(clock()).toISOString();
    }
  };
  /** What is owed, as the latest take answer of this run lists it, under the interval it was given for. */
  let owedSeen: { interval: string; owed: Owed[]; count: number } | null = null;
  const noteOwed = (a: Answer) => {
    if (a.take) owedSeen = { interval: a.take.interval_id, owed: a.owed, count: a.owed_count };
  };

  let offCode: string | null = null;
  const off = (): boolean => {
    if (ctx.stillOn === undefined || ctx.stillOn()) return false;
    const code = ctx.offReason?.() ?? null;
    if (code) {
      // into this run's own status, which finish() writes: a separate write would be overwritten by it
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
    // S3: a store the pusher refuses (Hermes left it out of WAL on a WAL-reset SQLite, or its
    // tables are not Hermes's, ...) sends nothing, not even the start's empty offer, which would keep the control
    // plane's archive_silent clear while the pusher is inert. The refusal is counted and logged by code.
    try {
      read(ctx.home, state.mark, 1);
    } catch (err) {
      if (!(err instanceof StoreReadError) || !STORE_RETRYABLE.has(err.code)) return storeEnd(err);
    }
    const a = await offer({ from_mark: state.mark, to_mark: state.mark, sessions: [], dm_proof: DM_PROOF_VERSION });
    if (!("take" in a)) return finish(a);
    status.start_offers += 1;
    if (a.take) interval(a.take.interval_id);
    noteOwed(a);
  }

  /**
   * THE SUPPLEMENTS: after the forward delta, the owed entries of the
   * latest take answer (the control plane's list, least recently tried first), at most OWED_PER_RUN: for each, the store
   * read again from the entry's from mark, only the owed sessions' rows in (from, to], formed and redacted as any batch,
   * offered at the entry's marks (a repeat the cp answers as recorded), then sent with `supplement: n` as the cp named it.
   * An entry the store no longer holds (or the take takes none of) is sent empty, so the cp turns it. The mark never
   * moves here, and nothing is written on the box: what is still owed, the cp says again. Any failure (an error answer,
   * no grant, a new interval, a store error) ends the catch-up and is noted (owed_error), never the run: its delta is
   * already sent.
   */
  const catchUp = async (): Promise<RunResult | null> => {
    const seen = owedSeen as { interval: string; owed: Owed[]; count: number } | null;
    status.owed_served = 0;
    status.owed_waiting = seen ? seen.count : 0;
    status.owed_error = null;
    if (!seen || state.intervals[state.intervals.length - 1] !== seen.interval) return null;
    const out: OwedRun = { count: seen.count, served: 0, error: null, admitted: 0 };
    owedOut = out;
    const stop = (code: string): null => { status.owed_error = code; out.error = code; return null; };
    for (const entry of seen.owed.slice(0, OWED_PER_RUN)) {
      if (off()) return finish(offResult());
      let rows: StoreRow[];
      try {
        rows = read(ctx.home, entry.from, MAX_ROWS);
      } catch (err) {
        return stop(err instanceof StoreReadError ? err.code : "store_read_failed");
      }
      const owedSet = new Set(entry.sessions);
      const pick = rows.filter((r) => r.id > entry.from && r.id <= entry.to && owedSet.has(r.session_id));
      const batch = formBatch(pick, entry.from, ctx.redaction);
      const a = await offer({ from_mark: entry.from, to_mark: entry.to, sessions: batch.sessions, dm_proof: DM_PROOF_VERSION });
      if (!("take" in a)) return stop(a.code);
      if (!a.take) return stop("wait");
      if (interval(a.take.interval_id) !== "current") return stop("interval_changed");
      const send = batch.lines.length ? takenLines(batch, a) : [];
      if (send.length && !batch.redacted) return stop("held_redaction_unavailable");
      const plain = Buffer.from(send.map((l) => `${JSON.stringify(l)}\n`).join(""), "utf8");
      const res = await postRows(entry.from, entry.to, a.take, send, batch, plain, entry.supplement);
      if ("error" in res) return stop("network");
      if (res.status !== 200) return stop(httpCode(res));
      const receipt = res.body as Receipt | null;
      if (!receipt || receipt.acked_through !== entry.to || typeof receipt.kept !== "number") return stop("receipt_invalid");
      status.owed_served += 1;
      status.owed_waiting = Math.max(0, status.owed_waiting - 1);
      status.owed_admitted = (status.owed_admitted ?? 0) + receipt.kept;
      out.served += 1;
      out.admitted += receipt.kept;
      counted(receipt, plain);
    }
    return null;
  };
  /**
   * A run that ends with its delta sent ("done" or "more") answers what is owed. A run that had no offer answered (an idle
   * run: nothing past the mark) asks first (else supplements stall once the forward delta drains): the
   * empty offer at its mark, `{ from_mark: mark, to_mark: mark, sessions: [] }`, as a start sends (a repeat of a recorded
   * answer: nothing recorded or charged), counted `owed_fetches`. So does a run whose delta got rows admitted while
   * something was owed: its offers' list was read before those rows tied their sessions, and the control plane lists
   * the entries a tie made payable first. A take naming an interval not seen rewinds as any take does, and the run
   * answers `more` (the delta from the store's start comes first). A failed offer is noted as owed_error.
   */
  const ended = async (r: RunResult): Promise<RunResult> => {
    const stale = admittedForward > 0 && owedSeen !== null && (owedSeen as { count: number }).count > 0;
    if ((!answered || stale) && opts.fetchOwed !== false) {
      const a = await offer({ from_mark: state.mark, to_mark: state.mark, sessions: [], dm_proof: DM_PROOF_VERSION });
      if (!("take" in a)) {
        status.owed_error = a.code;
        owedOut = { count: 0, served: 0, error: a.code, admitted: 0 };
        return finish(r);
      }
      status.owed_fetches = (status.owed_fetches ?? 0) + 1;
      if (a.take && interval(a.take.interval_id) === "new") return finish({ code: "more", retryable: false, batches });
      noteOwed(a);
    }
    const c = await catchUp();
    return finish(c ?? r);
  };

  let limit = MAX_ROWS;
  /**
   * The control plane holds other rows at this batch's marks: this store started again (a box rebuilt empty counts its
   * messages from 1), and the old one had reached the same marks. Offer one row fewer: other marks. A batch of one row is
   * held for the next message, which makes its marks new; the mark never moves past a row nobody stored.
   */
  const marksTaken = (batch: Batch): RunResult | null => {
    log(`archive-push: marks taken from=${batch.from} to=${batch.to}`);
    if (batch.rows.length <= 1) return { code: "held_marks_taken", retryable: false, batches };
    limit = batch.rows.length - 1;
    return null;
  };
  while (batches < MAX_BATCHES_PER_RUN) {
    if (off()) return finish(offResult());
    let rows: StoreRow[];
    try {
      rows = read(ctx.home, state.mark, limit);
    } catch (err) {
      return storeEnd(err);
    }
    if (rows.length === 0) return ended({ code: "done", retryable: false, batches });
    const batch = formBatch(rows, state.mark, ctx.redaction);
    const a = await offer({ from_mark: batch.from, to_mark: batch.to, sessions: batch.sessions, dm_proof: DM_PROOF_VERSION });
    if (!("take" in a)) {
      if (a.code !== MARKS_TAKEN) return finish(a);
      batches += 1;
      const held = marksTaken(batch);
      if (held) return finish(held);
      continue;
    }
    batches += 1;
    noteOwed(a);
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
    const res = await postRows(batch.from, batch.to, a.take, send, batch, plain);
    if ("error" in res) return finish({ code: "network", retryable: true, batches });
    if (res.status !== 200 && httpCode(res) === MARKS_TAKEN) {
      const held = marksTaken(batch);
      if (held) return finish(held);
      continue;
    }
    if (res.status !== 200) return finish({ code: httpCode(res), retryable: res.status >= 500 || RETRYABLE_STATUS.has(res.status), batches });
    const receipt = res.body as Receipt | null;
    if (!receipt || receipt.acked_through !== batch.to || typeof receipt.kept !== "number") return finish({ code: "receipt_invalid", retryable: false, batches });
    // A receipt that kept every row sent names their sha. Another sha is the receipt of other rows, from a control plane
    // that does not compare. (Fewer kept: its sha is of the rows it kept, so it says nothing here.)
    if (receipt.kept >= send.length && typeof receipt.plain_sha === "string" && receipt.plain_sha !== sha256hex(plain)) {
      const held = marksTaken(batch);
      if (held) return finish(held);
      continue;
    }
    // The DM proof: rows the control plane refused are counted by its codes; the mark moves past them, so no later row
    // waits on another; what can still come back is the control plane's to keep and to list (owed).
    tallyRefused(receipt);
    admittedForward += receipt.kept as number;
    move(batch.to, "receipt");
    tally(status, batch.leftOut);
    status.lineage_cut = (status.lineage_cut ?? 0) + send.filter((l) => l.lineage_cut).length;
    counted(receipt, plain);
  }
  return ended({ code: "more", retryable: false, batches });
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
 * trigger that waits on another pusher's lock holds the box awake for nothing); a retryable failure is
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
  /** The start trigger's own run, whose catch-up seeds the owed cadence. */
  first?: RunResult;
}

/**
 * The turn trigger: a loop inside the box that stats the store's two files every WATCH_POLL_MS. When they change it
 * reads the highest id; once `messages` has stopped growing for TURN_QUIET_MS with rows past the mark, it runs a
 * push: the lease on the first attempt, then 30 s and 2 minutes, then it waits for the store to grow again. A batch
 * of young rows held by `wait` is offered again when they are old enough (a new trigger, with its lease).
 * WHAT IS OWED: with nothing past the mark, the watcher still runs a push for what is owed
 * while the control plane says something is (each run's RunResult.owed), on the owed cadence (OWED_IDLE_MIN_MS above):
 * at the next poll after a run that admitted owed rows, at 30 s and 2 minutes after a failed supplement or an owed run
 * that got no answer (a store error first is no word that nothing is owed), else after an idle wait from
 * 1 hour doubling to 24; never, once the control plane says nothing is owed. Such a run takes no lease (it never holds a box awake) and never runs while
 * rows wait past the mark (the forward push serves what is owed after its delta).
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
  // the owed cadence: when a push for what is owed alone is due, the idle wait, the failed tries
  let owedAt = Number.POSITIVE_INFINITY;
  let owedIdle = OWED_IDLE_MIN_MS;
  let owedTries = 0;
  /** A try that failed: 30 s, 2 minutes, then the idle wait (doubling to 24 hours), and round again. */
  const retry = (now: number) => {
    if (owedTries < RETRY_MS.length) { owedAt = now + RETRY_MS[owedTries]!; owedTries += 1; return; }
    owedTries = 0;
    owedAt = now + owedIdle;
    owedIdle = Math.min(owedIdle * 2, OWED_IDLE_MAX_MS);
  };
  const schedule = (r: RunResult, now: number, forward: boolean) => {
    if (forward) owedIdle = OWED_IDLE_MIN_MS; // a forward push may have tied a session: back to the shortest wait
    const o = r.owed;
    if (!o) {
      // No answer from the control plane in this run (a store error before any request, a refused request): nothing was
      // learnt, so what was known owed is still owed. A forward push that failed is tried
      // again on its own cadence; an owed run that failed is tried again on a failed supplement's backoff, retryable or
      // not (store_busy, store_unopenable, store_timeout among them). Only the control plane's own answer (o.count 0: no
      // entry, or a wait: no grant) ends the owed cadence.
      if (!forward) retry(now);
      return;
    }
    if (o.error) {
      // a failed supplement (or the idle offer): 30 s, 2 minutes, then the idle wait
      retry(now);
      return;
    }
    owedTries = 0;
    if (o.count <= 0) { owedAt = Number.POSITIVE_INFINITY; return; } // nothing owed, the control plane said: no owed run until a forward push says otherwise
    if (o.admitted > 0) { owedIdle = OWED_IDLE_MIN_MS; owedAt = now; return; } // progress: go on at the next poll
    owedAt = now + owedIdle;
    owedIdle = Math.min(owedIdle * 2, OWED_IDLE_MAX_MS);
  };
  // The start's own run seeds the cadence. A start that got no answer at all (its store unreadable or its requests failed
  // through every retry) learnt nothing: an owed run asks, on the failed supplement's backoff.
  if (deps.first) {
    if (!deps.first.owed && deps.first.retryable) retry(clock());
    else schedule(deps.first, clock(), true);
  }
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
      // The lock first, then the lease: a poll that finds another pusher at work takes no lease, so the
      // trigger's one lease is taken when it really runs, never once per 5 s poll while it waits.
      if (deps.stillOn && !deps.stillOn()) {
        // the switch went off, or the box is no longer relay-only: the watcher ends, its refusal noted by reason
        // (no run holds a status snapshot here)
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
      schedule(r, now, true);
    } else if (now >= owedAt && !(max > readMark(deps.home).mark)) {
      // nothing past the mark, and a push for what is owed is due: no lease, the lock tried once
      if (deps.stillOn && !deps.stillOn()) {
        const reason = deps.offReason?.() ?? null;
        if (reason) noteRelayRefusalCode(deps.home, reason, new Date(clock()));
        return;
      }
      let r: RunResult;
      const lock = tryFileLock(join(ownDir(deps.home, "state"), "archive.lock"));
      if (!lock) r = { code: "lock_busy", retryable: false, batches: 0 };
      else {
        try {
          r = await pushRun(deps);
        } finally {
          lock.release();
        }
      }
      if (r.code === "archive_push_off") return;
      if (r.code === "lock_busy") owedAt = now + WATCH_POLL_MS;
      else if (r.code === "more") { nextAt = now; continuing = true; schedule(r, now, true); } // a rewind (a new grant): the delta from the store's start first
      else schedule(r, now, false);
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
        await watch({ ...deps, first: r });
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
