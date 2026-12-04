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

export function relayOnly(env: NodeJS.ProcessEnv = process.env, home: string = hermesHome()): boolean {
  if (!env.GATEWAY_RELAY_URL?.trim() || env[ALLOW_DIRECT_ENV]?.trim()) return false;
  return dotenvLeavesUnset(ALLOW_DIRECT_ENV, home);
}

export function archivePushOn(env: NodeJS.ProcessEnv = process.env, home: string = hermesHome()): boolean {
  return TRUTHY.has((env[ARCHIVE_PUSH_ENV] ?? "").trim().toLowerCase()) && relayOnly(env, home);
}
