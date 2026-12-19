/**
 * The Index skill on a box given a community of its own (`--community-name` with a name other than the default): its
 * text and job prompts say nothing of Edge City India or of a village that ended, and name the box's community and its
 * own Index network (box_place.ts ownCommunityPhrases). The scheduled jobs made from those prompts still pass the
 * shipped-shape check (post-village-runnable.ts). With no community name, or the default's own, each file is the
 * shipped file, byte for byte.
 */
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, test } from "bun:test";
import YAML from "yaml";

import { indexRunnableShapeVerified } from "../../skills/index-network/scripts/post-village-runnable";
import { postVillageKeyForJob } from "../../skills/index-network/scripts/post-village-policy";
import { ownCommunityPhrases, placePhrases, stagedPhrasesFor } from "../box_place";
import { DIGEST_CRON_SPECS, ensureCronScriptInstalled, expectedCronScriptArg, readCronPromptBody, templateCronSpec } from "../install_index";
import { INDEX_SKILL_ENTRY_FILES } from "../skip_index";

const REPO = join(import.meta.dir, "..", "..");
const SKILL = join("skills", "index-network");
const COMMUNITY = "Harbor Commons";
/** What only an Edge City India box is told. "Edge City" covers the app, the team, the sharing label and the name. */
const INDIA_WORDS = ["Edge City", "India", "Goa", "Mandrem", "IST", "October 11", "November 1", "has ended", "ended village",
  "Edge Esmeralda", "Healdsburg", "ODIN", "Edge-flavored"];
/** The header of a USER.md entry the control plane writes and the scripts match byte for byte: not words about the box. */
const SETUP_HEADER = "[Edge City profile, written at setup]";
const VARS = ["INDEX_API_KEY", "INDEX_MCP_URL", "AV_CONNECTIONS_URL", "HERMES_HOME", "AV_APP_URL", "EDGEOS_API_KEY",
  "AV_COMMUNITY_FEATURES_OFF", "AV_COMMUNITY_NAME", "AV_AGENT_NAME", "AV_APPROVAL_ENABLED", "AV_RECALL_ENABLED",
  "AV_PROFILE", "AV_MORALMOD_ARM", "AV_SLEEP_MODE", "TELEGRAM_BOT_API_BASE", "AV_ELICIT_ENABLED", "TELEGRAM_BOT_TOKEN",
  "AV_COMMUNITY_TIMEZONE", "HERMES_TIMEZONE"];
const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function installed(flags: string[], skipIndex = false): string {
  const home = mkdtempSync(join(tmpdir(), "box-index-skill-"));
  temps.push(home);
  const fakeHermes = join(home, "fake-hermes");
  writeFileSync(fakeHermes, "#!/bin/sh\nexit 127\n");
  chmodSync(fakeHermes, 0o755);
  const env: Record<string, string | undefined> = { ...process.env };
  for (const key of VARS) delete env[key];
  const run = Bun.spawnSync({
    cmd: [process.execPath, join(REPO, "install", "install.ts"), "--no-restart", "--skip-crons",
      ...(skipIndex ? ["--skip-index"] : ["--index-api-key", "ix_box_index_skill_test"]), ...flags],
    cwd: REPO, env: { ...env, HOME: home, HERMES_HOME: home, HERMES_BIN: fakeHermes }, stdout: "pipe", stderr: "pipe",
  });
  expect({ code: run.exitCode, stderr: run.stderr.toString() }).toEqual({ code: 0, stderr: run.stderr.toString() });
  return home;
}

/** Every Markdown file of the shipped skill, relative to it: what the agent reads and the prompts its jobs run. */
const TEXTS = (readdirSync(join(REPO, SKILL), { recursive: true }) as string[]).filter((rel) => rel.endsWith(".md")).sort();
const shipped = (rel: string): string => readFileSync(join(REPO, SKILL, rel), "utf8");
const hits = (text: string): string[] => INDIA_WORDS.filter((word) => new RegExp(`\\b${word}\\b`).test(text.replaceAll(SETUP_HEADER, "")));

/** The covered jobs whose prompt is a file of the skill, as a box creates them from its staged copy. */
const COVERED = [...DIGEST_CRON_SPECS, templateCronSpec("brief", "0 9 * * *"), templateCronSpec("digest-preview", "0 9 * * *")]
  .filter((spec) => postVillageKeyForJob(spec.name) && spec.promptFile);
