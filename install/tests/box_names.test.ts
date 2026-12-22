/**
 * A box for another community: `--community-name` and `--agent-name` at install put the community's name and the
 * agent's default name where the welcome and the staged AGENTS.md name them; a community with no EdgeOS features
 * (`AV_COMMUNITY_FEATURES_OFF=1`, no EdgeOS key) gets no Skylight line in the welcome and no Mosaic line in
 * AGENTS.md. No flag and the features on: today's bytes.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, test } from "bun:test";

import {
  DEFAULT_AGENT_NAME, DEFAULT_COMMUNITY_NAME, INSTALL_STATUS_FILE, NAME_MAX, communityFeaturesOff, communityName,
  defaultAgentName, nameProblem, recordedNames,
} from "../../skills/agent-profile/scripts/box-community";
import { promptText } from "../../skills/agent-profile/scripts/profile";
import { INSTALL_STATUS_FILE as WELCOME_STATUS_FILE, TODAYS_PLACE, welcomeRun, welcomeText } from "../../skills/index-network/scripts/welcome";
import { AGENTS_APP_PHRASES, AGENTS_MOSAIC_LINE, AGENTS_PHRASES, placeAgentsMd } from "../box_place";
import { withoutIndexSkillLine, withoutIndexWelcome } from "../skip_index";
import { installStatusPath, recordBoxNamesStatus, writeInstallStatus } from "../install_status";
import { SERVICE_SKILLS } from "../community_skills";

const REPO = join(import.meta.dir, "..", "..");
const SHIPPED_AGENTS = join(REPO, "workspace", "AGENTS.md");
const SKYLIGHT = "3) Skylight: make an avatar for me in the virtual village.";
const COMMUNITY = "Harbor Commons";
const AGENT = "Kai";
const JAPANESE = "海辺の村 みなと";
const VARS = ["INDEX_API_KEY", "INDEX_MCP_URL", "AV_CONNECTIONS_URL", "HERMES_HOME", "AV_APP_URL", "EDGEOS_API_KEY",
  "AV_COMMUNITY_FEATURES_OFF", "AV_COMMUNITY_NAME", "AV_AGENT_NAME"];
const temps: string[] = [];
const saved: Record<string, string | undefined> = {};
for (const name of VARS) saved[name] = process.env[name];

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const name of VARS) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

function temp(prefix: string): string {
  for (const name of VARS) delete process.env[name];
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
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, HERMES_HOME: home, HERMES_BIN: fakeHermes };
  for (const key of [...VARS, "AV_APPROVAL_ENABLED", "AV_RECALL_ENABLED", "AV_PROFILE", "AV_MORALMOD_ARM", "AV_SLEEP_MODE",
    "TELEGRAM_BOT_API_BASE", "AV_ELICIT_ENABLED"]) delete env[key];
  env.HOME = home;
  env.HERMES_HOME = home;
  const run = Bun.spawnSync({
    cmd: [process.execPath, join(REPO, "install", "install.ts"), "--no-restart", "--skip-crons",
      ...(skipIndex ? ["--skip-index"] : ["--index-api-key", "ix_box_names_test"]), ...flags],
    cwd: REPO, env, stdout: "pipe", stderr: "pipe",
  });
  return { code: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString() };
}

/** The welcome a box shows (`--draft`: nothing recorded; no Index key, so no Index request). */
async function welcomeOf(home: string, extraArgs: string[] = []): Promise<string> {
  const refusing = (async () => {
    throw new Error("no request");
  }) as unknown as typeof fetch;
  return (await welcomeRun(["--home", home, "--draft", ...extraArgs], { fetch: refusing, budgetMs: 1000, timeoutMs: 500 })).text;
}

function status(home: string): Record<string, unknown> {
  return JSON.parse(readFileSync(installStatusPath(home), "utf8"));
}

const shipped = () => readFileSync(SHIPPED_AGENTS, "utf8");

// ---- The rule ---------------------------------------------------------------------------------------------------

test("names that pass: any script, the five punctuation marks, single spaces, 60 characters", () => {
  for (const ok of [COMMUNITY, AGENT, JAPANESE, "Ōtautahi", "Café Société", "Saint-Élie", "O'Brien’s Place", "No. 9 Village",
    "Ivy·Hall", "Arts & Letters", "मुंबई", "Ελλάδα", "a", "x".repeat(NAME_MAX), "二〇二七", "Ⅻ Hall", "②"]) {
    expect({ ok, problem: nameProblem(ok) }).toEqual({ ok, problem: null });
  }
});

