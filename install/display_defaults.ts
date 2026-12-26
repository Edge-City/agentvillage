/**
 * What a resident sees on Telegram while their agent works (DATA-318), and what a member sees in a web
 * chat (`configureRelayDisplay`, build spec 14 section 4; the rows and paragraphs marked "relay" below).
 *
 * Hermes resolves each gateway display setting per platform, first non-null
 * wins: `display.platforms.<platform>.<key>`, then `display.<key>`, then its
 * built-in tier for the platform, then a global default
 * (`gateway/display_config.py`, v2026.9.24). The gateway reads only
 * `$HERMES_HOME/config.yaml` (no merge of Hermes's built-in defaults). Hermes's
 * config template, `cli-config.yaml.example`, which its installer copies to
 * seed that file, sets the global keys (`show_reasoning: true`,
 * `tool_progress: all`, `interim_assistant_messages: true`); the fleet's files
 * also carry `display.platforms.telegram.streaming: true` from Hermes's
 * built-in defaults (`hermes_cli/config_defaults.py`). Those outrank the
 * quieter Telegram tier. So a resident saw the model's last reasoning block
 * above every reply, a progress line per tool call, and mid-turn commentary as
 * separate messages.
 *
 * The owner's decisions: residents never see reasoning. Tool progress (Carter,
 * Oct 9, RC28): the progress bubble is back for everyone as `tool_progress:
 * new`, one quiet message edited in place and deleted with the reply (the
 * grouping and cleanup keys below; its lines carry Hermes's 40-char tool
 * preview, accepted). The string has to be written: Hermes's Telegram tier
 * default for `tool_progress` is `off` (display_config.py:53,
 * `_PLATFORM_DEFAULTS`), so an unset key does not bring the bubble back. Each
 * resident can switch it with Hermes's `/verbose`
 * (gateway/slash_commands.py:961-986: it cycles off → new → all → verbose → log
 * for the current platform and saves the string to
 * `display.platforms.telegram.tool_progress`), which this step enables with
 * `display.tool_progress_command: true` (default false,
 * hermes_cli/config_defaults.py:901; never enabled on the fleet before RC28,
 * so no resident could have chosen a mode before). Hermes posts its one-time
 * first-time tip after a slow tool (agent/onboarding.py
 * `tool_progress_hint_gateway`); accepted. A written value is "explicit" to
 * Hermes (display_config.py:115-126 `resolve_tool_progress`), which only
 * matters for Slack's native task cards (gateway/run_turn.py:3018-3029: a
 * written `off` turns them off too); on Telegram a written `new` shows the
 * bubble and a written `off` hides it, nothing more. (History: DATA-409, Oct 7,
 * had set `off`.) A turn over 3 minutes also shows Hermes's one
 * "⏳ Working — N min" heartbeat line, whatever `tool_progress` says. This step
 * writes Telegram-scoped keys, plus two gateway-wide keys (the `/verbose` gate
 * and `memory_notifications`), so the CLI and desktop surfaces operators use
 * otherwise keep Hermes's display defaults:
 *
 * | key | value | written when |
 * |---|---|---|
 * | `platforms.telegram.show_reasoning` | `false` | always (a privacy and product decision; a resident's `/reasoning show` is undone on the next roll) |
 * | `platforms.telegram.tool_progress` | `new` | unset (absent or null) and no legacy `display.tool_progress_overrides.telegram`; any other value is kept, `off` and `false` included (rc29; see below) |
 * | `platforms.telegram.tool_progress_grouping` | `accumulate` | unset |
 * | `platforms.telegram.interim_assistant_messages` | `false` | unset |
 * | `platforms.telegram.streaming` | `false` | unset, or `true` (the value Hermes itself writes there) |
 * | `platforms.telegram.cleanup_progress` | `true` | unset |
 * | `tool_progress_command` (under `display`) | `true` | unset (absent or null); any other value is kept |
 * | `memory_notifications` (under `display`) | `off` | always (rc44: no "Self-improvement review" notices in chat; operators read the box log) |
 * | relay: `platforms.relay.show_reasoning` | `false` | always |
 * | relay: `platforms.relay.tool_progress` | `off` | always (a relay chat has no wire mark to tell a progress bubble from the answer; no `/verbose` choice is honoured there, a saved one is undone on the next roll) |
 * | relay: `platforms.relay.interim_assistant_messages` | `false` | always |
 * | relay: `platforms.relay.streaming` | `true` | unset (absent or null); a hand-set value, `false` included, is kept |
 * | relay: `platforms.relay.long_running_notifications` | `false` | always (no "⏳ Working — N min" heartbeat message in a web chat; see below) |
 * | relay: `platforms.relay.busy_ack_detail` | `false` | always (busy acknowledgements stay terse: no elapsed minutes, iteration count or tool name) |
 *
 * relay: the web chat reaches a box through the relay connector as platform `web`, which Hermes v2026.9.24
 * has no name for, so it files the chat under its generic `relay` platform (gateway/relay/ws_transport.py:174-183)
 * and reads `display.platforms.relay` for it (gateway/run.py:2870-2872). Without this block a web chat would
 * inherit the global values Hermes's template writes (reasoning shown, a line per tool call, mid-turn
 * commentary): Hermes has no built-in tier for `relay` (display_config.py:50-76). The relay step writes only
 * under `display.platforms.relay`, reads no Telegram key, and runs on every box, Edge City's Telegram boxes
 * included (a Telegram box simply never has a relay chat), so an overlay release that carries it reaches the
 * whole fleet. Hermes's own writers never put anything at `display.platforms.relay`
 * (hermes_cli/config_defaults.py:934-940 seeds telegram, discord, slack and wecom only).
 *
 * relay, streaming (U-W3 read as code at v2026.9.24): a written per-platform `streaming` decides streaming
 * for that platform by itself; the top-level `streaming.enabled` switch is read only where the per-platform
 * value resolves to null (gateway/run_turn_runner.py:922-926, gateway/run_turn.py:2727-2730; display_config.py
 * lines 3-6, 110-112: `display.streaming` is CLI-only). So `platforms.relay.streaming: true` turns streaming on
 * for a relay chat with the top-level switch off, as Hermes's template ships it (`streaming: enabled: false`,
 * cli-config.yaml.example:1110-1111). This step does not write top-level `streaming.enabled`: Telegram's
 * written `streaming` keeps that chat as it is, but a Discord chat on a box with no
 * `display.platforms.discord.streaming` resolves to null (no Discord value in Hermes's tier: display_config.py
 * lines 21, 40 and 54) and would start streaming. Whether a web chat's drafts arrive is the live test U-W2.
 *
 * relay, the heartbeat (read as code at v2026.9.24): a turn that runs past `agent.gateway_notify_interval`
 * (default 180 s) gets Hermes's "⏳ Working — N min — iteration N, <tool>" message, sent once and then edited in
 * place (gateway/run_turn.py:4142-4215). It goes out as an ordinary send with no mark a web chat can read, so
 * it reads as a reply. `long_running_notifications: false` stops it for the platform
 * (run_turn.py:4154-4156; display_config.py:153-154 and run_turn.py:2982-2985 read a boolean `false` as off);
 * the template's global `display.long_running_notifications: true` is outranked by the per-platform value
 * (display_config.py:97-111). `busy_ack_detail: false` drops the elapsed minutes, iteration count and tool name
 * from the busy acknowledgement Hermes sends when a message arrives mid-turn (gateway/run_busy.py:700-726) and
 * from the heartbeat (run_turn.py:4170-4180). No other code reads either key. Both are `always`: neither is a
 * resident's choice (no slash command writes them), and a hand-set `true` (or `generic`) is undone on the next
 * install or roll. A web chat still shows the agent working: the base adapter's typing loop
 * (gateway/platforms/base.py:3315-3353) runs from before the turn starts until the reply is sent
 * (base.py:4451-4455, 4503-4505, 4551), long tool calls included, except while an approval or clarify
 * question waits.
 *
 * rc29 (DATA-434): an `off` or a `false` in `tool_progress` is a resident's
 * `/verbose` choice and is kept; only an absent or null value gets `new`.
 * (History: rc28 treated both as unset, to undo DATA-409's own `off`, which
 * the YAML 1.2 writer had left bare and Hermes's PyYAML had re-saved as
 * `false` on 10 of 10 boxes.) Since rc29 `writeConfig` (`dumpConfig`)
 * double-quotes every string YAML 1.1 reads as another type, so Hermes's
 * PyYAML (utils.py `fast_safe_load`, hermes_cli/config.py:436) reads a saved
 * `off` back as the string through any installer rewrite and any later Hermes
 * save. Hermes resolves `off` and `false` alike (display_config.py:135-146
 * `_norm_tristate`): the bubble is hidden.
 *
 * Together: one tool-progress message per reply, edited in place at most every
 * 1.5 s with a line per tool, deleted once the reply lands (kept when the turn
 * fails); the reply arrives as one message. Streaming and interim commentary
 * are off because each streamed or commentary message would otherwise arrive
 * as its own message before the reply.
 *
 * A value someone set by hand is kept (except `show_reasoning` and
 * `memory_notifications`, and the relay keys marked always). A resident who
 * sets `streaming: true` by hand cannot be told from the default that was
 * written there and is reset on the next roll. `AV_DISPLAY_DEFAULTS=0` (or `false`, `no`, `off`),
 * in the process environment or `$HERMES_HOME/.env`, leaves `config.yaml`
 * untouched, by both steps. The file is also left alone, with a warning, when `display`,
 * `display.platforms` or `display.platforms.telegram` (for the relay step,
 * `display.platforms.relay`) is not a mapping or holds
 * a YAML merge key (`<<`), for the reason `keepTelegramBacklogOnColdBoot`
 * gives. Idempotent: when nothing changes the file is not rewritten.
 */
