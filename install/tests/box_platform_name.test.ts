/**
 * The platform's own name on a box (box-community.ts platformName): "Agent Village" with the default community's name,
 * "Convene" with a community of its own. No name: every text a box stages, and every job prompt, is the shipped one,
 * byte for byte. A name: the skills and job prompts say "Convene" where they mean the platform (box_place.ts
 * PLATFORM_PHRASES), and "Agent Village" stays only in the marks another program matches byte for byte.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, test } from "bun:test";
import YAML from "yaml";

import {
  DEFAULT_COMMUNITY_NAME, DEFAULT_PLATFORM_NAME, INSTALL_STATUS_FILE, OWN_COMMUNITY_PLATFORM_NAME, platformName, platformWords,
} from "../../skills/agent-profile/scripts/box-community";
import { NO_NAMES, ownCommunityPhrases, placePhrases, PLATFORM_PHRASES, STAGED_PHRASES, stagedPhrasesFor } from "../box_place";
import { DIGEST_CRON_SPECS, readCronPromptBody, templateCronSpec } from "../install_index";
import { isShippedSkillFile } from "../shipped_skill";
import { EVERY_SERVICE, SERVICE_VARS } from "./service_env";

const REPO = join(import.meta.dir, "..", "..");
const COMMUNITY = "Harbor Commons";
const TODAY = /Agent ?Village/;
/** What keeps "Agent Village" on every box: the context tags header and the approvals bot's address. */
const MARKS = ["[Context tags, kept in the Agent Village app]", "https://t.me/AgentVillageApprovalsBot"];
const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "box-platform-"));
  temps.push(dir);
  return dir;
}

/** A box with every service and the opt-in recall skill, installed keyed with `flags`. */
function installed(flags: string[]): string {
  const home = temp();
  const fakeHermes = join(home, "fake-hermes");
  writeFileSync(fakeHermes, "#!/bin/sh\nexit 127\n");
  chmodSync(fakeHermes, 0o755);
  const env: Record<string, string | undefined> = { ...process.env };
  for (const key of [...SERVICE_VARS, "INDEX_API_KEY", "INDEX_MCP_URL", "AV_CONNECTIONS_URL", "AV_APP_URL", "AV_APPROVAL_ENABLED", "AV_PROFILE",
    "AV_MORALMOD_ARM", "AV_SLEEP_MODE", "AV_ELICIT_ENABLED", "AV_INDEX_NETWORK_ID", "TELEGRAM_BOT_API_BASE", "TELEGRAM_BOT_TOKEN",
    "AV_COMMUNITY_TIMEZONE", "HERMES_TIMEZONE"]) delete env[key];
  Object.assign(env, EVERY_SERVICE, { HOME: home, HERMES_HOME: home, HERMES_BIN: fakeHermes, AV_RECALL_ENABLED: "1" });
  const run = Bun.spawnSync({
    cmd: [process.execPath, join(REPO, "install", "install.ts"), "--no-restart", "--skip-crons", "--index-api-key", "ix_box_platform_test", ...flags],
    cwd: REPO, env, stdout: "pipe", stderr: "pipe",
  });
  expect({ code: run.exitCode, stderr: run.stderr.toString() }).toEqual({ code: 0, stderr: run.stderr.toString() });
  return home;
}

const shipped = (key: string): string => readFileSync(join(REPO, key), "utf8");
const withoutMarks = (text: string): string => MARKS.reduce((out, mark) => out.replaceAll(mark, ""), text);
/** Every Markdown file under the staged skills, as `skills/...`. */
const skillTexts = (home: string): string[] => (readdirSync(join(home, "skills"), { recursive: true }) as string[])
  .filter((rel) => rel.endsWith(".md")).map((rel) => join("skills", rel)).sort();
/** Every job that runs a prompt, as a box creates it from its staged skills. */
const PROMPT_JOBS = [...DIGEST_CRON_SPECS, templateCronSpec("brief", "0 9 * * *"), templateCronSpec("digest-preview", "0 9 * * *")]
  .filter((spec) => spec.promptFile);

