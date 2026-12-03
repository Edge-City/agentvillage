/**
 * The archive pusher's switch (Discord spec v2.2 slice 7 item 7.6: "the pusher is in the relay-only option only").
 * Slice 4's overlay relay-only option is not on main (overlay main ab6962ae: the box image passes the relay names to
 * Hermes, and nothing in the overlay reads them), so the pusher has a switch of its own, off by default:
 *
 *   AV_ARCHIVE_PUSH   on only for a TRUTHY word (1, true, yes, on), read from the PROCESS environment only: the
 *                     control plane's create env, as the exec that runs `sleep.ts wake` receives it. Never from
 *                     `$HERMES_HOME/.env`, which the agent can write.
 *   relay-only        GATEWAY_RELAY_URL set and GATEWAY_RELAY_ALLOW_DIRECT_PLATFORMS unset or empty (a Mox box is
 *                     relay-only: the Mox Fly path spec 2.5; the control plane never sets the second name).
 *
 * Both, or nothing changes: `sleep.ts wake` prints and does exactly what it did before, and no pusher runs. The
 * pusher's own files are in the overlay checkout and the installer writes nothing for it, so with the switch off the
 * install's output is today's.
 */
import { TRUTHY } from "./sleep_switch";

export const ARCHIVE_PUSH_ENV = "AV_ARCHIVE_PUSH";

export function relayOnly(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.GATEWAY_RELAY_URL?.trim()) && !env.GATEWAY_RELAY_ALLOW_DIRECT_PLATFORMS?.trim();
}

export function archivePushOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return TRUTHY.has((env[ARCHIVE_PUSH_ENV] ?? "").trim().toLowerCase()) && relayOnly(env);
}