import { envOrDotenv, readConfig, relayFrontsLine, writeConfig } from "./config";

/** Operator override: an "off" spelling leaves `config.yaml` untouched. */
export const DISPLAY_DEFAULTS_ENV = "AV_DISPLAY_DEFAULTS";
/** Spellings of "off", case-folded and trimmed, as `AV_EVENTS_ENABLED` accepts them. */
const DISABLED_VALUES = new Set(["0", "false", "no", "off"]);

type DisplayValue = boolean | string;

interface ManagedKey {
  key: string;
  value: DisplayValue;
  /** `always`: written whenever it differs. `unset`: only while absent, null, or one of `hermesDefaults`. */
  policy: "always" | "unset";
  /** Values that count as unset besides absent and null: what Hermes itself writes at this path. */
  hermesDefaults?: readonly unknown[];
}

/** The keys this step owns under `display.platforms.telegram`, in the order they are written. */
export const TELEGRAM_DISPLAY_DEFAULTS: readonly ManagedKey[] = [
  { key: "show_reasoning", value: false, policy: "always" },
  // RC28: the bubble is back (`new`). rc29 (DATA-434): nothing but absent or null counts as unset, so a
  // resident's /verbose `off` (or the `false` an older Hermes save left) is kept.
  { key: "tool_progress", value: "new", policy: "unset", hermesDefaults: [] },
  { key: "tool_progress_grouping", value: "accumulate", policy: "unset" },
  { key: "interim_assistant_messages", value: false, policy: "unset" },
  { key: "streaming", value: false, policy: "unset", hermesDefaults: [true] },
  { key: "cleanup_progress", value: true, policy: "unset" },
];

