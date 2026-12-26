/**
 * The resident's language on a box given a community of its own: each job prompt that writes to them has one line that
 * says to write in Japanese when the trigger gives `language` (box_place.ts PROMPT_LANGUAGE_LINE; the trigger's half:
 * skills/index-network/scripts/tests/proactive-language.test.ts) and the Japanese last line beside the English one,
 * which the Index skill's tools.md explains, and AGENTS.md says the same of the two fixed texts
 * the agent sends by itself. Less those words, and with the platform's name as it was (box_platform_name.test.ts), each
 * text is what such a box was staged with before; a box of the default community is staged with none of them.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "bun:test";

import { DEFAULT_PLATFORM_NAME, OWN_COMMUNITY_PLATFORM_NAME } from "../../skills/agent-profile/scripts/box-community";
import { promptText } from "../../skills/agent-profile/scripts/profile";
import { JAPANESE_LABELS, japaneseLabelLine, labelLine, MESSAGE_LABELS, type MessageLabel, normalizeLabel } from "../../skills/index-network/scripts/message-labels";
import { cronScanHit } from "../../skills/index-network/scripts/proactive-text";
import { type BoxNames, NO_NAMES, ownCommunity, placeAgentsMd, placePhrases, PROMPT_LANGUAGE_LINE, stagedPhrasesFor } from "../box_place";
import { withoutIndexSkillLine, withoutIndexWelcome } from "../skip_index";

const REPO = join(import.meta.dir, "..", "..");
const PROMPTS = join("skills", "index-network", "prompts");
const COMMUNITY = "Harbor Commons";
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const count = (text: string, part: string): number => text.split(part).length - 1;
const shipped = (rel: string): string => readFileSync(join(REPO, rel), "utf8");
const placed = (file: string, names: BoxNames): string => {
  const phrases = stagedPhrasesFor(join(REPO, PROMPTS, file), ownCommunity(names.community));
  return phrases ? placePhrases(shipped(join(PROMPTS, file)), phrases, names) : shipped(join(PROMPTS, file));
};

/**
 * The prompts whose reply goes to the resident, with the digest of each as a community of its own was staged with it
 * before this line, with Telegram and without (post-village-runnable-pins.json then). memory-signals.md writes to no one.
 */
const BEFORE: Readonly<Record<string, readonly [string, string]>> = {
  "ask-questions.md": ["dcb69677571b3e76cc48e407ef4a6ddb4c637eaeb12d970c4d2f8bf3b25d3499", "56d064a4a6da0859d10eee6dab13caefb9a0a30d34ba68a627d2ea3b0756adc4"],
  "brief.md": ["6b2d5bcc0d6273279e8c7734de4b40606446dfc08fb827320cca8518c10cef41", "779970e51d3b31f7ea24b636d950e2163d1d36ba70884cb13ca5c1818b15aa8d"],
  "negotiation-summary.md": ["1e5ed47401cc3b1efacfaa87f12ba2eaf411153d7a6a72e8a5b73395c5b5b191", "ce15aa5392d341bd8daba73b169f165dcd3eb00b0e857de92c6705e4ccfe430c"],
  "opportunity-drop.md": ["46064431c020f598def282868dc513f94fdd85dff9fd5f39149f9c5b545ceda0", "4486f58273122e2e0454641a7bb83f91e94c146868bb08b0a9bcf4a04c79f5ea"],
  "pending-alert.md": ["356ec5a1c46f4ba5eedfa8c236186207189aececcb811862c5d45c739eafc976", "356ec5a1c46f4ba5eedfa8c236186207189aececcb811862c5d45c739eafc976"],
};

