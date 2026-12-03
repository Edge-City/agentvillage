#!/usr/bin/env bun
/** Explicit operator entry point. It edits policy only; it never creates, resumes or runs a job. */
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { acquireStateLock } from "../skills/index-network/scripts/state-lock";
import { isPostVillageKey, parsePostVillagePolicy, POST_VILLAGE_KEYS, postVillageAllowed, postVillageImagePolicyPresent, postVillagePolicyPath, readPostVillagePolicy, type PostVillageKey } from "../skills/index-network/scripts/post-village-policy";

/**
 * Turn one key on or off in the home policy file. Refused (`managed-by-image`, nothing written) when the box image's
 * root-owned policy file exists, whatever its state: that file is then the only policy, and the home file is not read.
 */
export async function setPostVillageOptIn(home: string, key: PostVillageKey, enabled: boolean): Promise<void> {
  if (!isPostVillageKey(key) || typeof enabled !== "boolean") throw new Error("invalid-arguments");
  if (postVillageImagePolicyPresent()) throw new Error("managed-by-image");
  const dir = join(home, "av-events");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (lstatSync(dir).isSymbolicLink()) throw new Error("policy-invalid");
  const path = postVillagePolicyPath(home);
  const lock = await acquireStateLock(path);
  let temp: string | undefined;
  try {
    const previous = readPostVillagePolicy(home);
    if (previous.status === "invalid") throw new Error("policy-invalid");
    const keys = new Set(previous.status === "ok" ? previous.policy.enabled : []);
    if (enabled) keys.add(key); else keys.delete(key);
    const body = JSON.stringify({ version: 1, enabled: POST_VILLAGE_KEYS.filter((job) => keys.has(job)) }) + "\n";
    parsePostVillagePolicy(body);
    temp = path + ".tmp-" + randomBytes(12).toString("hex");
    const fd = openSync(temp, "wx", 0o600);
    try { writeFileSync(fd, body); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temp, path);
    temp = undefined;
  } finally {
    if (temp) { try { unlinkSync(temp); } catch { /* publication failed; preserve prior policy */ } }
    lock.release();
  }
}

/**
 * A new community's opt-ins (docs/sleep-mode.md, "Which jobs a new community runs"): the keys
 * `recipe --community <name>` turns on, each as `set --job <key> --enabled true` does. It turns nothing
 * off, so an opt-in made since (a ZZZ one through the mini-apps) stays. Mox, Carter's rulings of 3 Dec
 * 2026: the brief, the negotiation summary and the pending alert on, the drops and the evening job off,
 * welcome seeds for new residents on. Edge City India has none: its boxes keep the policy they have.
 */
export const COMMUNITY_RECIPES: Readonly<Record<string, readonly PostVillageKey[]>> = Object.freeze({
  mox: Object.freeze(["daily_digest", "negotiation_summary", "pending_alert", "welcome_seed"] as PostVillageKey[]),
});

/** Turn on every key of `community`'s recipe; the keys it turned on. Throws `unknown-community` before any write. */
export async function applyCommunityRecipe(home: string, community: string): Promise<readonly PostVillageKey[]> {
  if (!Object.hasOwn(COMMUNITY_RECIPES, community)) throw new Error("unknown-community");
  const keys = COMMUNITY_RECIPES[community]!;
  for (const key of keys) await setPostVillageOptIn(home, key, true);
  return keys;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const [command, ...args] = argv;
  const fields = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    if (!["--home", "--job", "--enabled", "--community"].includes(args[i]!) || fields.has(args[i]!) || !args[i + 1]) return 2;
    fields.set(args[i]!, args[i + 1]!);
  }
  const home = fields.get("--home");
  if (!home || (command !== "status" && command !== "set" && command !== "recipe")) return 2;
  if (command !== "recipe" && fields.has("--community")) return 2;
  try {
    if (command === "set") {
      const key = fields.get("--job");
      const enabled = fields.get("--enabled");
      if (!isPostVillageKey(key) || !["true", "false"].includes(enabled ?? "")) return 2;
      await setPostVillageOptIn(home, key, enabled === "true");
    } else if (command === "recipe") {
      const community = fields.get("--community");
      if (!community || !Object.hasOwn(COMMUNITY_RECIPES, community) || fields.has("--job") || fields.has("--enabled")) return 2;
      await applyCommunityRecipe(home, community);
    } else if (fields.has("--job") || fields.has("--enabled")) return 2;
    const read = readPostVillagePolicy(home);
    // With the image's file present the line says so (`source`); without it the line is as before, byte for byte.
    console.log(JSON.stringify({ policy: read.status, ...(read.source === "image" ? { source: "image" } : {}), jobs: POST_VILLAGE_KEYS.map((key) => ({ key, allowed: postVillageAllowed(home, key), reason: postVillageAllowed(home, key) ? "policy-allows-existing-gates-still-required" : "post-village-disabled" })) }));
    return read.status === "invalid" ? 2 : 0;
  } catch (error) {
    console.error(error instanceof Error && error.message === "managed-by-image" ? "post-village-policy: managed-by-image" : "post-village-policy: update-failed");
    return 2;
  }
}
if (import.meta.main) process.exitCode = await main();