test("names the check refuses: every forbidden character class, length, spacing, non-text", () => {
  const forbidden = ["*", "_", "[", "]", "(", ")", "<", ">", "`", "#", "|", "\\", "/", ":", "\"", "$", "{", "}"];
  for (const c of forbidden) expect({ c, problem: nameProblem(`Harbor${c}Commons`) }).toEqual({ c, problem: "character" });
  for (const c of ["\n", "\r", "\t", "\u0000", "\u0007", "\u007f", " ", " ", "😀", "!", "?", ",", ";", "@", "%", "=", "+", "~", "^"]) {
    expect({ c, problem: nameProblem(`Harbor${c}Commons`) }).toEqual({ c, problem: "character" });
  }
  expect(nameProblem("")).toBe("empty");
  // Outer whitespace is refused by the check; the installer trims outer spaces before it asks (trimName).
  for (const outer of ["   ", " x", "x ", "  trimmed  ", "\tx", "x\n"]) {
    expect({ outer, problem: nameProblem(outer) }).toEqual({ outer, problem: "outer_space" });
  }
  expect(nameProblem("x".repeat(NAME_MAX + 1))).toBe("too_long");
  expect(nameProblem("海".repeat(NAME_MAX + 1))).toBe("too_long");
  expect(nameProblem("Harbor  Commons")).toBe("double_space");
  // Only the five punctuation marks: not the Japanese middle dot (U+30FB).
  expect(nameProblem("海辺の村・みなと")).toBe("character");
  expect(nameProblem(7)).toBe("not_text");
  // The first character is a letter or a number of any script: never punctuation, a mark or a switch.
  for (const first of ["-wipe-user", "--wipe-user", "'Harbor", "’Harbor", ".Harbor", "·Harbor", "&Harbor", "\u0301Harbor"]) {
    expect({ first, problem: nameProblem(first) }).toEqual({ first, problem: "first_character" });
  }
  for (const first of ["9 Harbor", "海辺", "Éle", "٣ Palms", "〇〇", "Ⅳ", "①"]) expect({ first, problem: nameProblem(first) }).toEqual({ first, problem: null });
});

// The same vectors are held against the control plane's installer-names rule (validName): a name it boots with must
// install here, and a name it refuses must be refused here. Change both lists together.
const PARITY_ACCEPTED = ["Example Community", "千葉工業大学", "〇〇大学", "ⅣLab", "①班", "Kai", "O'Neil & Co."];
const PARITY_REFUSED = ["A\u30FBB", "-x", "--wipe-user", ".x", " x", "a  b", "a/b", "a`b", "", "x".repeat(61)];

test("parity with the control plane's rule: the fixed vector list", () => {
  expect(NAME_MAX).toBe(60);
  for (const name of PARITY_ACCEPTED) expect({ name, ok: nameProblem(name) === null }).toEqual({ name, ok: true });
  for (const name of PARITY_REFUSED) expect({ name, ok: nameProblem(name) === null }).toEqual({ name, ok: false });
});

test("parity at the installer: each accepted vector installs and is recorded as given", () => {
  for (const name of PARITY_ACCEPTED) {
    const home = temp("box-parity-");
    const run = install(home, [`--community-name=${name}`, `--agent-name=${name}`]);
    expect({ name, code: run.code, stderr: run.stderr.includes("_invalid=") }).toEqual({ name, code: 0, stderr: false });
    expect(recordedNames(home)).toEqual({ community: name, agent: name });
  }
}, 180_000);

