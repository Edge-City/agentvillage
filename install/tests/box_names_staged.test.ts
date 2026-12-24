/**
 * The box's names in the other staged files that name the community or give the agent's default name where the agent
 * reads or says it (box_place.ts STAGED_PHRASES): SOUL.md and six skill files. Each place is one exact phrase on its
 * line of the shipped file. No flag: the staged bytes are the shipped bytes. A flag: each phrase with the name, and
 * nothing else in the file changed (a literal another module matches, a URL, "Edge City").
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, test } from "bun:test";
import YAML from "yaml";

import { DEFAULT_AGENT_NAME, DEFAULT_COMMUNITY_NAME } from "../../skills/agent-profile/scripts/box-community";
import {
  type BoxNames, copyPlaced, NO_NAMES, ownCommunity, ownCommunityPhrases, placePhrases, STAGED_PHRASES, type StagedPhrase,
  stagedPhrasesFor,
} from "../box_place";
import { copyRendered } from "../app_url";
import { EVERY_SERVICE } from "./service_env";

const REPO = join(import.meta.dir, "..", "..");
const COMMUNITY = "Harbor Commons";
const AGENT = "Kai";
/** Where each staged file lands under `$HERMES_HOME`. */
const TARGET = (key: string): string => (key === "workspace/SOUL.md" ? "SOUL.md" : key);
const VARS = ["INDEX_API_KEY", "INDEX_MCP_URL", "AV_CONNECTIONS_URL", "HERMES_HOME", "AV_APP_URL", "EDGEOS_API_KEY",
  "AV_COMMUNITY_FEATURES_OFF", "AV_COMMUNITY_NAME", "AV_AGENT_NAME"];
const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function install(home: string, flags: string[], skipIndex = true): { code: number | null; stdout: string; stderr: string } {
  const fakeHermes = join(home, "fake-hermes");
  if (!existsSync(fakeHermes)) {
    writeFileSync(fakeHermes, "#!/bin/sh\nexit 127\n");
    chmodSync(fakeHermes, 0o755);
  }
  const env: Record<string, string | undefined> = { ...process.env };
  for (const key of [...VARS, "AV_APPROVAL_ENABLED", "AV_RECALL_ENABLED", "AV_PROFILE", "AV_MORALMOD_ARM", "AV_SLEEP_MODE",
    "TELEGRAM_BOT_API_BASE", "AV_ELICIT_ENABLED"]) delete env[key];
  // Every service there, so the names are read in every file (community_skills.test.ts holds a box without them).
  Object.assign(env, { HOME: home, HERMES_HOME: home, HERMES_BIN: fakeHermes }, EVERY_SERVICE);
  const run = Bun.spawnSync({
    cmd: [process.execPath, join(REPO, "install", "install.ts"), "--no-restart", "--skip-crons",
      ...(skipIndex ? ["--skip-index"] : ["--index-api-key", "ix_box_names_staged_test"]), ...flags],
    cwd: REPO, env, stdout: "pipe", stderr: "pipe",
  });
  return { code: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString() };
}

const shipped = (key: string): string => readFileSync(join(REPO, key), "utf8");
const count = (text: string, part: string): number => text.split(part).length - 1;
const entries = (): [string, ReadonlyArray<StagedPhrase>][] => Object.entries(STAGED_PHRASES);

/** What a file is staged as for `names`, phrase by phrase, independently of placePhrases. */
function expected(key: string, names: BoxNames): string {
  let text = shipped(key);
  const c = names.community ?? DEFAULT_COMMUNITY_NAME;
  const a = names.agent ?? DEFAULT_AGENT_NAME;
  for (const p of STAGED_PHRASES[key]!) {
    if (names.community === null && names.agent === null) continue;
    if (p.uses !== undefined && names[p.uses] === null) continue;
    text = text.replace(p.today, p.placed(c, a));
  }
  return text;
}

/**
 * What the installer stages for `names`: `expected`, and for a community of its own the default community's words
 * left out too (box_place.ts ownCommunityPhrases; box_community_words.test.ts holds those).
 */
function expectedStaged(key: string, names: BoxNames): string {
  let text = expected(key, names);
  if (!ownCommunity(names.community)) return text;
  const c = names.community ?? DEFAULT_COMMUNITY_NAME;
  const a = names.agent ?? DEFAULT_AGENT_NAME;
  for (const p of ownCommunityPhrases()[key] ?? []) text = text.replace(p.today, () => p.placed(c, a));
  return text;
}

