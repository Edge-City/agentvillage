import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INDIA_END_MS, POST_VILLAGE_KEYS, postVillageAllowed, postVillagePolicyPath, readPostVillagePolicy } from "../../skills/index-network/scripts/post-village-policy";
import { applyCommunityRecipe, COMMUNITY_RECIPES, main, setPostVillageOptIn } from "../../install/post_village_policy";

// A new community's opt-ins (docs/sleep-mode.md, "Which jobs a new community runs"). Mox: Carter, 3 Dec 2026
// (DECISIONS 1161, 1162): brief, negotiation summary and pending alert on; welcome seeds for new residents yes.

const homes: string[] = [];
function home() { const path = mkdtempSync(join(tmpdir(), "av-test-recipe-")); homes.push(path); return path; }
afterEach(() => { for (const p of homes.splice(0)) rmSync(p, { recursive: true, force: true }); });
const after = new Date(INDIA_END_MS + 86_400_000);
const allowed = (h: string) => POST_VILLAGE_KEYS.filter((key) => postVillageAllowed(h, key, after));
async function quietMain(argv: string[]): Promise<number> {
  const log = console.log, err = console.error;
  console.log = console.error = () => {};
  try { return await main(argv); } finally { console.log = log; console.error = err; }
}

test("the Mox recipe: a Mox box allows the welcome seed with the brief, the negotiation summary and the pending alert, and nothing else", async () => {
  expect(COMMUNITY_RECIPES.mox).toEqual(["daily_digest", "negotiation_summary", "pending_alert", "welcome_seed"]);
  const mox = home();
  expect(await applyCommunityRecipe(mox, "mox")).toEqual(COMMUNITY_RECIPES.mox!);
  expect(postVillageAllowed(mox, "welcome_seed", after)).toBe(true);
  expect(allowed(mox)).toEqual(["daily_digest", "negotiation_summary", "pending_alert", "welcome_seed"]);
  // The drops, the evening job's keys and ZZZ stay off.
  for (const key of ["opportunity_midday", "opportunity_evening", "zzz_pairs", "zzz_event_autonomy", "zzz_owner_repeating"] as const) {
    expect(postVillageAllowed(mox, key, after)).toBe(false);
  }
  // Twice is the same file.
  const once = readFileSync(postVillagePolicyPath(mox), "utf8");
  await applyCommunityRecipe(mox, "mox");
  expect(readFileSync(postVillagePolicyPath(mox), "utf8")).toBe(once);
});

test("an India box is unchanged: no recipe applies, the welcome seed stays off after the end, and nothing is written", async () => {
  const india = home();
  expect(postVillageAllowed(india, "welcome_seed", after)).toBe(false);
  expect(allowed(india)).toEqual([]);
  for (const name of ["edge-india", "edgecityindia2026", "india", "constructor", "__proto__", "Mox", ""]) {
    await expect(applyCommunityRecipe(india, name)).rejects.toThrow("unknown-community");
  }
  expect(existsSync(postVillagePolicyPath(india))).toBe(false);
  // An India box an operator opted in key by key keeps exactly that.
  await setPostVillageOptIn(india, "daily_digest", true);
  expect(allowed(india)).toEqual(["daily_digest"]);
  expect(postVillageAllowed(india, "welcome_seed", after)).toBe(false);
});

test("the recipe only adds: an opt-in made before it (a ZZZ one) stays", async () => {
  const mox = home();
  await setPostVillageOptIn(mox, "zzz_pairs", true);
  await applyCommunityRecipe(mox, "mox");
  expect(readPostVillagePolicy(mox)).toEqual({ status: "ok", policy: { version: 1, enabled: ["daily_digest", "negotiation_summary", "pending_alert", "zzz_pairs", "welcome_seed"] } });
});

test("the command line: `recipe --home H --community mox`, exit 0; any other shape exit 2 with nothing written", async () => {
  const mox = home();
  expect(await quietMain(["recipe", "--home", mox, "--community", "mox"])).toBe(0);
  expect(postVillageAllowed(mox, "welcome_seed", after)).toBe(true);
  const other = home();
  for (const argv of [
    ["recipe", "--home", other],
    ["recipe", "--home", other, "--community", "india"],
    ["recipe", "--home", other, "--community", "mox", "--job", "welcome_seed"],
    ["recipe", "--home", other, "--community", "mox", "--enabled", "true"],
    ["set", "--home", other, "--job", "welcome_seed", "--enabled", "true", "--community", "mox"],
    ["status", "--home", other, "--community", "mox"],
    ["recipe", "--community", "mox"],
  ]) expect(await quietMain(argv)).toBe(2);
  expect(existsSync(postVillagePolicyPath(other))).toBe(false);
});
