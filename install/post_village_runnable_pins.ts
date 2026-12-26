/** Regenerate shipped runtime proof pins after reviewed gate changes; never tenant input. */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DIGEST_CRON_SPECS, expectedCronScriptArg, templateCronSpec } from "./install_index";
import { postVillageKeyForJob } from "../skills/index-network/scripts/post-village-policy";
import { type BoxNames, NO_NAMES, ownCommunity, placePhrases, stagedPhrasesFor } from "./box_place";
export function runnablePins() {
  const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
  const source = (path: string) => readFileSync(join(import.meta.dir, "..", path));
  const files = Object.fromEntries(["post-village-policy.ts", "job-holds.ts", "proactive.ts", "post-village-runnable.ts", "send-daily-brief.ts", "drop-opportunity.ts", "pending-alert.ts", "summarize-negotiations.ts"].map((name) => [`skills/index-network/scripts/${name}`, hash(source(`skills/index-network/scripts/${name}`))]));
  const specs = [...DIGEST_CRON_SPECS, templateCronSpec("brief", "0 9 * * *"), templateCronSpec("digest-preview", "0 9 * * *")].filter((spec) => postVillageKeyForJob(spec.name));
  // A prompt as every box stages it, and as a box given a community of its own (box_place.ts ownCommunityPhrases), one
  // without Telegram (NO_TELEGRAM_PHRASES) or one that is both does: one text for every such community, since no phrase
  // of a prompt writes the name in.
  const prompt = (spec: (typeof specs)[number]) => (spec.promptFile ? source(`skills/${spec.promptFile}`).toString() : spec.promptBody ?? "").trimEnd();
  const placedPrompt = (spec: (typeof specs)[number], names: BoxNames) => {
    const phrases = spec.promptFile ? stagedPhrasesFor(join(import.meta.dir, "..", "skills", spec.promptFile), ownCommunity(names.community)) : undefined;
    return phrases ? placePhrases(prompt(spec), phrases, names) : prompt(spec);
  };
  const another = { community: "Another Community", agent: null };
  const jobs = Object.fromEntries(specs.map((spec) => {
    if (!spec.scriptFile) throw new Error("covered-script-missing");
    const script = expectedCronScriptArg(spec)!;
    return [spec.name, { script, scriptSha256: hash(source(`skills/${spec.scriptFile}`)), promptSha256: hash(prompt(spec)), ownCommunityPromptSha256: hash(placedPrompt(spec, another)), noTelegramPromptSha256: hash(placedPrompt(spec, { ...NO_NAMES, noTelegram: true })), ownCommunityNoTelegramPromptSha256: hash(placedPrompt(spec, { ...another, noTelegram: true })), noAgent: Boolean(spec.noAgent), failureDeliver: spec.failureDeliver }];
  }));
  return { files, jobs };
}
if (import.meta.main) writeFileSync(join(import.meta.dir, "../skills/index-network/scripts/post-village-runnable-pins.json"), JSON.stringify(runnablePins(), null, 2) + "\n");
