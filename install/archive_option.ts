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
 *                     any value in either place is refused.
 *
 * Both, or nothing changes: `sleep.ts wake` prints and does exactly what it did before, and no pusher runs. The
 * pusher's own files are in the overlay checkout and the installer writes nothing for it, so with the switch off the
 * install's output is today's.
 */
import { hermesHome } from "./paths";
import { dotenvFileValue, TRUTHY } from "./sleep_switch";

export const ARCHIVE_PUSH_ENV = "AV_ARCHIVE_PUSH";

export const ALLOW_DIRECT_ENV = "GATEWAY_RELAY_ALLOW_DIRECT_PLATFORMS";

export function relayOnly(env: NodeJS.ProcessEnv = process.env, home: string = hermesHome()): boolean {
  if (!env.GATEWAY_RELAY_URL?.trim() || env[ALLOW_DIRECT_ENV]?.trim()) return false;
  let fromFile: string | undefined;
  try {
    fromFile = dotenvFileValue(ALLOW_DIRECT_ENV, home);
  } catch {
    return false; // a .env that cannot be read could say anything: not shown relay-only
  }
  return !fromFile?.trim();
}

export function archivePushOn(env: NodeJS.ProcessEnv = process.env, home: string = hermesHome()): boolean {
  return TRUTHY.has((env[ARCHIVE_PUSH_ENV] ?? "").trim().toLowerCase()) && relayOnly(env, home);
}