test("platformName: no name, a refused one or the default's own is Agent Village; a community of its own is Convene", () => {
  const home = temp();
  expect(platformName(home)).toBe(DEFAULT_PLATFORM_NAME);
  mkdirSync(join(home, "av-events"));
  for (const [community, name] of [
    [undefined, "Agent Village"], [DEFAULT_COMMUNITY_NAME, "Agent Village"], ["a/b", "Agent Village"], [7, "Agent Village"],
    [COMMUNITY, "Convene"], ["海辺工業大学", "Convene"], ["Agent Village Two", "Convene"],
  ] as const) {
    writeFileSync(join(home, INSTALL_STATUS_FILE), JSON.stringify({ version: 1, community_name: community, agent_name: "Kai" }));
    expect({ community, name: platformName(home) }).toEqual({ community, name });
  }
});

test("the table: each row is one place of its shipped file, only the name moves, and no mark or address is in it", () => {
  let prompts = 0;
  let skills = 0;
  for (const [key, list] of Object.entries(PLATFORM_PHRASES)) {
    const text = shipped(key);
    const placed = placePhrases(text, list, { community: COMMUNITY, agent: null });
    for (const p of list) {
      expect({ key, line: p.line, count: text.split(p.today).length - 1 }).toEqual({ key, line: p.line, count: 1 });
      expect(p.placed(COMMUNITY, "Kai")).toBe(p.today.replace(/Agent ?Village/g, "Convene"));
      expect({ key, line: p.line, names: TODAY.test(p.today), kept: MARKS.some((mark) => p.today.includes(mark)), url: p.today.includes("://") })
        .toEqual({ key, line: p.line, names: true, kept: false, url: false });
    }
    // Nothing else in the file moved, and the file says "Agent Village" only where every box does.
    expect(placed.replaceAll("Convene", "Agent Village")).toBe(text.replaceAll("AgentVillage Hermes", "Agent Village Hermes")
      .replaceAll("AgentVillage install", "Agent Village install"));
    expect({ key, left: TODAY.exec(withoutMarks(placed))?.[0] ?? null }).toEqual({ key, left: null });
    const changed = text.split("\n").filter((line, i) => line !== placed.split("\n")[i]).length;
    if (key.includes("/prompts/")) prompts += changed;
    else skills += changed;
  }
  expect({ prompts, skills }).toEqual({ prompts: 13, skills: 29 });
});

test("no name, or the default's own: every staged text and job prompt is the shipped one, and none says Convene", () => {
  for (const flags of [[], ["--community-name=Agent Village"]]) {
    const home = installed(flags);
    const texts = skillTexts(home);
    expect(texts.length).toBeGreaterThan(20);
    for (const key of [...Object.keys(PLATFORM_PHRASES), "skills/index-network/SKILL.md"]) expect(texts).toContain(key);
    const standing: [string, string][] = [["SOUL.md", "workspace/SOUL.md"], ["AGENTS.md", "workspace/AGENTS.md"]];
    for (const [staged, source] of [...standing, ...texts.map((key) => [key, key] as [string, string])]) {
      const bytes = readFileSync(join(home, staged));
      const named = flags.length > 0 && (source in STAGED_PHRASES || source === "workspace/AGENTS.md");
      if (!named) expect({ flags, staged, same: bytes.equals(readFileSync(join(REPO, source))) }).toEqual({ flags, staged, same: true });
      expect({ staged, says: bytes.includes("Convene") }).toEqual({ staged, says: false });
    }
    for (const spec of PROMPT_JOBS) {
      expect({ job: spec.name, prompt: readCronPromptBody(spec, join(home, "skills")) }).toEqual({ job: spec.name, prompt: readCronPromptBody(spec, join(REPO, "skills")) });
    }
  }
}, 180_000);

