/**
 * The Index skill on a box given a community of its own (`--community-name` with a name other than the default): its
 * text and job prompts say nothing of Edge City India or of a village that ended, and name the box's community and its
 * own Index network (box_place.ts ownCommunityPhrases). The scheduled jobs made from those prompts still pass the
 * shipped-shape check (post-village-runnable.ts). With no community name, or the default's own, each file is the
 * shipped file, byte for byte.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  "AV_COMMUNITY_TIMEZONE", "HERMES_TIMEZONE", "AV_INDEX_NETWORK_ID"];
const NETWORK = "3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function install(flags: string[], skipIndex = false, dotenv: string | null = null, before: (home: string) => void = () => {}): { home: string; code: number; out: string } {
  const home = mkdtempSync(join(tmpdir(), "box-index-skill-"));
  temps.push(home);
  if (dotenv !== null) writeFileSync(join(home, ".env"), dotenv);
  before(home);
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
  return { home, code: run.exitCode, out: run.stdout.toString() + run.stderr.toString() };
}
function installed(flags: string[], skipIndex = false, dotenv: string | null = null): string {
  const run = install(flags, skipIndex, dotenv);
  expect({ code: run.code, out: run.out }).toEqual({ code: 0, out: run.out });
  return run.home;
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
  const home = installed([`--community-name=${COMMUNITY}`, "--agent-name=Kai"], false, `AV_INDEX_NETWORK_ID=${NETWORK.toUpperCase()}\n`);
  const skill = readFileSync(join(home, SKILL, "SKILL.md"), "utf8");
  const tools = readFileSync(join(home, SKILL, "tools.md"), "utf8");
  expect(skill).toContain(`# Index Network — ${COMMUNITY}\n`);
  for (const text of [skill, tools]) {
    expect(text).toContain("An intent is what the resident wants now. Never carry plans forward as current wants");
    expect(text).toContain(`An intent belongs to the community it was made in: ${COMMUNITY}. Every time you call \`create_intent\`, pass `
      + `\`networkIds=["${NETWORK}"]\`, the Index network of ${COMMUNITY}, and no other id: without it, or with another, the call is refused.`);
  }
  expect(tools).toContain(`edit it in the ${COMMUNITY} app`);
  expect(tools.split(`the ${COMMUNITY} team`).length - 1).toBe(5);
  expect(shapes(home)).toEqual(every(true));
  expect(shapes(home, (prompt) => `${prompt} And more.`)).toEqual(every(false));
}, 120_000);

test("another community whose network the box was not told: the skill says to create none, and the install goes on", () => {
  for (const dotenv of [null, "AV_INDEX_NETWORK_ID=\n"]) {
    const { home, code, out } = install([`--community-name=${COMMUNITY}`], false, dotenv);
    expect(code).toBe(0);
    expect(out).toContain("agentvillage-install: index_network_unset\n");
    for (const rel of ["SKILL.md", "tools.md"]) {
      const text = readFileSync(join(home, SKILL, rel), "utf8");
      expect(text).toContain(`This box has not been told the Index network of ${COMMUNITY}, so no new intent can be published yet: do not call \`create_intent\``);
      expect(text).not.toContain("networkIds");
    }
  }
}, 120_000);

test("a network id that is not one stops the install before anything is staged, on any box; the value is not printed", () => {
  for (const flags of [[`--community-name=${COMMUNITY}`], []]) {
    const { home, code, out } = install(flags, false, "AV_INDEX_NETWORK_ID=harbor-net\n");
    expect(code).toBe(1);
    expect(out).toContain("agentvillage-install: index_network_invalid\n");
    expect(out).not.toContain("harbor-net");
    expect(existsSync(join(home, "skills"))).toBe(false);
  }
}, 120_000);

test("another community whose name cannot be recorded: nothing is installed; the default's install is not stopped by it", () => {
  // The status file's place is taken by a folder, so neither it nor the name in it can be written.
  const blocked = (home: string) => mkdirSync(join(home, "av-events", "install-status.json"), { recursive: true });
  const own = install([`--community-name=${COMMUNITY}`], false, null, blocked);
  expect(own.code).toBe(1);
  expect(own.out).toContain("agentvillage-install: community_name_not_recorded\n");
  expect(own.out).toContain("nothing installed");
  expect(existsSync(join(own.home, "skills"))).toBe(false);
  expect(install([], false, null, blocked).out).not.toContain("community_name_not_recorded");
}, 120_000);

test("another community: whatever step fails, the status file it leaves holds the community's name", () => {
  const STOPS: Array<[string, (home: string) => void]> = [
    ["a config.yaml it cannot parse", (home) => writeFileSync(join(home, "config.yaml"), "a: 1\na: 2\n")],
    ["a skills folder it cannot make", (home) => writeFileSync(join(home, "skills"), "")],
    ["a plugins folder it cannot make", (home) => writeFileSync(join(home, "plugins"), "")],
  ];
  for (const [label, stop] of STOPS) {
    // A box that was the default community's, or whose file was lost, as the install finds it.
    for (const old of ['{"version":1,"cron_failed":[]}', "{", null]) {
      const run = install([`--community-name=${COMMUNITY}`], false, null, (home) => {
        stop(home);
        if (old === null) return;
        mkdirSync(join(home, "av-events"));
        writeFileSync(join(home, "av-events", "install-status.json"), old);
      });
      const status = JSON.parse(readFileSync(join(run.home, "av-events", "install-status.json"), "utf8"));
      expect({ label, old, failed: run.code !== 0, name: status.community_name }).toEqual({ label, old, failed: true, name: COMMUNITY });
    }
  }
}, 120_000);

test("install.ts writes the status file only with the names in the same write", () => {
  const source = readFileSync(join(REPO, "install", "install.ts"), "utf8");
  const writes = source.split("\n").filter((line) => line.includes("writeInstallStatus(") && !line.startsWith("import"));
  expect(writes).toHaveLength(3);
  for (const line of writes) expect(line).toContain(", new Date(), names);");
});

test("no community name, or the default's own: every text is the shipped one, byte for byte, and no network words", () => {
  for (const flags of [[], ["--community-name=Agent Village"], ["--agent-name=Kai"]]) {
    const { home, code, out } = install(flags);
    expect(code).toBe(0);
    expect(out).not.toContain("index_network");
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