test("every refused class stops the install before anything is staged, without printing the value", () => {
  // The supported form is one argument, --community-name=<value>; the cases below use it, then the split form.
  const cases: [string, string, string][] = [
    ["--community-name", "-wipe-user", "community_name_invalid=first_character"],
    ["--community-name", "--wipe-user", "community_name_invalid=first_character"],
    ["--agent-name", "-x", "agent_name_invalid=first_character"],
    ["--community-name", "'Harbor", "community_name_invalid=first_character"],
    ["--community-name", ".Harbor", "community_name_invalid=first_character"],
    ["--community-name", "\u0301Harbor", "community_name_invalid=first_character"],
    ["--community-name", "Harbor*Commons", "community_name_invalid=character"],
    ["--community-name", "Harbor[x](y)", "community_name_invalid=character"],
    ["--community-name", "Harbor`#|", "community_name_invalid=character"],
    ["--community-name", "a\\b/c:d", "community_name_invalid=character"],
    ["--community-name", "say \"$x{y}\"", "community_name_invalid=character"],
    ["--community-name", "Harbor<b>", "community_name_invalid=character"],
    ["--community-name", "Harbor_Commons", "community_name_invalid=character"],
    ["--community-name", "line\nbreak", "community_name_invalid=character"],
    ["--community-name", "bell\u0007", "community_name_invalid=character"],
    ["--community-name", "two  spaces", "community_name_invalid=double_space"],
    ["--community-name", "x".repeat(NAME_MAX + 1), "community_name_invalid=too_long"],
    ["--community-name", " ", "community_name_invalid=empty"],
    ["--agent-name", "K*ai", "agent_name_invalid=character"],
    ["--agent-name", "Kai\n# rules", "agent_name_invalid=character"],
  ];
  for (const [flag, value, line] of cases) {
    const home = temp("names-refused-");
    const run = install(home, [`${flag}=${value}`, ...(flag === "--agent-name" ? [`--community-name=${COMMUNITY}`] : [])]);
    expect({ value, code: run.code }).toEqual({ value, code: 1 });
    expect(run.stdout.split("\n")).toContain(`agentvillage-install: ${line}`);
    expect(run.stdout).not.toContain("Edge Hermes installer");
    if (value.trim().length > 3 && value !== "--wipe-user") expect(run.stdout + run.stderr).not.toContain(value);
    for (const name of ["AGENTS.md", "SOUL.md", "skills", "plugins", "config.yaml", "av-events"]) {
      expect({ value, name, there: existsSync(join(home, name)) }).toEqual({ value, name, there: false });
    }
  }
  // The split form is read too, and refuses a value that starts with "-" the same way; a value that is itself a
  // switch ("--wipe-user") is never taken as one.
  for (const [args, line] of [
    [["--community-name", "-x"], "community_name_invalid=first_character"],
    [["--agent-name", "'Kai"], "agent_name_invalid=first_character"],
  ] as [string[], string][]) {
    const home = temp("names-split-");
    const run = install(home, args);
    expect({ args, code: run.code }).toEqual({ args, code: 1 });
    expect(run.stdout.split("\n")).toContain(`agentvillage-install: ${line}`);
    expect(existsSync(join(home, "AGENTS.md"))).toBe(false);
  }
  const split = temp("names-split-switch-");
  expect(install(split, ["--community-name", "--wipe-user"]).code).toBe(1);
  expect(existsSync(join(split, "AGENTS.md"))).toBe(false);
  const ok = temp("names-split-ok-");
  expect(install(ok, ["--community-name", COMMUNITY]).code).toBe(0);
  expect(status(ok).community_name).toBe(COMMUNITY);
}, 240_000);

// ---- No flags: today's bytes --------------------------------------------------------------------------------------

test("no flags, features on: the staged AGENTS.md is the shipped file less only what --skip-index takes out, and the welcome is today's", async () => {
  const home = temp("names-none-");
  const run = install(home, []);
  expect(run.code).toBe(0);
  expect(placeAgentsMd(shipped(), { community: null, agent: null }, false)).toBe(shipped());
  // What main stages under --skip-index, byte for byte; and keyed, the shipped file itself.
  expect(readFileSync(join(home, "AGENTS.md"), "utf8")).toBe(withoutIndexWelcome(withoutIndexSkillLine(shipped())));
  const keyed = temp("names-none-keyed-");
  expect(install(keyed, [], false).code).toBe(0);
  expect(readFileSync(join(keyed, "AGENTS.md"))).toEqual(readFileSync(SHIPPED_AGENTS));
  expect("community_name" in status(home) || "agent_name" in status(home)).toBe(false);
  expect(recordedNames(home)).toEqual({ community: null, agent: null });
  const text = await welcomeOf(home);
  expect(text).toBe(welcomeText("Edge", { kind: "unreachable", reason: "no_key" }, "https://agents.edgecity.live/intents-v2", false, true, TODAYS_PLACE));
  expect(text).toContain("Welcome to Agent Village ☀️");
  expect(text).toContain(SKYLIGHT);
  expect(promptText({ status: "missing", profile: null, dropped: [] }, defaultAgentName(home))).toBe("Your name is Edge. The resident has not given you another name.\n");
}, 120_000);

