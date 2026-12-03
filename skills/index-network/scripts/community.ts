/**
 * The community this box serves: its zone, from `AV_COMMUNITY_TIMEZONE`.
 *
 * The control plane sets it per community; a box without it is an Edge City
 * India box and reads Asia/Kolkata exactly as before. It is the zone every
 * schedule, day boundary and delivery window this overlay installs is
 * wall-clock time in. It is not a gate: the post-village end date stays fixed
 * in post-village-policy.ts, and a new community's covered jobs are allowed
 * by the operator's policy file (`bun install/post_village_policy.ts set`).
 *
 * Where it is read, in Hermes's order: `$HERMES_HOME/.env` first (Hermes
 * loads that file into every hermes process with override, so the gateway,
 * its plugins and the cron scripts it starts see it there), else the process
 * environment (a command the control plane runs with its own environment,
 * such as install/jobs.ts). The `.env` file is read only when HERMES_HOME is set.
 *
 * This is the community's zone, not the resident's: `HERMES_TIMEZONE` is the
 * zone the agent tells the time in, and a resident may pick their own.
 *
 * The six Python copies of `community_zone()` (av-elicit, av-godconst,
 * av-events/_outcome_ask.py, village-bridge/_forkicks_grant.py, av-rate and
 * memory_signal_gate.py) apply the same rule; tests/community-zone-vectors.json
 * holds the cases both languages are tested against.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const COMMUNITY_TIMEZONE_VAR = "AV_COMMUNITY_TIMEZONE";
export const DEFAULT_COMMUNITY_TIMEZONE = "Asia/Kolkata";
/** An `Area/Location` IANA name. Offsets, abbreviations (`UTC`, `EST`) and one-word links are refused. */
export const COMMUNITY_ZONE_SHAPE = /^[A-Z][A-Za-z0-9_+-]*(?:\/[A-Z][A-Za-z0-9_+-]*){1,2}$/;

/** The value as set, `.env` first as Hermes loads it; undefined when neither sets it. */
export function communityTimeZoneRaw(env: Record<string, string | undefined> = process.env): string | undefined {
  const home = env.HERMES_HOME?.trim();
  if (home) {
    try {
      let found: string | undefined;
      for (const line of readFileSync(join(home, ".env"), "utf8").split("\n")) {
        const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
        if (match && match[1] === COMMUNITY_TIMEZONE_VAR) found = match[2]!.trim().replace(/^["']|["']$/g, "");
      }
      if (found !== undefined) return found;
    } catch {
      // no .env, or unreadable: the process environment
    }
  }
  return env[COMMUNITY_TIMEZONE_VAR];
}

/**
 * The community's zone: the value when it has COMMUNITY_ZONE_SHAPE and the
 * runtime knows it in exactly that spelling; else Asia/Kolkata. Hermes's
 * zoneinfo must resolve the same name (install/jobs.ts isHermesZoneName).
 */
export function communityTimeZone(env: Record<string, string | undefined> = process.env): string {
  const name = communityTimeZoneRaw(env)?.trim();
  if (!name || name.length > 64 || !COMMUNITY_ZONE_SHAPE.test(name)) return DEFAULT_COMMUNITY_TIMEZONE;
  try {
    const resolved = new Intl.DateTimeFormat("en-US", { timeZone: name }).resolvedOptions().timeZone;
    return resolved !== name && resolved.toLowerCase() === name.toLowerCase() ? DEFAULT_COMMUNITY_TIMEZONE : name;
  } catch {
    return DEFAULT_COMMUNITY_TIMEZONE;
  }
}

/** The value when one is set but refused (configureVillageTimezone warns with it), else null. */
export function refusedCommunityTimeZone(env: Record<string, string | undefined> = process.env): string | null {
  const raw = communityTimeZoneRaw(env)?.trim();
  if (!raw) return null;
  return communityTimeZone(env) === raw ? null : raw.slice(0, 80);
}
