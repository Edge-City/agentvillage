/**
 * The archive pusher's switch (Discord spec v2.2 slice 7 item 7.6: "the pusher is in the relay-only option only").
 * Slice 4's overlay relay-only option is not on main (overlay main ab6962ae: the box image passes the relay names to
 * Hermes, and nothing in the overlay reads them), so the pusher has a switch of its own, off by default:
 *
 *   AV_ARCHIVE_PUSH   on only for a TRUTHY word (1, true, yes, on), read from the PROCESS environment only: the
 *                     control plane's create env, as the exec that runs `sleep.ts wake` receives it. Never from
 *                     `$HERMES_HOME/.env`, which the agent can write.
 *   relay-only        GATEWAY_RELAY_URL set in the process environment, and GATEWAY_RELAY_ALLOW_DIRECT_PLATFORMS
 *                     unset or empty BOTH there and in `$HERMES_HOME/.env` (a Mox box is relay-only: the Mox Fly path
 *                     spec 2.5; the control plane never sets the second name). Hermes loads that `.env` over its
 *                     environment (`load_hermes_dotenv`, override), and the name set truthy there turns direct
 *                     platforms back on (gateway/config_env.py), whose sessions A11 cannot vouch for (review-b S3):
 *                     any value in either place is refused. The `.env` side fails closed (`dotenvLeavesUnset`): this
 *                     is not python-dotenv, so anything but the name's absence or one plain blank line refuses.
 *                     Two more Hermes paths turn direct platforms back on (review-b VERDICT L74480 S1; pinned Hermes
 *                     gateway/config_env.py): GATEWAY_RELAY_URL loaded blank (or another value) from `.env` over the
 *                     environment, and the relay platform disabled in config (`platforms.relay.enabled: false` in
 *                     config.yaml, or a legacy gateway.json). Both fail closed by text, not by a parser: `.env` must
 *                     not name GATEWAY_RELAY_URL at all, and neither config.yaml nor gateway.json may hold the word
 *                     `relay` (any case) or a quoted escape (`\x`, `\u`, `\U`, `\N`, which could spell it).
 *
 * Both, or nothing changes: `sleep.ts wake` prints and does exactly what it did before, and no pusher runs. The
 * pusher's own files are in the overlay checkout and the installer writes nothing for it, so with the switch off the
 * install's output is today's.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { hermesHome } from "./paths";
import { TRUTHY } from "./sleep_switch";

export const ARCHIVE_PUSH_ENV = "AV_ARCHIVE_PUSH";

export const ALLOW_DIRECT_ENV = "GATEWAY_RELAY_ALLOW_DIRECT_PLATFORMS";

/**
 * True only when `$HERMES_HOME/.env` cannot set `name` for Hermes, judged without python-dotenv and so failing
 * closed. Hermes reads the file with python-dotenv, whose keys are literal (unquoted, or single-quoted, with no
 * escapes), so a file that does not contain the name's text cannot set it: true. Otherwise true only when the name
 * occurs exactly once, on a line that is exactly `NAME=` (no `export`, no spaces, no quotes, no comment), and no line of
 * the file holds an unterminated quote (a multi-line quoted value could make that line part of another value, or
 * carry another assignment). A second assignment, a quoted key, a quoted or multi-line value, a comment naming it,
 * or a file that exists but cannot be read: false. No file: true.
 */
export function dotenvLeavesUnset(name: string, home: string): boolean {
  let text: string;
  try {
    text = readFileSync(join(home, ".env"), "utf8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
  if (!text.includes(name)) return true;
  const lines = text.split(/\r\n|\n|\r/);
  const hits = lines.filter((l) => l.includes(name));
  if (hits.length !== 1 || hits[0] !== `${name}=`) return false;
  const balanced = (l: string): boolean => {
    const dq = (l.replace(/\\./g, "").match(/"/g) ?? []).length;
    const sq = (l.match(/'/g) ?? []).length;
    return dq % 2 === 0 && sq % 2 === 0;
  };
  return lines.every(balanced);
}

export const RELAY_URL_ENV = "GATEWAY_RELAY_URL";

/** The config files Hermes reads the relay platform from (gateway/config_loader.py: config.yaml, then gateway.json). */
export const RELAY_CONFIG_FILES = ["config.yaml", "gateway.json"] as const;

/**
 * True only when the file's text cannot be read by anyone as naming `name` (review-b VERDICT L74480 S1): the file is
 * absent, or it exists, reads, and does not contain the text. A file that exists but cannot be read: false.
 */
function fileSilentOn(path: string, test: (text: string) => boolean): boolean {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
  return !test(text);
}

/** `.env` cannot reload GATEWAY_RELAY_URL (blank or another value) over the process environment: the name is absent. */
export const dotenvSilentOnRelayUrl = (home: string): boolean => fileSilentOn(join(home, ".env"), (t) => t.includes(RELAY_URL_ENV));

/**
 * No config file can configure the relay platform (so none can disable it): neither holds the word `relay`, in any case,
 * nor a quoted escape that could spell it. Fails closed: a box's own config never mentions the relay (the relay is
 * the control plane's env stamp).
 */
export const configSilentOnRelay = (home: string): boolean => RELAY_CONFIG_FILES.every((f) => fileSilentOn(join(home, f), (t) => /relay/i.test(t) || /\\[xuUN]/.test(t)));

/**
 * Why the box does not read as relay-only, by code, or null when it does (review-b VERDICT L74573 N1; lead ANSWER
 * L74575). This is a guard against an accident, read from text the agent's own user can change: never proof that every
 * row came through the relay. The proof is the control plane's, before switch-on.
 */
export type RelayOffReason = "relay_url_unset" | "allow_direct_env" | "allow_direct_dotenv" | "relay_url_dotenv" | "relay_in_config";
export function relayOffReason(env: NodeJS.ProcessEnv = process.env, home: string = hermesHome()): RelayOffReason | null {
  if (!env[RELAY_URL_ENV]?.trim()) return "relay_url_unset";
  if (env[ALLOW_DIRECT_ENV]?.trim()) return "allow_direct_env";
  if (!dotenvLeavesUnset(ALLOW_DIRECT_ENV, home)) return "allow_direct_dotenv";
  if (!dotenvSilentOnRelayUrl(home)) return "relay_url_dotenv";
  if (!configSilentOnRelay(home)) return "relay_in_config";
  return null;
}

export function relayOnly(env: NodeJS.ProcessEnv = process.env, home: string = hermesHome()): boolean {
  return relayOffReason(env, home) === null;
}

/** The switch word alone (AV_ARCHIVE_PUSH truthy in the process environment), whatever relay-only reads. */
export const archiveSwitchWordOn = (env: NodeJS.ProcessEnv = process.env): boolean => TRUTHY.has((env[ARCHIVE_PUSH_ENV] ?? "").trim().toLowerCase());

export function archivePushOn(env: NodeJS.ProcessEnv = process.env, home: string = hermesHome()): boolean {
  return TRUTHY.has((env[ARCHIVE_PUSH_ENV] ?? "").trim().toLowerCase()) && relayOnly(env, home);
}