test("each phrase the installer places stands exactly once in the shipped AGENTS.md, and the Mosaic line once", () => {
  const text = shipped();
  for (const phrase of AGENTS_PHRASES) {
    const today = phrase(DEFAULT_COMMUNITY_NAME, DEFAULT_AGENT_NAME);
    expect({ today, count: text.split(today).length - 1 }).toEqual({ today, count: 1 });
  }
  expect(text.split("\n").filter((line) => line.startsWith(AGENTS_MOSAIC_LINE)).length).toBe(1);
  // Left as they are, on purpose (box_place.ts): the tags header literal; a job's name and the event's name too, unless
  // the community is one of its own, which leaves out the default community's context and skill (ownCommunityPhrases).
  const placed = placeAgentsMd(text, { community: COMMUNITY, agent: AGENT }, false);
  expect(placed).toContain("[Context tags, kept in the Agent Village app]");
  expect(placed).not.toContain("`Edge — knowledge sync`");
  expect(placed).not.toContain("Edge City India");
  expect(placed.split("Agent Village").length - 1).toBe(1);
  const own = placeAgentsMd(text, { community: DEFAULT_COMMUNITY_NAME, agent: AGENT }, false);
  expect(own).toContain("`Edge — knowledge sync`");
  expect(own).toContain("Edge City India");
});

test("the app the resident uses: the community's own when its name was given, the shipped words otherwise", () => {
  const text = shipped();
  for (const phrase of AGENTS_APP_PHRASES) expect({ today: phrase.today, count: text.split(phrase.today).length - 1 }).toEqual({ today: phrase.today, count: 1 });
  const named = placeAgentsMd(text, { community: COMMUNITY, agent: null }, false);
  expect(named).toContain(`their about-me lines from the ${COMMUNITY} app, read by the name gate above.`);
  expect(named).not.toContain("their about-me lines from the Edge City app");
  // The name gate's quoted example of a product name is not the resident's app: it stays, unless the community is one of
  // its own (no "Edge City India" there, ownCommunityPhrases).
  expect(named).toContain("never in a place or product name; the welcome gate");
  expect(placeAgentsMd(text, { community: DEFAULT_COMMUNITY_NAME, agent: null }, false))
    .toContain('never in a place or product name ("Edge City India", "the Edge City app")');
  // Only the agent's name given, or no name at all: the shipped words.
  expect(placeAgentsMd(text, { community: null, agent: AGENT }, false)).toContain("their about-me lines from the Edge City app, read by the name gate above.");
  expect(placeAgentsMd(text, { community: null, agent: null }, false)).toBe(text);
});

// ---- Names ----------------------------------------------------------------------------------------------------------

async function expectNamed(home: string, community: string, agent: string, flags: { community: boolean; agent: boolean }) {
  const s = status(home);
  expect("community_name" in s).toBe(flags.community);
  expect("agent_name" in s).toBe(flags.agent);
  if (flags.community) expect(s.community_name).toBe(community);
  if (flags.agent) expect(s.agent_name).toBe(agent);
  const staged = readFileSync(join(home, "AGENTS.md"), "utf8");
  expect(staged).toContain(`Welcome to ${community} ☀️`);
  expect(staged).toContain(`I'm ${agent}, your personal agent in ${community}. It's a pleasure to meet you.`);
  expect(staged).toContain(`You are **${agent}** (or the name gate's name for you), personal agent to one resident of **${community}**`);
  const text = await welcomeOf(home);
  expect(text).toContain(`Welcome to ${community} ☀️`);
  expect(text).toContain(`I'm ${agent}, your personal agent in ${community}.`);
  // These boxes are told no app address (AV_APP_URL): only the default community's welcome links to Edge City's app.
  expect(text.includes(`Explore the ${community} app: https://agents.edgecity.live/`)).toBe(community === DEFAULT_COMMUNITY_NAME);
  if (community !== DEFAULT_COMMUNITY_NAME) expect(text).not.toMatch(/Agent Village|agents\.edgecity\.live|Explore/);
  expect(text).toContain(SKYLIGHT);
  expect(promptText({ status: "missing", profile: null, dropped: [] }, defaultAgentName(home)).split("\n")[0]).toBe(
    `Your name is ${agent}. The resident has not given you another name.`,
  );
}