/** The Japanese last line of each prompt, as the resident reads it. */
const LAST_LINES: Readonly<Record<string, readonly [keyof typeof JAPANESE_LABELS, string]>> = {
  "ask-questions.md": ["Evening questions", "（「夕方の質問」のメッセージです。停止や管理は、私に頼むことができます）"],
  "brief.md": ["Daily digest", "（「毎日のまとめ」のメッセージです。停止や管理は、私に頼むことができます）"],
  "negotiation-summary.md": ["Conversation update", "（「会話の近況」のメッセージです。停止や管理は、私に頼むことができます）"],
  "opportunity-drop.md": ["Extra introduction drops", "（「追加の紹介」のメッセージです。停止や管理は、私に頼むことができます）"],
  "pending-alert.md": ["Pending opportunity", "（「返事待ちの紹介」のメッセージです。停止や管理は、私に頼むことができます）"],
};
/** `text` with the platform called as it was when the digests here were taken. */
const platformBefore = (text: string): string => text.replaceAll(OWN_COMMUNITY_PLATFORM_NAME, DEFAULT_PLATFORM_NAME);
const lastLineBlock = (japanese: string): string => "When the Script Output's `language` is `ja`, the line is this one instead, exactly as written:\n\n"
  + `${japanese}\n\nWhen there is no \`language\`, it is this one:\n\n`;

test("a community of its own: the line once, before what to write, the Japanese last line once, and nothing else changed", () => {
  expect(Object.keys(LAST_LINES)).toEqual(Object.keys(BEFORE));
  expect(readdirSync(join(REPO, PROMPTS)).sort()).toEqual([...Object.keys(BEFORE), "memory-signals.md"].sort());
  for (const [file, before] of Object.entries(BEFORE)) {
    for (const [i, noTelegram] of [false, true].entries()) {
      const text = placed(file, { community: COMMUNITY, agent: null, noTelegram });
      const [label, japanese] = LAST_LINES[file]!;
      const block = lastLineBlock(japanese);
      expect({ file, noTelegram, n: count(text, `${PROMPT_LANGUAGE_LINE}\n\n# What to write\n`) }).toEqual({ file, noTelegram, n: 1 });
      expect({ file, noTelegram, sha: sha256(platformBefore(text).replace(`${PROMPT_LANGUAGE_LINE}\n\n`, "").replace(block, "").trimEnd()) }).toEqual({ file, noTelegram, sha: before[i]! });
      // Both last lines, each a line of its own after "# Last line", the English one at the end as it always was.
      expect({ file, noTelegram, n: count(text, japanese), tail: text.trimEnd().endsWith(`leave this line out.\n\n${block}${labelLine(label)}`) }).toEqual({ file, noTelegram, n: 1, tail: true });
      // Hermes scans the prompt together with the Script Output before every run.
      expect({ file, hit: cronScanHit(`{"agentName": "Mira", "language": "ja"}\n${text}`) }).toEqual({ file, hit: null });
    }
  }
  expect(placed("memory-signals.md", { community: COMMUNITY, agent: null })).not.toContain("Japanese");
});

test("the line: one line, only for the value the trigger gives, and it keeps what must not be translated", () => {
  expect(PROMPT_LANGUAGE_LINE).not.toContain("\n");
  expect(PROMPT_LANGUAGE_LINE.startsWith("When the Script Output's `language` is `ja`, write the whole message in plain, polite Japanese")).toBe(true);
  expect(PROMPT_LANGUAGE_LINE).toContain("Names, titles, links, `match.headline` and `you.intent` stay exactly as given, and the last line is the one given for `ja` under \"# Last line\".");
  expect(PROMPT_LANGUAGE_LINE.endsWith("When there is no `language`, skip this line.")).toBe(true);
});