/**
 * The keys this step owns directly under `display`: the gate on Hermes's /verbose (RC28), and
 * `memory_notifications: off` (rc44, RESIDENT-UX), which keeps the background review's
 * "Self-improvement review: ..." notice out of the chat. Global, not per platform: this release
 * reads only `display.memory_notifications` (gateway/run_turn_runner.py:1282-1288,
 * tui_gateway/server.py:1819); `off` empties the notice list (agent/background_review.py:702-715)
 * while the review itself still runs and logs its completion line.
 */
export const DISPLAY_LEVEL_DEFAULTS: readonly ManagedKey[] = [
  { key: "tool_progress_command", value: true, policy: "unset" },
  { key: "memory_notifications", value: "off", policy: "always" },
];

/**
 * The keys `configureRelayDisplay` owns under `display.platforms.relay`, in the order they are written: what a
 * web chat (build spec 14 section 4) shows. Hermes files a relay chat whose platform it has no name for (`web`)
 * under its generic `relay` platform (gateway/relay/ws_transport.py:174-183; gateway/run.py:2870-2872 makes
 * that the config key). `tool_progress` is `always` because a relay chat has no wire mark to tell a progress
 * bubble from the answer, so no `/verbose` choice is honoured there; a written per-platform value outranks the
 * legacy `display.tool_progress_overrides` map (display_config.py:103-109), so `always` holds over it.
 * `long_running_notifications` and `busy_ack_detail` are `always` for the same reason: the heartbeat and the busy
 * acknowledgement's detail arrive as plain chat messages; boolean `false` is the form Hermes's normaliser certainly
 * reads as off (display_config.py:149-154, 192).
 */