test("--community-name alone, --agent-name alone, both, and a Japanese name", async () => {
  let home = temp("names-c-");
  expect(install(home, [`--community-name=${COMMUNITY}`]).code).toBe(0);
  await expectNamed(home, COMMUNITY, "Edge", { community: true, agent: false });

  home = temp("names-a-");
  expect(install(home, [`--agent-name=${AGENT}`]).code).toBe(0);
  await expectNamed(home, "Agent Village", AGENT, { community: false, agent: true });

  home = temp("names-both-");
  expect(install(home, [`--community-name=${COMMUNITY}`, `--agent-name=${AGENT}`]).code).toBe(0);
  await expectNamed(home, COMMUNITY, AGENT, { community: true, agent: true });

  home = temp("names-ja-");
  expect(install(home, [`--community-name=${JAPANESE}`, "--agent-name=カイ"]).code).toBe(0);
  await expectNamed(home, JAPANESE, "カイ", { community: true, agent: true });

  // Outer spaces are trimmed before the check and the record.
  home = temp("names-trim-");
  expect(install(home, [`--community-name=  ${COMMUNITY} `]).code).toBe(0);
  expect(status(home).community_name).toBe(COMMUNITY);
}, 240_000);

test("the resident's nickname still wins over the box's default name", async () => {
  const home = temp("names-nick-");
  expect(install(home, [`--agent-name=${AGENT}`]).code).toBe(0);
  writeFileSync(join(home, "av-profile.json"), JSON.stringify({ version: 1, nickname: "Mira", about_me: "", interests: [], preferences: {} }));
  expect(await welcomeOf(home)).toContain("I'm Mira, your personal agent in Agent Village.");
});

test("the welcome reads the names from the status file only, never from its own arguments or environment", async () => {
  const home = temp("names-source-");
  mkdirSync(join(home, "av-events"));
  writeFileSync(join(home, INSTALL_STATUS_FILE), JSON.stringify({ version: 1, cron_failed: [], community_name: COMMUNITY }));
  process.env.AV_COMMUNITY_NAME = "Other Place";
  process.env.AV_AGENT_NAME = "Other";
  const text = await welcomeOf(home, ["--community-name", "Other Place", "--agent-name", "Other"]);
  expect(text).toContain(`Welcome to ${COMMUNITY} ☀️`);
  expect(text).toContain("I'm Edge, your personal agent");
  expect(text).not.toContain("Other");
});

test("the status file is read strictly: anything but a clean name is today's words", () => {
  expect(WELCOME_STATUS_FILE).toBe(INSTALL_STATUS_FILE);
  for (const bad of [7, null, true, ["Harbor"], { name: "Harbor" }, "", " Harbor", "Harbor ", "Har*bor", "a\nb", "x".repeat(61), "two  spaces"]) {
    const home = temp("names-strict-");
    mkdirSync(join(home, "av-events"));
    writeFileSync(join(home, INSTALL_STATUS_FILE), JSON.stringify({ version: 1, community_name: bad, agent_name: bad }));
    expect({ bad, names: recordedNames(home), c: communityName(home), a: defaultAgentName(home) }).toEqual(
      { bad, names: { community: null, agent: null }, c: "Agent Village", a: "Edge" });
  }
  for (const text of ["{not json", "[1]", "null"]) {
    const home = temp("names-strict-file-");
    mkdirSync(join(home, "av-events"));
    writeFileSync(join(home, INSTALL_STATUS_FILE), text);
    expect(recordedNames(home)).toEqual({ community: null, agent: null });
  }
  expect(recordedNames(temp("names-strict-none-"))).toEqual({ community: null, agent: null });
  // The writer records only what it was given, and a fresh write drops it.
  const home = temp("names-writer-");
  writeInstallStatus(home, []);
  expect(recordBoxNamesStatus(home, { community: COMMUNITY, agent: null })).toBe(true);
  expect(recordedNames(home)).toEqual({ community: COMMUNITY, agent: null });
  writeInstallStatus(home, []);
  expect(recordedNames(home)).toEqual({ community: null, agent: null });
  // One write with the names leaves the bytes the two did; with none, the bytes it always left.
  const at = new Date("2026-12-01T00:00:00Z");
  const bytes = () => readFileSync(join(home, INSTALL_STATUS_FILE), "utf8");
  for (const names of [{ community: COMMUNITY, agent: AGENT }, { community: COMMUNITY, agent: null }, { community: null, agent: AGENT }, { community: null, agent: null }]) {
    writeInstallStatus(home, ["a"], at);
    recordBoxNamesStatus(home, names);
    const two = bytes();
    writeInstallStatus(home, ["a"], at, names);
    expect(bytes()).toBe(two);
  }
  expect(bytes()).toBe('{"version":1,"at":"2026-12-01T00:00:00.000Z","cron_failed":["a"]}\n');
});

