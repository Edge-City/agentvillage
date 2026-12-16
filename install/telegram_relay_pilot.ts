/**
 * The Telegram relay pilot, the box's half: for one agent the control plane holds the bot's real token and the box
 * reaches its own bot only through the control plane's relay (`/approval-relay/pilot`), with a relay token good for
 * that one bot (docs/telegram-relay-pilot.md).
 *
 * The switch is one variable, `TELEGRAM_BOT_API_BASE` (`TELEGRAM_BOT_API_BASE_ENV`): the install's own environment
 * when it is present there (even blank), else `$HERMES_HOME/.env`, as `AV_SLEEP_MODE` is read. Its one accepted value
 * is `https://<control plane host>/approval-relay/pilot` exactly (`pilotBaseFrom`). The control plane sets it, and puts
 * the relay token in the box's existing `TELEGRAM_BOT_TOKEN`, in one step.
 *
 * - Off (unset or empty): nothing here reads or writes a file, except that a Bot API address this module wrote
 *   earlier is taken out again (`configureTelegramRelayPilot`), so switching off restores the file it was.
 * - On: Hermes's `platforms.telegram.extra.base_url` and `base_file_url` point at the relay (`pilotUrls`); every
 *   stored copy of a real bot token is taken out of `$HERMES_HOME/.env` (`removeRealTelegramTokens`); the install
 *   also forces `drop_pending_on_cold_boot: false` and patches Hermes's standalone Telegram sends (install.ts).
 * - Any other value: one warning line naming the variable (never its value), and the Telegram settings, the `.env`
 *   and Hermes are left exactly as they are.
 *
 * Every name the pilot shares with the control plane is one constant here.
 */
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { readConfig, writeConfig } from "./config";
import { hermesHome } from "./paths";
import { dotenvFileValue, dotenvValue } from "./sleep_switch";

/** The switch: the relay's Bot API address for this box. Set by the control plane with the relay token. */
export const TELEGRAM_BOT_API_BASE_ENV = "TELEGRAM_BOT_API_BASE";
/** The box's bot token variable: on a pilot box it holds the relay token, never the real one. */
export const TELEGRAM_BOT_TOKEN_ENV = "TELEGRAM_BOT_TOKEN";
/** The relay's pilot route on the control plane (its `/approval-relay/pilot/bot<token>/<method>` routes). */
export const RELAY_PILOT_PATH = "/approval-relay/pilot";
/**
 * The control plane's host: the only host the switch may name. The same one host the av-events tools pin
 * (plugins/av-events/_pray.py CP_HOSTS); a test holds the two equal.
 */
export const RELAY_PILOT_HOSTS: readonly string[] = ["control-plane-production-606c.up.railway.app"];
/** Hermes's keys under `platforms.telegram.extra` (plugins/platforms/telegram/adapter.py connect). */
export const BASE_URL_KEY = "base_url";
export const BASE_FILE_URL_KEY = "base_file_url";
/** A bot token in the form BotFather issues it: `<bot id>:<secret>`. The relay token never has this form. */
export const REAL_TELEGRAM_TOKEN = /^\d+:[A-Za-z0-9_-]{30,}$/;

export type RelayPilotSwitch = { state: "off" } | { state: "on"; base: string } | { state: "invalid" };

/** `raw` when it is exactly `https://<a RELAY_PILOT_HOSTS host>/approval-relay/pilot`, else null. */
export function pilotBaseFrom(raw: string): string | null {
  for (const host of RELAY_PILOT_HOSTS) {
    if (raw === `https://${host}${RELAY_PILOT_PATH}`) return raw;
  }
  return null;
}

/** Hermes's two Bot API addresses for a pilot base: PTB appends the token to each (`<base>/bot<token>/<method>`). */
export function pilotUrls(base: string): { [BASE_URL_KEY]: string; [BASE_FILE_URL_KEY]: string } {
  return { [BASE_URL_KEY]: `${base}/bot`, [BASE_FILE_URL_KEY]: `${base}/file/bot` };
}