/** A community of its own does not stage the default community's skill (box_community_context.test.ts). */
const stagedFor = (key: string, names: BoxNames): boolean => !(ownCommunity(names.community) && key.startsWith("skills/edge-india/"));

// ---- The table ----------------------------------------------------------------------------------------------------

test("each phrase occurs exactly once in its shipped file and starts on its line", () => {
  expect(entries().length).toBe(6);
  let phrases = 0;
  for (const [key, list] of entries()) {
    const text = shipped(key);
    const lines = text.split("\n");
    for (const p of list) {
      phrases++;
      expect({ key, line: p.line, count: count(text, p.today) }).toEqual({ key, line: p.line, count: 1 });
      const at = text.indexOf(p.today);
      expect({ key, phrase: p.today, line: text.slice(0, at).split("\n").length }).toEqual({ key, phrase: p.today, line: p.line });
      expect(lines[p.line - 1]).toContain(p.today.split("\n")[0]!);
    }
  }
  expect(phrases).toBe(16);
});

test("a phrase gives today's words back for today's names, unless it is a rephrase that waits for its name", () => {
  for (const [key, list] of entries()) {
    for (const p of list) {
      const back = p.placed(DEFAULT_COMMUNITY_NAME, DEFAULT_AGENT_NAME);
      if (p.uses === undefined) expect({ key, back }).toEqual({ key, back: p.today });
      else expect({ key, rephrase: back !== p.today }).toEqual({ key, rephrase: true });
    }
  }
});

