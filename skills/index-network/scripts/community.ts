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
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync } from "node:fs";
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

/**
 * COMMUNITY AUDIENCE (v3 O2a; hosting spec v8 8.0 item 10): where this box's
 * resident's shared lines go, as the control plane's community record names
 * it: an audience id (agentvillage.visibility/1) and its sharing label. A v3
 * box image's root supervisor writes the file from the host env before Hermes
 * starts (box-image/supervisor.py write_community), root-owned, so the agent
 * cannot change it the way it can change `.env`; it is read from nowhere
 * else. No file (every Railway box): Edge City India 2026, as before. A file
 * that is there but is not root's regular file, is writable by anyone else,
 * or is not exactly `{"version": 1, "audience_id", "share_label"}` with both
 * well formed: null, and nothing counts as shared (fail closed). Read on every
 * call. The Python copies of community_audience() (the USER.md gate block of
 * village-memory and av-events, memory_signal_gate.py) apply the same rule;
 * tests/community-audience-vectors.json holds the cases.
 */
export const COMMUNITY_FILE = "/opt/av-box/community.json";
export interface CommunityAudience {
  readonly audienceId: string;
  readonly shareLabel: string;
}
export const DEFAULT_AUDIENCE: CommunityAudience = Object.freeze({
  audienceId: "agentvillage/edgecityindia2026",
  shareLabel: "Edge City India 2026",
});
const AUDIENCE_ID_SHAPE = /^agentvillage\/[a-z0-9]{1,63}$/;
/** Starts with a capital or a digit, so no marker word (`you`, `setup`, `gift ...`) can be a label. */
const SHARE_LABEL_SHAPE = /^[A-Z0-9](?:[A-Za-z0-9 .-]{0,62}[A-Za-z0-9])?$/;
let communityFile = COMMUNITY_FILE;
let communityFileOwner = 0;

/** Tests only: read a file of the test's own, owned by `owner`; no arguments restores the real one. */
export function useCommunityFileForTests(path: string = COMMUNITY_FILE, owner = 0): void {
  communityFile = path;
  communityFileOwner = owner;
}

/** This box's community audience, read now; null when the file is there but unusable. */
export function communityAudience(): CommunityAudience | null {
  let fd: number;
  try {
    fd = openSync(communityFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === "ENOENT" ? DEFAULT_AUDIENCE : null;
  }
  let record: unknown;
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== communityFileOwner || (st.mode & 0o022) !== 0 || st.size > 4096) return null;
    const buf = Buffer.alloc(4097);
    const n = readSync(fd, buf, 0, buf.length, 0);
    // A byte order mark is kept, so JSON.parse refuses it as Python's json does.
    record = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf.subarray(0, n)));
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
  if (record === null || typeof record !== "object" || Array.isArray(record)) return null;
  const keys = Object.keys(record);
  if (keys.length !== 3 || !["version", "audience_id", "share_label"].every((key) => keys.includes(key))) return null;
  const { version, audience_id: id, share_label: label } = record as Record<string, unknown>;
  if (version !== 1 || typeof id !== "string" || typeof label !== "string") return null;
  if (!AUDIENCE_ID_SHAPE.test(id) || id === "agentvillage/private") return null;
  if (!SHARE_LABEL_SHAPE.test(label) || label.toLowerCase() === "private") return null;
  if (id === DEFAULT_AUDIENCE.audienceId && label === DEFAULT_AUDIENCE.shareLabel) return DEFAULT_AUDIENCE;
  return Object.freeze({ audienceId: id, shareLabel: label });
}