/** Whether `value` is an address `pilotUrls` gives for some accepted base: what switching off takes out. */
function isPilotUrl(value: unknown, key: typeof BASE_URL_KEY | typeof BASE_FILE_URL_KEY): boolean {
  return RELAY_PILOT_HOSTS.some((host) => value === pilotUrls(`https://${host}${RELAY_PILOT_PATH}`)[key]);
}

/** The switch, read as `AV_SLEEP_MODE` is: the environment when the name is present there (even blank), else `.env`. */
export function relayPilotSwitch(env: NodeJS.ProcessEnv = process.env, home: string = hermesHome()): RelayPilotSwitch {
  const raw = env[TELEGRAM_BOT_API_BASE_ENV] !== undefined
    ? env[TELEGRAM_BOT_API_BASE_ENV]
    : dotenvFileValue(TELEGRAM_BOT_API_BASE_ENV, home);
  if (raw === undefined || raw === "") return { state: "off" };
  const base = pilotBaseFrom(raw);
  return base ? { state: "on", base } : { state: "invalid" };
}

/** The line the install prints for the switch (and for the sends patch when it ran). */
export function relayPilotLine(sw: RelayPilotSwitch): string {
  return `agentvillage-install: telegram_relay_pilot=${sw.state}`;
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Hermes's Bot API address for the box's own bot. On: `platforms.telegram.extra.base_url` and `base_file_url` set to
 * `pilotUrls(base)` (every other key kept; a second run changes nothing). Off: those two keys taken out only when
 * they hold an address this module writes (an address set by hand is never touched), and an `extra` left empty by
 * that is taken out too. Invalid: nothing read or written, one warning. The file is left alone, with a warning, when
 * `platforms`, `telegram` or `extra` is not a mapping or holds a YAML merge key (as the other Telegram steps do).
 * Returns whether the address is in place (on), or absent (off).
 */
export function configureTelegramRelayPilot(sw: RelayPilotSwitch): boolean {
  if (sw.state === "invalid") {
    console.log(
      `→ warning: ${TELEGRAM_BOT_API_BASE_ENV} is not https://<control plane host>${RELAY_PILOT_PATH}; `
      + "the Telegram settings are left as they are",
    );
    return false;
  }
  const configPath = join(hermesHome(), "config.yaml");
  if (sw.state === "off" && (!existsSync(configPath) || !readFileSync(configPath, "utf8").includes(RELAY_PILOT_PATH))) {
    return true; // off and nothing of ours there: the file is not parsed, let alone written
  }
  const doc: unknown = readConfig();
  const skip = (why: string): boolean => {
    console.log(`→ warning: ${why}; the Telegram relay address was not ${sw.state === "on" ? "written" : "removed"}`);
    return false;
  };
  if (!isMapping(doc)) return skip("the top level of config.yaml is not a mapping");
  const section = (parent: Record<string, unknown>, key: string, path: string): Record<string, unknown> | string => {
    const value = parent[key] ?? {};
    if (!isMapping(value)) return `${path} is not a mapping`;
    if ("<<" in value) return `YAML merge key "<<" under ${path}`;
    return value;
  };
  const platforms = section(doc, "platforms", "platforms");
  if (typeof platforms === "string") return skip(platforms);
  const telegram = section(platforms, "telegram", "platforms.telegram");
  if (typeof telegram === "string") return skip(telegram);
  const extra = section(telegram, "extra", "platforms.telegram.extra");
  if (typeof extra === "string") return skip(extra);

  if (sw.state === "off") {
    const ours = [BASE_URL_KEY, BASE_FILE_URL_KEY].filter((key) => isPilotUrl(extra[key], key));
    if (ours.length === 0) return true;
    const next = { ...extra };
    for (const key of ours) delete next[key];
    const nextTelegram: Record<string, unknown> = { ...telegram, extra: next };
    if (Object.keys(next).length === 0) delete nextTelegram.extra;
    doc.platforms = { ...platforms, telegram: nextTelegram };
    writeConfig(doc);
    console.log(`→ Telegram relay pilot off: removed platforms.telegram.extra.${ours.join(" and ")}`);
    return true;
  }

  const want = pilotUrls(sw.base);
  // gateway.telegram is merged after platforms.telegram (gateway/config_loader.py merge_platform_sections): an
  // address there would win over this one, so it is named (never edited).
  const gateway = isMapping(doc.gateway) ? doc.gateway : {};
  const later = isMapping(gateway.telegram) ? gateway.telegram : {};
  const laterExtra = isMapping(later.extra) ? later.extra : {};
  for (const key of [BASE_URL_KEY, BASE_FILE_URL_KEY]) {
    if (key in later || key in laterExtra) {
      console.log(`→ warning: gateway.telegram sets ${key}, which Hermes reads over platforms.telegram.extra.${key}; remove it by hand`);
    }
  }
  if (extra[BASE_URL_KEY] === want[BASE_URL_KEY] && extra[BASE_FILE_URL_KEY] === want[BASE_FILE_URL_KEY]) {
    console.log("→ Telegram relay pilot on: the Bot API address is already the relay's");
    return true;
  }
  doc.platforms = { ...platforms, telegram: { ...telegram, extra: { ...extra, ...want } } };
  writeConfig(doc);
  console.log(`→ Telegram relay pilot on: set platforms.telegram.extra.${BASE_URL_KEY} and ${BASE_FILE_URL_KEY} to the relay`);
  return true;
}

const ENV_ASSIGNMENT = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;

/**
 * Switch on only: every line of `$HERMES_HOME/.env` whose value is a bot token of the real form
 * (`REAL_TELEGRAM_TOKEN`, as python-dotenv reads the value) is taken out, whatever its key, so the relay token is the
 * only bot token the file holds. Comments, blank lines and every other line are kept byte for byte; the file keeps
 * its mode and is replaced whole (a temp file beside it, then a rename). Nothing is written when nothing matches.
 * Prints the key names and a count, never a value. Off or invalid: the file is not read. Returns the count removed.
 */
export function removeRealTelegramTokens(sw: RelayPilotSwitch, home: string = hermesHome()): number {
  if (sw.state !== "on") return 0;
  const path = join(home, ".env");
  if (!existsSync(path)) return 0;
  const text = readFileSync(path, "utf8");
  const lines = text.split("\n");
  const removed: string[] = [];
  const kept = lines.filter((line) => {
    const m = ENV_ASSIGNMENT.exec(line.replace(/\r$/, ""));
    if (!m || !REAL_TELEGRAM_TOKEN.test(dotenvValue(m[2] ?? ""))) return true;
    removed.push(m[1]!);
    return false;
  });
  if (removed.length === 0) return 0;
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.av-tmp`);
  try {
    writeFileSync(tmp, kept.join("\n"), { encoding: "utf8", mode: 0o600 });
    chmodSync(tmp, statSync(path).mode & 0o7777);
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
  const names = [...new Set(removed)].sort().join(", ");
  console.log(`→ Telegram relay pilot on: removed ${removed.length} stored bot token(s) of the real form from .env (${names})`);
  return removed.length;
}

/**
 * Switch on only: a warning when the install's own environment still carries a bot token of the real form in
 * `TELEGRAM_BOT_TOKEN` (the host sets that variable; the install cannot change it). Never prints the value.
 */
export function warnRealTokenInEnvironment(sw: RelayPilotSwitch, env: NodeJS.ProcessEnv = process.env): boolean {
  if (sw.state !== "on") return false;
  const value = (env[TELEGRAM_BOT_TOKEN_ENV] ?? "").trim();
  if (!REAL_TELEGRAM_TOKEN.test(value)) return false;
  console.log(
    `→ warning: ${TELEGRAM_BOT_TOKEN_ENV} in this environment is a real bot token, not the relay's; `
    + "the host must set the relay token",
  );
  return true;
}