test("the table holds the files a box stages and the agent reads, and no pinned, unstaged or mini-app file", () => {
  expect(Object.keys(STAGED_PHRASES).sort()).toEqual([
    "skills/agent-profile/SKILL.md", "skills/edge-india/SKILL.md", "skills/rolodex/SKILL.md", "skills/simocracy/SKILL.md",
    "skills/skylight/SKILL.md", "workspace/SOUL.md",
  ]);
  // Nothing in the table is a byte-pinned Index prompt, a mini-app skill or a file the box never stages.
  for (const key of Object.keys(STAGED_PHRASES)) {
    expect(key.startsWith("skills/index-network/")).toBe(false);
    expect(/^skills\/(kismet|favorloop|library|mosaic|eci-volunteers|slopfolio|zzzbot|approval)\//.test(key)).toBe(false);
  }
  expect(stagedPhrasesFor(join(REPO, "workspace", "SOUL.md"))).toBe(STAGED_PHRASES["workspace/SOUL.md"]);
  expect(stagedPhrasesFor(join(REPO, "skills", "edgeos", "SKILL.md"))).toBeUndefined();
  expect(stagedPhrasesFor("/elsewhere/workspace/SOUL.md")).toBeUndefined();
});

// ---- Placing -------------------------------------------------------------------------------------------------------

test("no names: every file is its shipped text", () => {
  for (const [key, list] of entries()) expect(placePhrases(shipped(key), list, NO_NAMES)).toBe(shipped(key));
});

test("names: each phrase with the names, and nothing else in the file changed", () => {
  const names = { community: COMMUNITY, agent: AGENT };
  for (const [key, list] of entries()) {
    const before = shipped(key);
    const placed = placePhrases(before, list, names);
    expect(placed).toBe(expected(key, names));
    for (const p of list) {
      expect({ key, gone: count(placed, p.today) }).toEqual({ key, gone: 0 });
      expect({ key, there: count(placed, p.placed(COMMUNITY, AGENT)) }).toEqual({ key, there: 1 });
    }
    // Untouched: Edge City and its places, the app's address, the context tags header, a job's name. The one
    // "Edge City" that moves is "the Edge City app" where a phrase names it as the app the resident uses.
    for (const literal of ["Edge City", "Edge Esmeralda", "https://agents.edgecity.live", "[Context tags, kept in the Agent Village app]", "Edge — knowledge sync"]) {
      const moved = literal === "Edge City" ? list.filter((p) => p.today.includes("the Edge City app")).length : 0;
      expect({ key, literal, n: count(placed, literal) }).toEqual({ key, literal, n: count(before, literal) - moved });
    }
    expect({ key, apps: list.filter((p) => p.today.includes("Edge City")).every((p) => p.uses === "community" && p.today.includes("the Edge City app")) }).toEqual({ key, apps: true });
    // Every line outside the phrases is as shipped.
    const strip = (text: string, phrases: string[]) => phrases.reduce((t, ph) => t.split(ph).join("\u0000"), text);
    expect(strip(placed, list.map((p) => p.placed(COMMUNITY, AGENT)))).toBe(strip(before, list.map((p) => p.today)));
  }
  const soul = placePhrases(shipped("workspace/SOUL.md"), STAGED_PHRASES["workspace/SOUL.md"]!, names);
  expect(soul).toContain("You — Kai — are a private agent.");
  expect(soul).toContain("To them, you are Kai, their personal agent in *Harbor Commons*.");
  expect(soul).toContain("dreaming is a practice in Harbor Commons, not a claim");
  expect(soul).not.toContain("Agent Village");
  expect(soul).not.toMatch(/\bEdge\b(?! City| workspace)/);
});

test("one name only: the other stays today's, and a rephrase waits for its own name", () => {
  const agentOnly = placePhrases(shipped("workspace/SOUL.md"), STAGED_PHRASES["workspace/SOUL.md"]!, { community: null, agent: AGENT });
  expect(agentOnly).toContain("To them, you are Kai, their personal agent in *Agent Village*.");
  expect(agentOnly).toContain("dreaming is an Agent Village practice, not a claim");
  const communityOnly = placePhrases(shipped("workspace/SOUL.md"), STAGED_PHRASES["workspace/SOUL.md"]!, { community: COMMUNITY, agent: null });
  expect(communityOnly).toContain("You — Edge — are a private agent.");
  expect(communityOnly).toContain("To them, you are Edge, their personal agent in *Harbor Commons*.");
  expect(communityOnly).toContain("dreaming is a practice in Harbor Commons, not a claim");
  const simocracy = placePhrases(shipped("skills/simocracy/SKILL.md"), STAGED_PHRASES["skills/simocracy/SKILL.md"]!, { community: null, agent: AGENT });
  expect(simocracy).toBe(shipped("skills/simocracy/SKILL.md"));
});

test("names with an ampersand, an apostrophe or another script read correctly, and no name is read as a phrase", () => {
  for (const [community, agent] of [["O'Neil & Co.", "Kai"], ["海辺工業大学", "カイ"], ["Ivy·Hall", "Ōtautahi"],
    ["Agent Village", "Edge"], ["Edge", "Agent Village"]]) {
    const names = { community, agent };
    for (const [key, list] of entries()) {
      const placed = placePhrases(shipped(key), list, names);
      expect(placed).toBe(expected(key, names));
      // `$&` and friends are never read as replacement patterns.
      expect(placed.includes("$&")).toBe(false);
    }
    const rolodex = placePhrases(shipped("skills/rolodex/SKILL.md"), STAGED_PHRASES["skills/rolodex/SKILL.md"]!, names);
    expect(rolodex).toContain(`The Rolodex is the ${community} directory of people in the village.`);
    expect(rolodex).not.toContain(`${community}'s`);
    const india = placePhrases(shipped("skills/edge-india/SKILL.md"), STAGED_PHRASES["skills/edge-india/SKILL.md"]!, names);
    expect(india).toContain(`(the page in the ${community} app to build your profile`);
  }
});

test("the Skylight description stays valid front matter with any name", () => {
  for (const community of [COMMUNITY, "O'Neil & Co.", "海辺工業大学", "No. 9 Village", "9 Harbor", "Ivy·Hall"]) {
    const placed = placePhrases(shipped("skills/skylight/SKILL.md"), STAGED_PHRASES["skills/skylight/SKILL.md"]!, { community, agent: null });
    const front = placed.split("\n---\n")[0]!.replace(/^---\n/, "");
    const meta = YAML.parse(front) as { name: string; description: string };
    expect(meta.name).toBe("skylight");
    expect(meta.description.startsWith(`Explain and open Skylight from ${community} for characters`)).toBe(true);
  }
});

test("copyPlaced: no names is copyRendered byte for byte; names keep the file's mode; another file is copied as is", () => {
  const dir = temp("box-staged-copy-");
  const soul = join(REPO, "workspace", "SOUL.md");
  copyPlaced(soul, join(dir, "a.md"), null, NO_NAMES);
  copyRendered(soul, join(dir, "b.md"), null);
  expect(readFileSync(join(dir, "a.md")).equals(readFileSync(soul))).toBe(true);
  expect(readFileSync(join(dir, "a.md")).equals(readFileSync(join(dir, "b.md")))).toBe(true);
  copyPlaced(soul, join(dir, "c.md"), null, { community: COMMUNITY, agent: AGENT });
  expect(readFileSync(join(dir, "c.md"), "utf8")).toBe(expectedStaged("workspace/SOUL.md", { community: COMMUNITY, agent: AGENT }));
  expect(statSync(join(dir, "c.md")).mode & 0o7777).toBe(statSync(soul).mode & 0o7777);
  const other = join(REPO, "skills", "gold-stars", "SKILL.md");
  copyPlaced(other, join(dir, "d.md"), null, { community: COMMUNITY, agent: AGENT });
  expect(readFileSync(join(dir, "d.md")).equals(readFileSync(other))).toBe(true);
  // The app address render first, then the names: both in the same file.
  const app = { origin: "https://app.example.org", host: "app.example.org" };
  const india = join(REPO, "skills", "edge-india", "SKILL.md");
  copyPlaced(india, join(dir, "e.md"), app, { community: COMMUNITY, agent: null });
  const e = readFileSync(join(dir, "e.md"), "utf8");
  expect(e).toContain("https://app.example.org/mosaic (the page in the Harbor Commons app to build your profile");
  expect(e).not.toContain("agents.edgecity.live");
});

// ---- Through the installer -----------------------------------------------------------------------------------------

test("no flags: SOUL.md and the five skill files are staged as shipped, keyed and under --skip-index", () => {
  for (const skipIndex of [true, false]) {
    const home = temp("box-staged-none-");
    const run = install(home, [], skipIndex);
    expect({ code: run.code, stderr: run.stderr }).toEqual({ code: 0, stderr: run.stderr });
    for (const key of Object.keys(STAGED_PHRASES)) {
      expect({ key, same: readFileSync(join(home, TARGET(key))).equals(readFileSync(join(REPO, key))) }).toEqual({ key, same: true });
    }
  }
}, 120_000);

test("flags: each file staged with the names; a re-install without flags puts today's bytes back", () => {
  const home = temp("box-staged-named-");
  const names = { community: COMMUNITY, agent: AGENT };
  expect(install(home, [`--community-name=${COMMUNITY}`, `--agent-name=${AGENT}`]).code).toBe(0);
  for (const key of Object.keys(STAGED_PHRASES)) {
    if (!stagedFor(key, names)) {
      expect({ key, there: existsSync(join(home, TARGET(key))) }).toEqual({ key, there: false });
      continue;
    }
    expect({ key, text: readFileSync(join(home, TARGET(key)), "utf8") }).toEqual({ key, text: expectedStaged(key, names) });
  }
  expect(readFileSync(join(home, "SOUL.md"), "utf8")).not.toContain("Agent Village");
  expect(install(home, []).code).toBe(0);
  for (const key of Object.keys(STAGED_PHRASES)) {
    expect({ key, same: readFileSync(join(home, TARGET(key))).equals(readFileSync(join(REPO, key))) }).toEqual({ key, same: true });
  }
}, 120_000);

test("flags: a Japanese community name and an agent name alone", () => {
  let home = temp("box-staged-ja-");
  expect(install(home, ["--community-name=海辺工業大学"]).code).toBe(0);
  for (const key of Object.keys(STAGED_PHRASES)) {
    const names = { community: "海辺工業大学", agent: null };
    if (!stagedFor(key, names)) {
      expect({ key, there: existsSync(join(home, TARGET(key))) }).toEqual({ key, there: false });
      continue;
    }
    expect({ key, text: readFileSync(join(home, TARGET(key)), "utf8") }).toEqual({ key, text: expectedStaged(key, names) });
  }
  home = temp("box-staged-agent-");
  expect(install(home, ["--agent-name=Kai"]).code).toBe(0);
  const soul = readFileSync(join(home, "SOUL.md"), "utf8");
  expect(soul).toContain("You — Kai — are");
  expect(soul).toContain("their personal agent in *Agent Village*.");
  expect(readFileSync(join(home, "skills", "agent-profile", "SKILL.md"), "utf8")).toContain("Carry on as Kai with what you already know.");
  expect(readFileSync(join(home, "skills", "rolodex", "SKILL.md")).equals(readFileSync(join(REPO, "skills", "rolodex", "SKILL.md")))).toBe(true);
}, 120_000);

test("--preserve-context keeps an existing SOUL.md; the skills still take the names", () => {
  const home = temp("box-staged-preserve-");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "SOUL.md"), "my own soul\n");
  expect(install(home, ["--preserve-context", `--community-name=${COMMUNITY}`]).code).toBe(0);
  expect(readFileSync(join(home, "SOUL.md"), "utf8")).toBe("my own soul\n");
  expect(readFileSync(join(home, "skills", "skylight", "SKILL.md"), "utf8")).toContain(`connected to ${COMMUNITY}:`);
}, 120_000);
