/**
 * Where a box lives: its community's name and the agent's default name, as the installer was told them
 * (`--community-name`, `--agent-name`), and whether its community has the EdgeOS features.
 *
 * The installer checks each name (`nameProblem`) and records it in `$HERMES_HOME/av-events/install-status.json` as
 * `community_name` / `agent_name`, written afresh on every install, so an install without the flag leaves the field
 * out. Every reader here goes through the same check again: a missing, unreadable or invalid value is today's
 * words, "Agent Village" and "Edge". The name ends up in the agent's instructions and in a message to the resident,
 * so it is treated as hostile text even though an operator sets it: no markup, no link, no line break.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { edgeosCredential } from "../../edgeos/scripts/events";

export const DEFAULT_COMMUNITY_NAME = "Agent Village";
export const DEFAULT_AGENT_NAME = "Edge";
/**
 * What the platform itself is called, where a text means the platform and not the community: "Agent Village" on a box
 * with the default community's name, "Convene" on a box whose community has a name of its own (platformName). Neither
 * is ever a community's name. The Python twin: plugins/av-events/_box_names.py.
 */
export const DEFAULT_PLATFORM_NAME = "Agent Village";
export const OWN_COMMUNITY_PLATFORM_NAME = "Convene";
/** Characters (code points) a name has at most, after its outer spaces are trimmed. */
export const NAME_MAX = 60;
/** The installer's status file, relative to `$HERMES_HOME` (install/install_status.ts installStatusPath). */
export const INSTALL_STATUS_FILE = join("av-events", "install-status.json");

/**
 * The first character a letter or a number of any script (FIRST); then letters, marks and numbers of any script, the
 * space, and five punctuation marks: hyphen, apostrophe (straight or curly), period, middle dot, ampersand (ALLOWED).
 * Nothing else: no markup (`* _ [ ] ( ) < > \` # |`), no path or link (`\ / :`), no quote or template (`" $ { }`), no
 * control character or line break.
 *
 * FIRST and ALLOWED, the 60-character bound, the refusal of outer whitespace and of a doubled space must stay
 * character for character the same as the control plane's installer-names rule (control-plane/src/installer-names.js
 * FIRST, ALLOWED, validName): a name it boots with and passes as `--community-name=<value>` must install here.
 * tests/box_names.test.ts holds both sides to one vector list.
 */