function shapes(home: string, edit: (prompt: string) => string = (prompt) => prompt): Record<string, boolean> {
  return Object.fromEntries(COVERED.map((spec) => {
    ensureCronScriptInstalled(spec, home, join(home, "skills"));
    return [spec.name, indexRunnableShapeVerified(home, {
      name: spec.name, script: expectedCronScriptArg(spec), prompt: edit(readCronPromptBody(spec, join(home, "skills")).trimEnd()),
      no_agent: Boolean(spec.noAgent), failure_deliver: spec.failureDeliver,
    })];
  }));
}
const every = (value: boolean): Record<string, boolean> => Object.fromEntries(COVERED.map((spec) => [spec.name, value]));

test("the skill's texts are the ones this test reads", () => {
  expect(TEXTS).toEqual(["SKILL.md", "exemplars.md", "prompts/ask-questions.md", "prompts/brief.md", "prompts/memory-signals.md",
    "prompts/negotiation-summary.md", "prompts/opportunity-drop.md", "prompts/pending-alert.md", "tools.md"]);
  expect(COVERED.length).toBe(7);
  // Each of them says something of India as shipped, so a clean staged copy is the placing's work.
  for (const rel of TEXTS) expect({ rel, india: hits(shipped(rel)).length > 0 }).toEqual({ rel, india: true });
});

for (const skipIndex of [false, true]) {
  test(`another community${skipIndex ? " (--skip-index)" : ""}: no text of the skill says Edge City India or that a village ended`, () => {
    const home = installed([`--community-name=${COMMUNITY}`], skipIndex);
    for (const rel of TEXTS) {
      if (skipIndex && (INDEX_SKILL_ENTRY_FILES as readonly string[]).includes(`index-network/${rel}`)) {
        expect(existsSync(join(home, SKILL, rel))).toBe(false);
        continue;
      }
      expect({ rel, hits: hits(readFileSync(join(home, SKILL, rel), "utf8")) }).toEqual({ rel, hits: [] });
    }
  }, 120_000);
}

test("another community: the skill names it, and its own network for a new intent; its jobs' prompts are still the shipped shape", () => {
  const home = installed([`--community-name=${COMMUNITY}`, "--agent-name=Kai"]);
  const skill = readFileSync(join(home, SKILL, "SKILL.md"), "utf8");
  const tools = readFileSync(join(home, SKILL, "tools.md"), "utf8");
  expect(skill).toContain(`# Index Network — ${COMMUNITY}\n`);
  for (const text of [skill, tools]) {
    expect(text).toContain("An intent is what the resident wants now. Never carry plans forward as current wants");
    expect(text).toContain(`An intent belongs to the community it was made in: ${COMMUNITY}. When you call \`create_intent\`, name the Index `
      + `network of ${COMMUNITY} and no other: \`networkIds=["<its id>"]\``);
    expect(text).toContain("Never guess an id, and never name another community's network");
  }
  expect(tools).toContain(`edit it in the ${COMMUNITY} app`);
  expect(tools.split(`the ${COMMUNITY} team`).length - 1).toBe(5);
  expect(shapes(home)).toEqual(every(true));
  expect(shapes(home, (prompt) => `${prompt} And more.`)).toEqual(every(false));
}, 120_000);

test("no community name, or the default's own: every text is the shipped one, byte for byte, and no network words", () => {
  for (const flags of [[], ["--community-name=Agent Village"], ["--agent-name=Kai"]]) {
    const home = installed(flags);
    for (const rel of TEXTS) {
      const same = readFileSync(join(home, SKILL, rel)).equals(readFileSync(join(REPO, SKILL, rel)));
      expect({ flags, rel, same }).toEqual({ flags, rel, same: true });
      expect(shipped(rel)).not.toContain("networkIds");
    }
    expect(shapes(home)).toEqual(every(true));
  }
}, 120_000);

test("any name a box may have: valid front matter, and one prompt text for every community", () => {
  const placed = (rel: string, community: string): string =>
    placePhrases(shipped(rel), stagedPhrasesFor(join(REPO, SKILL, rel), true)!, { community, agent: null });
  for (const community of [COMMUNITY, "O'Neil & Co.", "海辺工業大学", "9 Harbor", "Ivy·Hall"]) {
    const meta = YAML.parse(placed("SKILL.md", community).split("\n---\n")[0]!.replace(/^---\n/, "")) as { name: string; description: string };
    expect(meta.name).toBe("index-network");
    expect(meta.description.startsWith(`The Index Network bundle for ${community}. Surfaces opportunities`)).toBe(true);
    for (const rel of TEXTS.filter((r) => r.startsWith("prompts/"))) expect(placed(rel, community)).toBe(placed(rel, COMMUNITY));
  }
  expect(Object.keys(ownCommunityPhrases()).filter((key) => key.startsWith(SKILL)).sort()).toEqual(TEXTS.map((rel) => `${SKILL}/${rel}`).sort());
});