export const RELAY_DISPLAY_DEFAULTS: readonly ManagedKey[] = [
  { key: "show_reasoning", value: false, policy: "always" },
  { key: "tool_progress", value: "off", policy: "always" },
  { key: "interim_assistant_messages", value: false, policy: "always" },
  { key: "streaming", value: true, policy: "unset" },
  { key: "long_running_notifications", value: false, policy: "always" },
  { key: "busy_ack_detail", value: false, policy: "always" },
];

/**
 * The keys `configureLineDisplay` owns under `display.platforms.line`, on a box whose relay fronts LINE chats. Hermes
 * v2026.9.24 files a relayed LINE chat under its own `line` platform, not the generic `relay`, so it reads
 * `display.platforms.line` (gateway/run.py `_platform_config_key`), where it has no tier of its own
 * (display_config.py): without this block a LINE chat would get a tool-progress line per call (`all`) and mid-turn
 * commentary as separate messages. The web chat's keys, all `always`, but `streaming: false`: the control plane
 * refuses an edit or a draft on LINE (each LINE message is a push or a reply that cannot be changed), and Hermes's
 * relay adapter sends edits without asking (gateway/relay/adapter.py `edit_message` reads no descriptor), so a
 * streamed preview would stay frozen in the chat with the rest sent after it. With streaming and interim messages
 * off Hermes builds no stream consumer for the turn (gateway/run_turn_runner.py), and the answer goes as one send.
 */
export const LINE_DISPLAY_DEFAULTS: readonly ManagedKey[] = [
  { key: "show_reasoning", value: false, policy: "always" },
  { key: "tool_progress", value: "off", policy: "always" },
  { key: "interim_assistant_messages", value: false, policy: "always" },
  { key: "streaming", value: false, policy: "always" },
  { key: "long_running_notifications", value: false, policy: "always" },
  { key: "busy_ack_detail", value: false, policy: "always" },
];

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * `parent[key]` as a mapping (absent or null is an empty one), or why it cannot be written: not a plain
 * mapping, or it holds a YAML merge key (`<<`), which Hermes's PyYAML merges and this parser does not.
 */
function section(parent: Record<string, unknown>, key: string, path: string): Record<string, unknown> | string {
  const value = parent[key] ?? {};
  if (!isMapping(value)) return `${path} is not a mapping`;
  if ("<<" in value) return `YAML merge key "<<" under ${path}; set it by hand if wanted`;
  return value;
}

/** True when the deprecated `display.tool_progress_overrides` map holds a non-null entry for `platform`. */
function legacyToolProgressSet(display: Record<string, unknown>, platform: string): boolean {
  // Hermes still honours the deprecated per-platform map as a tool_progress fallback.
  const legacy = display.tool_progress_overrides;
  return isMapping(legacy) && legacy[platform] !== undefined && legacy[platform] !== null;
}

