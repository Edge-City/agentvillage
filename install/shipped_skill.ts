/**
 * Whether a file on a box is a text this repository shipped, so that an install takes away nothing but its own.
 *
 * The answer rests on the file's content alone, never on a record of an earlier install, which can be lost: its sha256
 * is one of SHIPPED_SKILL_TEXTS once what the staging wrote into it is undone, that is the app's address (app_url.ts)
 * and the box's names (box_place.ts STAGED_PHRASES, and PLATFORM_PHRASES on a box of a community of its own). Anything
 * else, an edited copy of ours too, is not ours to remove.
 */
import { createHash } from "node:crypto";

import { DEFAULT_APP_HOST } from "./app_url";
import { type BoxNames, ownCommunity, PLATFORM_PHRASES, STAGED_PHRASES } from "./box_place";
import { DEFAULT_AGENT_NAME, DEFAULT_COMMUNITY_NAME } from "../skills/agent-profile/scripts/box-community";
import { SHIPPED_SKILL_TEXTS } from "./shipped_skill_texts";

type Names = Pick<BoxNames, "community" | "agent">;

/** `text` with each staged phrase of `file` that carries `names` put back to its shipped words. */
function withoutNames(file: string, text: string, names: Names): string {
  const phrases = [...(STAGED_PHRASES[`skills/${file}`] ?? []), ...(ownCommunity(names.community) ? PLATFORM_PHRASES[`skills/${file}`] ?? [] : [])];
  for (const phrase of phrases) {
    text = text.split(phrase.placed(names.community ?? DEFAULT_COMMUNITY_NAME, names.agent ?? DEFAULT_AGENT_NAME)).join(phrase.today);
  }
  return text;
}

/**
 * True when `bytes` are a shipped text of `file` (a path under skills/), as it is or as staged for one of `names`: the
 * names this install was given and the ones the last install recorded. The address is read from the text itself, so a
 * box whose address has changed since is known too.
 */
export function isShippedSkillFile(file: string, bytes: Buffer, names: readonly Names[]): boolean {
  const known = new Set(SHIPPED_SKILL_TEXTS[file] ?? []);
  const is = (text: string | Buffer): boolean => known.has(createHash("sha256").update(text).digest("hex"));
  if (is(bytes)) return true;
  const text = bytes.toString("utf8");
  if (known.size === 0 || !Buffer.from(text, "utf8").equals(bytes)) return false;
  const hosts = new Set([...text.matchAll(/https:\/\/([a-z0-9.-]+(?::\d+)?)/g)].map((m) => m[1]!.replace(/\.$/, "")));
  const texts = [text, ...[...hosts].map((host) => text.split(host).join(DEFAULT_APP_HOST))];
  return texts.some((one) => is(one) || names.some((n) => is(withoutNames(file, one, n))));
}