// ---- A community with no EdgeOS features -------------------------------------------------------------------------

test("features off: no Skylight line in the welcome, no Mosaic line in AGENTS.md; with and without names; a key wins", async () => {
  for (const flags of [[], [`--community-name=${COMMUNITY}`, `--agent-name=${AGENT}`]]) {
    const home = temp("names-off-");
    writeFileSync(join(home, ".env"), "AV_COMMUNITY_FEATURES_OFF=1\n");
    expect(communityFeaturesOff(home, {})).toBe(true);
    expect(install(home, flags).code).toBe(0);
    const staged = readFileSync(join(home, "AGENTS.md"), "utf8");
    expect(staged).not.toContain(AGENTS_MOSAIC_LINE);
    // A community of its own also does without the skills whose service is not there (community_skills.test.ts).
    const names = flags.length ? { community: COMMUNITY, agent: AGENT, leftOut: [...SERVICE_SKILLS, "index-network" as const] } : { community: null, agent: null };
    // The staged file is today's less the Mosaic line (and the names placed).
    expect(staged).toBe(placeAgentsMd(withoutIndexWelcome(withoutIndexSkillLine(shipped())), names, true));
    expect(placeAgentsMd(shipped(), { community: null, agent: null }, true)).toBe(
      shipped().split("\n").filter((line) => !line.startsWith(AGENTS_MOSAIC_LINE)).join("\n"));
    const text = await welcomeOf(home);
    expect(text).not.toContain("Skylight");
    const on = welcomeText(flags.length ? AGENT : "Edge", { kind: "unreachable", reason: "no_key" }, "https://agents.edgecity.live/intents-v2", false, true,
      { community: flags.length ? COMMUNITY : "Agent Village", featuresOff: false, ...(flags.length ? { noRolodex: true, noApp: true } : {}) });
    expect(text).toBe(on.replace(`\n${SKYLIGHT}`, ""));
  }
  // A configured EdgeOS key wins: the features are on.
  const keyed = temp("names-off-key-");
  writeFileSync(join(keyed, ".env"), "AV_COMMUNITY_FEATURES_OFF=1\nEDGEOS_API_KEY=example-not-a-key\n");
  expect(communityFeaturesOff(keyed, {})).toBe(false);
  expect(await welcomeOf(keyed)).toContain(SKYLIGHT);
  for (const marker of ["0", "true", "", "yes"]) {
    const home = temp("names-off-other-");
    writeFileSync(join(home, ".env"), `AV_COMMUNITY_FEATURES_OFF=${marker}\n`);
    expect({ marker, off: communityFeaturesOff(home, {}) }).toEqual({ marker, off: false });
  }
}, 240_000);

// ---- Re-install ---------------------------------------------------------------------------------------------------

test("a re-install moves a box both ways: names then none (today's words), none then names", async () => {
  const home = temp("names-reinstall-");
  expect(install(home, [`--community-name=${COMMUNITY}`, `--agent-name=${AGENT}`]).code).toBe(0);
  await expectNamed(home, COMMUNITY, AGENT, { community: true, agent: true });
  const plain = install(home, []);
  expect(plain.code).toBe(0);
  expect(recordedNames(home)).toEqual({ community: null, agent: null });
  const text = await welcomeOf(home);
  expect(text).toContain("Welcome to Agent Village ☀️");
  expect(text).toContain("I'm Edge, your personal agent in Agent Village.");
  expect(readFileSync(join(home, "AGENTS.md"), "utf8")).not.toContain(COMMUNITY);
  expect(install(home, [`--community-name=${COMMUNITY}`, `--agent-name=${AGENT}`]).code).toBe(0);
  await expectNamed(home, COMMUNITY, AGENT, { community: true, agent: true });
}, 240_000);

test("the worst case still fits the control plane's welcome bound: 60-character names in any script", () => {
  const wide = "\u{20000}".repeat(NAME_MAX);
  for (const read of [{ kind: "unreachable" as const }, { kind: "listed" as const, titles: [] }, { kind: "listed" as const, titles: ["a".repeat(200), "b".repeat(200), "c".repeat(200), "d"] }]) {
    for (const context of [false, true]) {
      const text = welcomeText(wide, read, "https://agents.edgecity.live/intents-v2", context, false, { community: wide, featuresOff: false });
      expect(text.length).toBeLessThan(2100);
    }
  }
});