/**
 * Settle `keys` on `block` by their policies. Returns the next block (existing keys keep their place: a
 * spread), the `key=value` entries written and the keys kept as set by hand.
 */
function settle(
  block: Record<string, unknown>,
  keys: readonly ManagedKey[],
  legacyToolProgress: boolean,
): { next: Record<string, unknown>; written: string[]; kept: string[] } {
  const next = { ...block };
  const written: string[] = [];
  const kept: string[] = [];
  for (const { key, value, policy, hermesDefaults } of keys) {
    const current = block[key];
    if (current === value) continue;
    const unset = current === undefined || current === null || (hermesDefaults ?? []).includes(current);
    const handSet = !unset || (key === "tool_progress" && legacyToolProgress);
    if (policy === "unset" && handSet) {
      kept.push(key);
      continue;
    }
    next[key] = value;
    written.push(`${key}=${value}`);
  }
  return { next, written, kept };
}

/**
 * True when `AV_DISPLAY_DEFAULTS` is an "off" spelling (process environment first, then `.env`).
 * Read by both steps here and by `configureVillageMenu` (av_display.ts; ov#374 review-b N4). A read that
 * fails is not off; its warning ends with `fallback`, what the caller does instead.
 */
export function overrideOff(fallback = "applying the Telegram display settings"): boolean {
  let raw: string | undefined;
  try {
    raw = envOrDotenv(DISPLAY_DEFAULTS_ENV);
  } catch {
    console.log(`→ warning: could not read ${DISPLAY_DEFAULTS_ENV} from $HERMES_HOME/.env; ${fallback}`);
    return false;
  }
  return DISABLED_VALUES.has((raw ?? "").trim().toLowerCase());
}

/**
 * Apply the Telegram display settings above to `$HERMES_HOME/config.yaml`.
 * Returns the keys it wrote (empty when it changed nothing or was switched off).
 */
export function configureTelegramDisplay(): string[] {
  if (overrideOff()) {
    console.log(`→ telegram display: left untouched (${DISPLAY_DEFAULTS_ENV} is off)`);
    return [];
  }
  const doc: unknown = readConfig();
  const skip = (why: string): string[] => {
    console.log(`→ warning: ${why}; left the Telegram display settings unset`);
    return [];
  };
  if (!isMapping(doc)) return skip("the top level of config.yaml is not a mapping");

  // Each level may be absent or null (treated as empty); anything else must be a plain mapping.
  const display = section(doc, "display", "display");
  if (typeof display === "string") return skip(display);
  const platforms = section(display, "platforms", "display.platforms");
  if (typeof platforms === "string") return skip(platforms);
  const telegram = section(platforms, "telegram", "display.platforms.telegram");
  if (typeof telegram === "string") return skip(telegram);

  const legacyToolProgress = legacyToolProgressSet(display, "telegram");
  const tg = settle(telegram, TELEGRAM_DISPLAY_DEFAULTS, legacyToolProgress);
  const level = settle(display, DISPLAY_LEVEL_DEFAULTS, legacyToolProgress);
  const nextTelegram = tg.next;
  const telegramChanged = tg.written.length > 0;
  const nextDisplay = level.next;
  const written = [...tg.written, ...level.written];
  const kept = [...tg.kept, ...level.kept];

  const keptNote = kept.length ? ` (kept as set by hand: ${kept.join(", ")})` : "";
  if (written.length === 0) {
    console.log(`→ telegram display settings already in place${keptNote}`);
    return [];
  }
  // Existing keys keep their place (a spread); a new `platforms` lands before a new gate key.
  const out: Record<string, unknown> = { ...display };
  if (telegramChanged) out.platforms = { ...platforms, telegram: nextTelegram };
  for (const { key } of DISPLAY_LEVEL_DEFAULTS) out[key] = nextDisplay[key];
  doc.display = out;
  writeConfig(doc);
  console.log(`→ telegram display: ${written.join(", ")}${keptNote}`);
  return written.map((entry) => entry.slice(0, entry.indexOf("=")));
}