test("a community of its own: the job prompts and the texts say Convene, and Agent Village only in the marks", () => {
  const home = installed([`--community-name=${COMMUNITY}`]);
  for (const spec of PROMPT_JOBS) {
    const prompt = readCronPromptBody(spec, join(home, "skills"));
    expect({ job: spec.name, left: TODAY.exec(withoutMarks(prompt))?.[0] ?? null }).toEqual({ job: spec.name, left: null });
    expect({ job: spec.name, says: prompt.includes("the user's agent in Convene"), community: prompt.includes(COMMUNITY) }).toEqual({ job: spec.name, says: true, community: false });
  }
  for (const key of Object.keys(PLATFORM_PHRASES)) {
    const text = readFileSync(join(home, key), "utf8");
    expect({ key, says: text.includes("Convene") }).toEqual({ key, says: true });
    expect({ key, left: TODAY.exec(withoutMarks(text))?.[0] ?? null }).toEqual({ key, left: null });
  }
  // The marks are there still, as shipped.
  const tools = readFileSync(join(home, "skills/index-network/tools.md"), "utf8");
  for (const mark of MARKS) expect({ mark, n: tools.split(mark).length }).toEqual({ mark, n: shipped("skills/index-network/tools.md").split(mark).length });
  expect(tools).toContain(MARKS[0]!);
  // The brief's front-page line, and where a message link leads.
  expect(readFileSync(join(home, "skills/index-network/prompts/brief.md"), "utf8")).toContain("6. One line: `Convene: ` followed by");
  expect(readFileSync(join(home, "skills/index-network/exemplars.md"), "utf8").split("opens Convene, where one tap accepts and lets you message them.").length - 1).toBe(4);
}, 180_000);

test("a community of its own without Telegram: both tables are placed in each file", () => {
  for (const key of ["exemplars.md", "tools.md", "prompts/brief.md", "prompts/ask-questions.md", "prompts/negotiation-summary.md", "prompts/opportunity-drop.md"]
    .map((rel) => `skills/index-network/${rel}`)) {
    const text = placePhrases(shipped(key), stagedPhrasesFor(join(REPO, key), true)!, { community: COMMUNITY, agent: null, noTelegram: true });
    expect({ key, left: TODAY.exec(withoutMarks(text))?.[0] ?? null, channel: /telegram|lets you message/i.exec(text)?.[0] ?? null }).toEqual({ key, left: null, channel: null });
  }
  const exemplars = placePhrases(shipped("skills/index-network/exemplars.md"), stagedPhrasesFor(join(REPO, "skills/index-network/exemplars.md"), true)!,
    { community: COMMUNITY, agent: null, noTelegram: true });
  expect(exemplars.split("opens Convene, where one tap accepts.\n> - [").length - 1).toBe(4);
});

test("front matter stays valid, a mini-app's skill has no row, and a staged copy is still known as ours", () => {
  for (const [key, list] of Object.entries(PLATFORM_PHRASES)) {
    const placed = placePhrases(shipped(key), list, { community: COMMUNITY, agent: null });
    if (key.endsWith("/SKILL.md")) {
      const meta = YAML.parse(placed.split("\n---\n")[0]!.replace(/^---\n/, "")) as { name: string; description: string };
      expect(key).toBe(`skills/${meta.name}/SKILL.md`);
      expect(meta.description).toBe((YAML.parse(shipped(key).split("\n---\n")[0]!.replace(/^---\n/, "")) as { description: string }).description.replace(/Agent ?Village/g, "Convene"));
    }
    expect(existsSync(join(REPO, "mini-apps", key.split("/")[1]!, "manifest.json"))).toBe(false);
  }
  for (const file of ["edgeos/SKILL.md", "agent-plaza/SKILL.md", "record-intention/SKILL.md"]) {
    const names = { community: COMMUNITY, agent: null };
    const staged = placePhrases(shipped(`skills/${file}`), ownCommunityPhrases()[`skills/${file}`]!, names);
    expect(staged).not.toBe(shipped(`skills/${file}`));
    expect({ file, ours: isShippedSkillFile(file, Buffer.from(staged), [names]) }).toEqual({ file, ours: true });
    expect({ file, ours: isShippedSkillFile(file, Buffer.from(staged), [NO_NAMES]) }).toEqual({ file, ours: false });
  }
  expect(platformWords("Agent Village", DEFAULT_PLATFORM_NAME)).toBe("Agent Village");
  expect(platformWords("Agent Village", OWN_COMMUNITY_PLATFORM_NAME)).toBe("Convene");
});
