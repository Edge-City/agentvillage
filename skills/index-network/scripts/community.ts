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
 * such as install/jobs.ts). The `.env` file is read only when HERMES_HOME is set,
 * and parsed as Hermes parses it (dotenvAssignments below), so an inline
 * comment or a `${VAR}` gives both languages the same value.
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

const PARSE_ERROR = new Error("dotenv");
const DOUBLE_QUOTE_ESCAPES: Record<string, string> = { "\\": "\\", "'": "'", '"': '"', a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };

/**
 * Every `KEY=value` of a dotenv file, in order, as Hermes reads `$HERMES_HOME/.env`
 * (hermes_cli/env_loader.py at v2026.9.24): its line clean-up (`_sanitize_env_lines`:
 * each line but blanks and comments stripped), then python-dotenv 1.2's parser
 * (dotenv/parser.py: `export`, quotes and their escapes, `#` comments, a bad line
 * skipped). A key with no `=` gives null (Hermes leaves that variable as it was).
 * Values are not yet interpolated (dotenvValue).
 */
export function dotenvAssignments(raw: string): [string, string | null][] {
  const text = raw.replace(/^\uFEFF/, "").split(/\r\n|\n|\r/)
    .map((line) => (line.trim() === "" || line.trim().startsWith("#") ? line : line.trim())).join("\n");
  const out: [string, string | null][] = [];
  let pos = 0;
  const read = (re: RegExp): string[] => {
    re.lastIndex = pos;
    const match = re.exec(text);
    if (!match) throw PARSE_ERROR;
    pos = re.lastIndex;
    return match;
  };
  while (pos < text.length) {
    try {
      read(/\s*/y);
      if (pos >= text.length) break;
      read(/(?:export[^\S\r\n]+)?/y);
      const first = text[pos];
      const key = first === "#" ? null : first === "'" ? read(/'([^']+)'/y)[1]! : read(/([^=#\s]+)/y)[1]!;
      read(/[^\S\r\n]*/y);
      let value: string | null = null;
      if (text[pos] === "=") {
        read(/=[^\S\r\n]*/y);
        const quote = text[pos];
        if (quote === "'") value = read(/'((?:\\'|[^'])*)'/y)[1]!.replace(/\\[\\']/g, (escape) => escape[1]!);
        else if (quote === '"') value = read(/"((?:\\"|[^"])*)"/y)[1]!.replace(/\\[\\'"abfnrtv]/g, (escape) => DOUBLE_QUOTE_ESCAPES[escape[1]!]!);
        else if (quote === undefined || quote === "\n" || quote === "\r") value = "";
        else value = read(/([^\r\n]*)/y)[1]!.replace(/\s+#.*/, "").trimEnd();
      }
      read(/(?:[^\S\r\n]*#[^\r\n]*)?/y);
      read(/[^\S\r\n]*(?:\r\n|\n|\r|$)/y);
      if (key !== null) out.push([key, value]);
    } catch {
      read(/[^\r\n]*(?:\r|\n|\r\n)?/y);
    }
  }
  return out;
}

/**
 * The value a dotenv file gives `name`, as Hermes loads it with override: each
 * `${VAR}` / `${VAR:-default}` resolved against the file's earlier lines, then
 * the process environment (python-dotenv's `parse_variables`); undefined when the
 * file does not set it (no line, or a line with no `=`).
 */
export function dotenvValue(raw: string, name: string, env: Record<string, string | undefined>): string | undefined {
  const resolved = new Map<string, string | null>();
  for (const [key, value] of dotenvAssignments(raw)) {
    resolved.set(key, value === null ? null : value.replace(/\$\{([^}:]*)(?::-([^}]*))?\}/g, (_all, ref: string, fallback: string | undefined) => {
      if (resolved.has(ref)) return resolved.get(ref) ?? "";
      const outside = Object.hasOwn(env, ref) ? env[ref] : undefined;
      return outside ?? fallback ?? "";
    }));
  }
  return resolved.get(name) ?? undefined;
}

/** The value as set, `.env` first as Hermes loads it; undefined when neither sets it. */
export function communityTimeZoneRaw(env: Record<string, string | undefined> = process.env): string | undefined {
  const home = env.HERMES_HOME?.trim();
  if (home) {
    try {
      const found = dotenvValue(readFileSync(join(home, ".env"), "utf8"), COMMUNITY_TIMEZONE_VAR, env);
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
