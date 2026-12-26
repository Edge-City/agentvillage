/**
 * The words a box given a community of its own is staged with (box_place.ts communityContextWords, the template
 * workspace/community/context.md) and the places of the shipped standing instructions they replace or leave out
 * (box_place.ts ownCommunityPhrases). Through the installer: box_community_context.test.ts.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "bun:test";

import { DEFAULT_AGENT_NAME, DEFAULT_COMMUNITY_NAME } from "../../skills/agent-profile/scripts/box-community";
import {
  AGENTS_APP_PHRASES, AGENTS_PHRASES, COMMUNITY_CONTEXT_MARKERS, COMMUNITY_CONTEXT_TEMPLATE, COMMUNITY_SLOT,
  communityContextWords, NO_NAMES, ownCommunity, ownCommunityPhrases, placeAgentsMd, placePhrases, PLATFORM_PHRASES, stagedPhrasesFor,
  STAGED_PHRASES,
} from "../box_place";
import { DEFAULT_COMMUNITY_SKILLS, EDGE_SKILL_NAMES, skillNamesFor } from "../paths";

const REPO = join(import.meta.dir, "..", "..");
const COMMUNITY = "Harbor Commons";
const shipped = (key: string): string => readFileSync(join(REPO, key), "utf8");
const count = (text: string, part: string): number => text.split(part).length - 1;
const DEFAULT_COMMUNITY_WORDS = [
  "India", "Goa", "Mandrem", "October 11", "November 1", "has ended", "after the event", "ODIN", "ask_odin",
  "edge-india", "info@edgecity.live",
];

test("ownCommunity: only a community name other than the default's", () => {
  expect(ownCommunity(null)).toBe(false);
  expect(ownCommunity(DEFAULT_COMMUNITY_NAME)).toBe(false);
  expect(ownCommunity(COMMUNITY)).toBe(true);
  expect(ownCommunity("Agent Village Two")).toBe(true);
});

test("skillNamesFor: every bundle by default; a community of its own leaves out the default community's", () => {
  expect(skillNamesFor(false)).toBe(EDGE_SKILL_NAMES);
  expect(DEFAULT_COMMUNITY_SKILLS).toEqual(["edge-india"]);
  expect(skillNamesFor(true)).toEqual(EDGE_SKILL_NAMES.filter((name) => name !== "edge-india"));
});

test("the template fills both parts with the name and says nothing of the default community", () => {
  const words = communityContextWords(COMMUNITY);
  expect(words.agents).toContain(`**${COMMUNITY}**`);
  expect(words.soul).toContain(COMMUNITY);
  expect(words.soul.includes("\n")).toBe(false);
  for (const part of [words.agents, words.soul]) {
    expect(part.includes(COMMUNITY_SLOT)).toBe(false);
    expect(part.includes("<!--")).toBe(false);
    expect(DEFAULT_COMMUNITY_WORDS.filter((word) => part.includes(word))).toEqual([]);
    // Nothing assumed about the community: no date, no place word beyond its name.
    expect(/\b(19|20)\d\d\b/.test(part)).toBe(false);
  }
  // A name with `$&` or another script is written as given.
  for (const name of ["O'Neil & Co.", "海辺工業大学", "Ivy·Hall"]) {
    expect(communityContextWords(name).agents).toContain(`**${name}**`);
  }
});

test("a template that is not the two marked parts is refused", () => {
  const template = readFileSync(COMMUNITY_CONTEXT_TEMPLATE, "utf8");
  expect(() => communityContextWords(COMMUNITY, template.replace(COMMUNITY_CONTEXT_MARKERS.soul, "<!-- SOUL -->"))).toThrow();
  expect(() => communityContextWords(COMMUNITY, template.replace(COMMUNITY_CONTEXT_MARKERS.agents, "<!-- AGENTS -->"))).toThrow();
  expect(() => communityContextWords(COMMUNITY, `${template}\n${COMMUNITY_CONTEXT_MARKERS.soul}\nagain {{COMMUNITY}}\n`)).toThrow();
  expect(() => communityContextWords(COMMUNITY, template.replaceAll(COMMUNITY_SLOT, "the community"))).toThrow();
  expect(() => communityContextWords(COMMUNITY, template.replace("Do not assume", "{{DATES}} Do not assume"))).toThrow();
});

test("each place occurs exactly once in its shipped file and starts on its line", () => {
  const table = ownCommunityPhrases();
  // The Index skill's files: box_community_index_skill.test.ts holds which. The other skills' only name the platform.
  const others = Object.keys(table).filter((key) => !key.startsWith("skills/index-network/"));
  expect(others.filter((key) => !(key in PLATFORM_PHRASES)).sort()).toEqual(["workspace/AGENTS.md", "workspace/SOUL.md"]);
  expect(others.filter((key) => key in PLATFORM_PHRASES).sort()).toEqual([
    "skills/agent-plaza/SKILL.md", "skills/agent-plaza/prompts/selfie.md", "skills/edgeos/SKILL.md", "skills/recall/SKILL.md",
    "skills/record-intention/SKILL.md", "skills/token-usage-audit/SKILL.md",
  ]);
  for (const [key, list] of Object.entries(table)) {
    const text = shipped(key);
    for (const p of list) {
      expect({ key, line: p.line, count: count(text, p.today) }).toEqual({ key, line: p.line, count: 1 });
      expect({ key, line: text.slice(0, text.indexOf(p.today)).split("\n").length }).toEqual({ key, line: p.line });
    }
  }
  // The context section is the whole body between its heading and the next.
  const context = table["workspace/AGENTS.md"]![0]!.today;
  expect(shipped("workspace/AGENTS.md")).toContain(`## Community context\n\n${context}\n\n## First-message gates`);
});

test("a community of its own: AGENTS.md and SOUL.md carry the template's words and none of the default community's", () => {
  const names = { community: COMMUNITY, agent: null };
  const agents = placeAgentsMd(shipped("workspace/AGENTS.md"), names, false);
  expect(agents).toContain(`## Community context\n\n${communityContextWords(COMMUNITY).agents}\n\n## First-message gates`);
  const soul = placePhrases(shipped("workspace/SOUL.md"), stagedPhrasesFor(join(REPO, "workspace", "SOUL.md"), true)!, names);
  expect(soul).toContain(`their personal agent in *${COMMUNITY}*. ${communityContextWords(COMMUNITY).soul} Don't say`);
  for (const [name, text] of [["AGENTS.md", agents], ["SOUL.md", soul]] as const) {
    expect({ name, hits: DEFAULT_COMMUNITY_WORDS.filter((word) => text.includes(word)) }).toEqual({ name, hits: [] });
  }
  // Nothing else moved: each listed place replaced on its own, independently of placePhrases, gives the same text.
  const by = (text: string, phrases: ReadonlyArray<{ today: string; placed: (c: string, a: string) => string }>): string =>
    phrases.reduce((out, p) => out.replace(p.today, () => p.placed(COMMUNITY, DEFAULT_AGENT_NAME)), text);
  // The community's own places first: the consent sentence holds the shorter landing-page phrase.
  expect(agents).toBe(by(shipped("workspace/AGENTS.md"), [
    ...ownCommunityPhrases()["workspace/AGENTS.md"]!,
    ...AGENTS_PHRASES.map((phrase) => ({ today: phrase(DEFAULT_COMMUNITY_NAME, DEFAULT_AGENT_NAME), placed: phrase })),
    ...AGENTS_APP_PHRASES,
  ]));
  expect(soul).toBe(by(shipped("workspace/SOUL.md"), [...STAGED_PHRASES["workspace/SOUL.md"]!, ...ownCommunityPhrases()["workspace/SOUL.md"]!]));
});

test("no community name, or the default's own: the default context, byte for byte", () => {
  const text = shipped("workspace/AGENTS.md");
  expect(placeAgentsMd(text, NO_NAMES, false)).toBe(text);
  const context = ownCommunityPhrases()["workspace/AGENTS.md"]![0]!.today;
  expect(placeAgentsMd(text, { community: DEFAULT_COMMUNITY_NAME, agent: "Kai" }, false)).toContain(context);
  expect(stagedPhrasesFor(join(REPO, "workspace", "SOUL.md"), false)).toBe(STAGED_PHRASES["workspace/SOUL.md"]);
  const soul = shipped("workspace/SOUL.md");
  expect(placePhrases(soul, stagedPhrasesFor(join(REPO, "workspace", "SOUL.md"), false)!, { community: DEFAULT_COMMUNITY_NAME, agent: null }))
    .toContain("Edge City India ran October 11 to November 1, 2026 and has ended");
});