const FIRST = /^[\p{L}\p{N}]/u;
const ALLOWED = /^[\p{L}\p{M}\p{N} \-'’.·&]+$/u;

export type NameProblem =
  "not_text" | "outer_space" | "empty" | "too_long" | "first_character" | "character" | "double_space";

/** The name with its outer spaces (U+0020 only) trimmed. */
export function trimName(raw: string): string {
  return raw.replace(/^ +| +$/g, "");
}

/**
 * Why `name` is not a name a box may be given, or null when it is: the control plane's validName, exactly (a value
 * with outer whitespace is refused here; the installer trims outer spaces before it asks, trimName). Pure.
 */
export function nameProblem(name: unknown): NameProblem | null {
  if (typeof name !== "string") return "not_text";
  if (name !== name.trim()) return "outer_space";
  const length = [...name].length;
  if (length === 0) return "empty";
  if (length > NAME_MAX) return "too_long";
  // A letter or a number first (any script): never punctuation, a mark or a space, so no value reads as a switch.
  if (!FIRST.test(name)) return "first_character";
  if (!ALLOWED.test(name)) return "character";
  if (name.includes("  ")) return "double_space";
  return null;
}

/**
 * Whether the last install staged this box without Telegram: `no_telegram` exactly `true` in the install status file,
 * which the installer writes only for `--no-telegram` on a box with no bot token and leaves out on every other install.
 * A missing or unreadable file, or any other value: false (today's words). Never throws.
 *
 * The welcome reads this mark and not the bot token: it runs as a terminal subprocess, whose environment never holds
 * the token, so a token given to the gateway's own environment alone would read there as none.
 */
export function stagedWithoutTelegram(home: string): boolean {
  try {
    const parsed = JSON.parse(readFileSync(join(home, INSTALL_STATUS_FILE), "utf8")) as unknown;
    return !!parsed && typeof parsed === "object" && !Array.isArray(parsed) && (parsed as Record<string, unknown>).no_telegram === true;
  } catch {
    return false;
  }
}

/** The installer's status file. Throws: no file (ENOENT), unreadable, or not a JSON object. */
function readStatus(home: string): Record<string, unknown> {
  const parsed = JSON.parse(readFileSync(join(home, INSTALL_STATUS_FILE), "utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
  return parsed as Record<string, unknown>;
}

const cleanName = (v: unknown): string | null => (typeof v === "string" && nameProblem(v) === null && trimName(v) === v ? v : null);

/** The names the last install recorded, each only when it is a string that passes the check unchanged. Never throws. */
export function recordedNames(home: string): { community: string | null; agent: string | null } {
  let status: Record<string, unknown> = {};
  try {
    status = readStatus(home);
  } catch {
    // missing or unreadable: today's words
  }
  return { community: cleanName(status.community_name), agent: cleanName(status.agent_name) };
}

/**
 * The shared skills the last install left out because this box's own community does not have what they need
 * (`skills_left_out`, install/community_skills.ts). No field, no file or a list that is not names: none. Never throws.
 */
export function skillsLeftOut(home: string): ReadonlySet<string> {
  try {
    const names = readStatus(home).skills_left_out;
    return new Set(Array.isArray(names) && names.every((name) => typeof name === "string") ? (names as string[]) : []);
  } catch {
    return new Set();
  }
}

/**
 * True when the status file is there and does not say whose box this is: it cannot be read, is not a JSON object, or
 * holds a community name the check refuses. No file, or one with no community name, is the default community's box:
 * false. For a reader that must not take the first for the second. Never throws (_box_names.py community_unknown).
 */
export function communityUnknown(home: string): boolean {
  try {
    const status = readStatus(home);
    return "community_name" in status && cleanName(status.community_name) === null;
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code !== "ENOENT";
  }
}

/** The community's name for this box: the recorded one, else "Agent Village". Never throws. */
export function communityName(home: string): string {
  return recordedNames(home).community ?? DEFAULT_COMMUNITY_NAME;
}

/**
 * The platform's name for this box, decided from its community's name alone: "Agent Village" when that is the default
 * (no name recorded, a refused one, or the default's own), else "Convene". Never throws.
 */
export function platformName(home: string): string {
  return communityName(home) === DEFAULT_COMMUNITY_NAME ? DEFAULT_PLATFORM_NAME : OWN_COMMUNITY_PLATFORM_NAME;
}

/**
 * `text`, one of this repository's own sentences, with the platform called `name` ("Agent Village" or "AgentVillage" in
 * the shipped words). For the default name: `text` unchanged. Never for a text that came from anywhere else.
 */
export function platformWords(text: string, name: string): string {
  return name === DEFAULT_PLATFORM_NAME ? text : text.replace(/\bAgent ?Village\b/g, () => name);
}

/** The agent's default name for this box (the resident's nickname for it still wins): the recorded one, else "Edge". */
export function defaultAgentName(home: string): string {
  return recordedNames(home).agent ?? DEFAULT_AGENT_NAME;
}

/**
 * True when the box's community has no EdgeOS features: the EdgeOS skill's one shared check
 * (skills/edgeos/scripts/events.ts edgeosCredential) answers locally, that is `AV_COMMUNITY_FEATURES_OFF` is exactly
 * "1" and the box holds no EdgeOS key (the environment when set and not blank, else `$HERMES_HOME/.env`). A configured
 * key wins. Never throws.
 */
export function communityFeaturesOff(home: string, env: Record<string, string | undefined> = process.env): boolean {
  try {
    return !edgeosCredential({ ...env, HERMES_HOME: home }).ok;
  } catch {
    return false;
  }
}

/**
 * Hermes's switch for the Telegram platform: the gateway runs Telegram only with a bot token here. The same name as
 * plugins/av-events/_core.py TELEGRAM_TOKEN_ENV.
 */
export const TELEGRAM_TOKEN_ENV = "TELEGRAM_BOT_TOKEN";

/** Python's `str.strip()` with no argument: the characters `str.isspace()` is true for, at either end. */
const PY_OUTER_SPACE = /^[\t\n\v\f\r\x1c-\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t\n\v\f\r\x1c-\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g;
const pyStrip = (text: string): string => text.replace(PY_OUTER_SPACE, "");

/**
 * The value of `name` in `$HERMES_HOME/.env` as av-events reads it (plugins/av-events/_core.py `_read_dotenv`): UTF-8
 * with an optional byte order mark, lines split at `\n`, `\r\n` or `\r`, each stripped; a blank line, a `#` line or a
 * line with no `=` skipped; the name before the first `=` stripped, the value after it stripped and then cleared of
 * `'` and `"` at both ends; the last line naming it wins; then stripped once more (`env`). A file that cannot be opened
 * or read: "". A line that is not UTF-8 is passed over, a `#` line aside; null when that line is the last one naming
 * `name`, or when its own name cannot be read, so it may be.
 */
function dotenvValueAsAvEvents(home: string, name: string): string | null {
  let bytes: Buffer;
  try {
    bytes = readFileSync(join(home, ".env"));
  } catch {
    return "";
  }
  // Lines are cut as single bytes and decoded one by one.
  const decode = (line: string): string | null => {
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.from(line, "latin1"));
    } catch {
      return null;
    }
  };
  let value: string | null = "";
  let unnamed = false;
  for (const raw of bytes.toString("latin1").replace(/^\xef\xbb\xbf/, "").split(/\r\n|\r|\n/)) {
    const read = decode(raw);
    if (read === null) {
      if (/^[ \t\v\f]*#/.test(raw)) continue;
      const unread = decode(raw.split("=")[0]!);
      if (unread === null) unnamed = true;
      else if (pyStrip(unread) === name) value = null;
      continue;
    }
    const line = pyStrip(read);
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const at = line.indexOf("=");
    if (pyStrip(line.slice(0, at)) === name) value = pyStrip(line.slice(at + 1)).replace(/^['"]+|['"]+$/g, "");
  }
  return unnamed || value === null ? null : pyStrip(value);
}

/**
 * True when this box offers Telegram: the TypeScript twin of av-events' one read (plugins/av-events/_core.py
 * `telegram_offered`), the same variable read the same way. A non-empty `TELEGRAM_BOT_TOKEN`: the process environment
 * when the name is there at all (blank there is no token and is not looked past), else `$HERMES_HOME/.env`. Only its
 * presence is used: the value is never returned, kept or logged. Any failure, or a line of that file that may be the
 * token's and cannot be read: true (a box keeps today's words). Never throws.
 * install/tests/telegram_offered_python.test.ts holds the two reads to one vector list.
 */
export function telegramOffered(home: string, env: Record<string, string | undefined> = process.env): boolean {
  try {
    const raw = env[TELEGRAM_TOKEN_ENV];
    return (raw !== undefined ? pyStrip(raw) : dotenvValueAsAvEvents(home, TELEGRAM_TOKEN_ENV)) !== "";
  } catch {
    return true;
  }
}