test("tools.md of a community of its own explains the last line in both languages; less that, as before", () => {
  const before = { own: "6bc542dc35a65a9367dc0b3d93d45d330f381d8cbddaeb30d58d118ad5297580", noTelegram: "3133f05f000dc8bf5998679833fe0a445c27a6d31d66860af0a2bb49469345e9" };
  const rel = join("skills", "index-network", "tools.md");
  for (const [kind, sha] of Object.entries(before)) {
    const names = { community: COMMUNITY, agent: null, noTelegram: kind === "noTelegram" };
    const text = placePhrases(shipped(rel), stagedPhrasesFor(join(REPO, rel), true)!, names);
    const said = /On a message in Japanese the line is `([^`]+)`, with the label's Japanese name: ([^.]+?); the pause script takes either name\. /.exec(text)!;
    expect(said[1]).toBe(japaneseLabelLine("<Label>"));
    // Every label a message in Japanese can end with, and each name is one the pause script takes for that label.
    const pairs = said[2]!.split("; ").map((pair) => pair.split(" = ") as [string, string]);
    expect(pairs.map(([name, label]) => [label, name])).toEqual(Object.entries(JAPANESE_LABELS));
    for (const [name, label] of pairs) expect({ name, label: normalizeLabel(name) }).toEqual({ name, label: label as MessageLabel });
    expect(Object.keys(MESSAGE_LABELS).filter((label) => !(label in JAPANESE_LABELS))).toEqual(["Usage report"]);
    expect({ kind, sha: sha256(platformBefore(text).replace(said[0], "")) }).toEqual({ kind, sha });
  }
  for (const names of [NO_NAMES, { community: "Agent Village", agent: "Kai" }]) {
    expect(placePhrases(shipped(rel), stagedPhrasesFor(join(REPO, rel), ownCommunity(names.community))!, names)).not.toMatch(/Japanese|\p{Script=Hiragana}/u);
  }
});

test("the default community: no prompt, and no AGENTS.md, says anything of a language", () => {
  for (const names of [NO_NAMES, { ...NO_NAMES, noTelegram: true }, { community: "Agent Village", agent: "Kai" }]) {
    for (const file of Object.keys(BEFORE)) expect({ file, names, has: placed(file, names).includes("Japanese") }).toEqual({ file, names, has: false });
    expect(placeAgentsMd(shipped("workspace/AGENTS.md"), names, false)).not.toContain("Japanese");
  }
  for (const file of Object.keys(BEFORE)) expect(placed(file, NO_NAMES)).toBe(shipped(join(PROMPTS, file)));
});

const CLAUSE = ", in Japanese if the name gate gives their language as `ja`,";
test("AGENTS.md of a community of its own: the refused line and the fallback welcome, each said once; the rest as before", () => {
  const agents = placeAgentsMd(shipped("workspace/AGENTS.md"), { community: COMMUNITY, agent: "Kai" }, true);
  expect(count(agents, CLAUSE)).toBe(2);
  expect(agents).toContain(`Then if \`REFUSED_SEEDS\` follows, say once${CLAUSE} \`Index wanted this clearer before listing it: "<line>".`);
  expect(agents).toContain(`send the welcome below verbatim (no tool call)${CLAUSE} except for one substitution, your name from the name gate for Kai in "I'm Kai,`);
  expect(sha256(agents.replace(CLAUSE, "").replace(CLAUSE, ","))).toBe("4e55994c22ceee2953725e786345ca5cdcb2a6914a7f02351de28df5f2caa97a");
  // What the clause reads: the name gate's own line.
  expect(promptText({ status: "ok", dropped: [], profile: { nickname: null, about_me: null, interests: [], preferences: { language: "ja" } } })).toContain("replies in the language tagged ja unless");
  // --skip-index takes its own parts out of the same file.
  const skipped = placeAgentsMd(withoutIndexWelcome(withoutIndexSkillLine(shipped("workspace/AGENTS.md"))), { community: COMMUNITY, agent: "Kai" }, true);
  expect(count(skipped, CLAUSE)).toBe(2);
});

test("AGENTS.md of a community of its own stays under Hermes's floor of 20,000 characters, whatever the names", () => {
  const agents = placeAgentsMd(shipped("workspace/AGENTS.md"), { community: "W".repeat(60), agent: "M".repeat(60) }, false);
  expect("## AGENTS.md\n\n".length + agents.length).toBeLessThan(20_000);
});