/**
 * Apply the relay display settings (`RELAY_DISPLAY_DEFAULTS`, the web chat's) to `$HERMES_HOME/config.yaml`,
 * under `display.platforms.relay` only. Run after `configureTelegramDisplay`, on every box: it reads and writes
 * no Telegram key, so the Telegram step's writes, log lines and return value are what they are without it.
 * Same switch and guards: `AV_DISPLAY_DEFAULTS` off leaves the file untouched; a level that is not a mapping
 * or holds a merge key leaves it alone with a warning. Writes nothing at the top-level `streaming` section.
 * Returns the keys it wrote (empty when it changed nothing or was switched off).
 */
export function configureRelayDisplay(): string[] {
  if (overrideOff("applying the relay display settings")) {
    console.log(`→ relay display: left untouched (${DISPLAY_DEFAULTS_ENV} is off)`);
    return [];
  }
  const doc: unknown = readConfig();
  const skip = (why: string): string[] => {
    console.log(`→ warning: ${why}; left the relay display settings unset`);
    return [];
  };
  if (!isMapping(doc)) return skip("the top level of config.yaml is not a mapping");
  const display = section(doc, "display", "display");
  if (typeof display === "string") return skip(display);
  const platforms = section(display, "platforms", "display.platforms");
  if (typeof platforms === "string") return skip(platforms);
  const relay = section(platforms, "relay", "display.platforms.relay");
  if (typeof relay === "string") return skip(relay);

  const { next, written, kept } = settle(relay, RELAY_DISPLAY_DEFAULTS, legacyToolProgressSet(display, "relay"));
  const keptNote = kept.length ? ` (kept as set by hand: ${kept.join(", ")})` : "";
  if (written.length === 0) {
    console.log(`→ relay display settings already in place${keptNote}`);
    return [];
  }
  // Existing keys keep their place (a spread); a new `relay` lands after the other platforms.
  doc.display = { ...display, platforms: { ...platforms, relay: next } };
  writeConfig(doc);
  console.log(`→ relay display: ${written.join(", ")}${keptNote}`);
  return written.map((entry) => entry.slice(0, entry.indexOf("=")));
}

/**
 * Apply `LINE_DISPLAY_DEFAULTS` under `display.platforms.line`, only on a box whose relay fronts LINE chats
 * (`relayFrontsLine(env)`, the install's process environment). Off: nothing is read, written or printed. Same switch
 * and guards as the relay step: `AV_DISPLAY_DEFAULTS` off leaves the file untouched; a level that is not a mapping or
 * holds a merge key leaves it alone with a warning. Touches no other block, the web chat's included.
 * Returns the keys it wrote (empty when it changed nothing, was switched off, or LINE is off).
 */
export function configureLineDisplay(env: NodeJS.ProcessEnv = process.env): string[] {
  if (!relayFrontsLine(env)) return [];
  if (overrideOff("applying the LINE display settings")) {
    console.log(`→ LINE display: left untouched (${DISPLAY_DEFAULTS_ENV} is off)`);
    return [];
  }
  const doc: unknown = readConfig();
  const skip = (why: string): string[] => {
    console.log(`→ warning: ${why}; left the LINE display settings unset`);
    return [];
  };
  if (!isMapping(doc)) return skip("the top level of config.yaml is not a mapping");
  const display = section(doc, "display", "display");
  if (typeof display === "string") return skip(display);
  const platforms = section(display, "platforms", "display.platforms");
  if (typeof platforms === "string") return skip(platforms);
  const line = section(platforms, "line", "display.platforms.line");
  if (typeof line === "string") return skip(line);

  const { next, written } = settle(line, LINE_DISPLAY_DEFAULTS, false);
  if (written.length === 0) {
    console.log("→ LINE display settings already in place");
    return [];
  }
  doc.display = { ...display, platforms: { ...platforms, line: next } };
  writeConfig(doc);
  console.log(`→ LINE display: ${written.join(", ")}`);
  return written.map((entry) => entry.slice(0, entry.indexOf("=")));
}
