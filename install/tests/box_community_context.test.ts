/**
 * A box given a community of its own (`--community-name` with a name other than the default): the standing
 * instructions it stages (AGENTS.md, SOUL.md, USER.md) say only what is true for any community, from the template
 * workspace/community/context.md, and nothing of the default community's past event in India; the `edge-india` skill
 * is not staged. With no community name (or the default's own name) every staged file is the shipped file, byte for
 * byte, and the `edge-india` skill is staged as before.
 */
import { chmodSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, test } from "bun:test";
import YAML from "yaml";

import { EDGE_SKILL_NAMES } from "../paths";
import { EVERY_SERVICE } from "./service_env";
import { INDEX_SKILL_ENTRY_FILES, withoutIndexSkillLine, withoutIndexWelcome } from "../skip_index";

const REPO = join(import.meta.dir, "..", "..");
const COMMUNITY = "Harbor Commons";
const AGENT = "Kai";
/** The default community's event, place, dates, god agent, knowledge skill and contact address. */
const DEFAULT_COMMUNITY_WORDS = [
  "India", "Goa", "Mandrem", "October 11", "November 1", "has ended", "after the event", "ODIN", "ask_odin",
  "edge-india", "info@edgecity.live",
];
/** The standing instructions a resident box stages from workspace/. */
const STANDING = ["AGENTS.md", "SOUL.md", "USER.md"];
const VARS = ["INDEX_API_KEY", "INDEX_MCP_URL", "AV_CONNECTIONS_URL", "HERMES_HOME", "AV_APP_URL", "EDGEOS_API_KEY",
  "AV_COMMUNITY_FEATURES_OFF", "AV_COMMUNITY_NAME", "AV_AGENT_NAME", "AV_APPROVAL_ENABLED", "AV_RECALL_ENABLED",
  "AV_PROFILE", "AV_MORALMOD_ARM", "AV_SLEEP_MODE", "TELEGRAM_BOT_API_BASE", "AV_ELICIT_ENABLED", "TELEGRAM_BOT_TOKEN",
  "AV_COMMUNITY_TIMEZONE", "HERMES_TIMEZONE"];
const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function install(
  home: string, flags: string[], skipIndex = true, extraEnv: Record<string, string> = {},
): { code: number | null; stdout: string; stderr: string } {
  const fakeHermes = join(home, "fake-hermes");
  if (!existsSync(fakeHermes)) {
    writeFileSync(fakeHermes, "#!/bin/sh\nexit 127\n");
    chmodSync(fakeHermes, 0o755);
  }
  const env: Record<string, string | undefined> = { ...process.env };
  for (const key of VARS) delete env[key];
  Object.assign(env, { HOME: home, HERMES_HOME: home, HERMES_BIN: fakeHermes }, EVERY_SERVICE, extraEnv);
  const run = Bun.spawnSync({
    cmd: [process.execPath, join(REPO, "install", "install.ts"), "--no-restart", "--skip-crons",
      ...(skipIndex ? ["--skip-index"] : ["--index-api-key", "ix_box_community_context_test"]), ...flags],
    cwd: REPO, env, stdout: "pipe", stderr: "pipe",
  });
  return { code: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString() };
}

/** Every file under `dir`, relative, sorted; a symlink is listed, never followed. */
function files(dir: string, prefix = ""): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const rel = prefix ? `${prefix}/${name}` : name;
    const path = join(dir, name);
    return lstatSync(path).isDirectory() ? files(path, rel) : [rel];
  }).sort();
}

/** The body of AGENTS.md's "## Community context" section. */
function contextSection(agents: string): string {
  const start = agents.indexOf("## Community context\n");
  const end = agents.indexOf("\n## ", start + 1);
  expect({ start: start >= 0, end: end > start }).toEqual({ start: true, end: true });
  return agents.slice(start, end);
}

const hits = (text: string): string[] => DEFAULT_COMMUNITY_WORDS.filter((word) => text.includes(word));

// ---- Another community ---------------------------------------------------------------------------------------------

for (const [label, flags, skipIndex] of [
  ["names", [`--community-name=${COMMUNITY}`, `--agent-name=${AGENT}`], true],
  ["names and --no-telegram", [`--community-name=${COMMUNITY}`, `--agent-name=${AGENT}`, "--no-telegram"], true],
  ["names, keyed (the Index skill listed)", [`--community-name=${COMMUNITY}`, `--agent-name=${AGENT}`], false],
  ["the community name alone, split form", ["--community-name", COMMUNITY], true],
] as const) {
  test(`another community (${label}): the standing instructions name it and carry nothing of India; no edge-india skill`, () => {
    const home = temp("box-community-other-");
    const run = install(home, [...flags], skipIndex);
    expect({ code: run.code, stderr: run.stderr }).toEqual({ code: 0, stderr: run.stderr });
    for (const name of STANDING) {
      expect({ name, hits: hits(readFileSync(join(home, name), "utf8")) }).toEqual({ name, hits: [] });
    }
    const agents = readFileSync(join(home, "AGENTS.md"), "utf8");
    const section = contextSection(agents);
    expect(section).toContain(`**${COMMUNITY}**`);
    expect(section.length).toBeLessThan(1200);
    // SOUL.md names the community where the sentence about the default community's event was.
    const plumbing = readFileSync(join(home, "SOUL.md"), "utf8").split("\n").find((line) => line.startsWith("**Never name the plumbing.**"))!;
    expect(plumbing.split(COMMUNITY).length - 1).toBe(2);
    // The template itself is never staged.
    expect(existsSync(join(home, "community"))).toBe(false);
    // The skill is not staged, and the skill list the installer prints does not name it.
    expect(existsSync(join(home, "skills", "edge-india"))).toBe(false);
    expect(run.stdout).not.toContain("edge-india");
    for (const skill of EDGE_SKILL_NAMES.filter((s) => s !== "edge-india")) {
      expect({ skill, there: existsSync(join(home, "skills", skill)) }).toEqual({ skill, there: true });
    }
  }, 120_000);
}

test("another community after a default install: the earlier edge-india skill goes; a default install puts it back", () => {
  const home = temp("box-community-switch-");
  expect(install(home, []).code).toBe(0);
  expect(existsSync(join(home, "skills", "edge-india", "SKILL.md"))).toBe(true);
  const named = install(home, [`--community-name=${COMMUNITY}`]);
  expect(named.code).toBe(0);
  expect(existsSync(join(home, "skills", "edge-india"))).toBe(false);
  expect(hits(readFileSync(join(home, "AGENTS.md"), "utf8"))).toEqual([]);
  expect(install(home, []).code).toBe(0);
  const shipped = readFileSync(join(REPO, "workspace", "AGENTS.md"), "utf8");
  expect(readFileSync(join(home, "AGENTS.md"), "utf8")).toBe(withoutIndexWelcome(withoutIndexSkillLine(shipped)));
  expect(readFileSync(join(home, "SOUL.md")).equals(readFileSync(join(REPO, "workspace", "SOUL.md")))).toBe(true);
  expect(files(join(home, "skills", "edge-india"))).toEqual(files(join(REPO, "skills", "edge-india")));
}, 120_000);

// ---- The default ---------------------------------------------------------------------------------------------------

test("no community name: every staged workspace and skill file is the shipped file, byte for byte, edge-india included", () => {
  for (const skipIndex of [true, false]) {
    const home = temp("box-community-default-");
    const run = install(home, [], skipIndex);
    expect({ code: run.code, stderr: run.stderr }).toEqual({ code: 0, stderr: run.stderr });
    for (const name of STANDING) {
      const shipped = readFileSync(join(REPO, "workspace", name), "utf8");
      // --skip-index leaves the Index skill's line and welcome out of AGENTS.md (skip_index.ts), as before.
      const want = skipIndex && name === "AGENTS.md" ? withoutIndexWelcome(withoutIndexSkillLine(shipped)) : shipped;
      expect({ name, same: readFileSync(join(home, name), "utf8") === want }).toEqual({ name, same: true });
    }
    expect(readdirSync(join(home, "skills")).sort()).toEqual([...EDGE_SKILL_NAMES].sort());
    const leftOut = skipIndex ? new Set<string>(INDEX_SKILL_ENTRY_FILES) : new Set<string>();
    for (const skill of EDGE_SKILL_NAMES) {
      const shipped = files(join(REPO, "skills", skill)).filter((rel) => !leftOut.has(`${skill}/${rel}`));
      expect({ skill, files: files(join(home, "skills", skill)) }).toEqual({ skill, files: shipped });
      for (const rel of shipped) {
        const same = readFileSync(join(home, "skills", skill, rel)).equals(readFileSync(join(REPO, "skills", skill, rel)));
        expect({ file: `${skill}/${rel}`, same }).toEqual({ file: `${skill}/${rel}`, same: true });
      }
    }
    expect(run.stdout).toContain(`/{${EDGE_SKILL_NAMES.join(",")}}`);
    expect(existsSync(join(home, "community"))).toBe(false);
  }
}, 120_000);

test("the default community's own name, given: the default context and the edge-india skill stay", () => {
  const home = temp("box-community-own-default-");
  expect(install(home, ["--community-name=Agent Village", `--agent-name=${AGENT}`]).code).toBe(0);
  const shipped = readFileSync(join(REPO, "workspace", "AGENTS.md"), "utf8");
  expect(contextSection(readFileSync(join(home, "AGENTS.md"), "utf8"))).toBe(contextSection(shipped));
  expect(readFileSync(join(home, "SOUL.md"), "utf8")).toContain("Edge City India ran October 11 to November 1, 2026 and has ended");
  expect(files(join(home, "skills", "edge-india"))).toEqual(files(join(REPO, "skills", "edge-india")));
}, 120_000);

// ---- The box's time zone -------------------------------------------------------------------------------------------

const zoneOf = (home: string): unknown => (YAML.parse(readFileSync(join(home, "config.yaml"), "utf8")) as { timezone?: unknown }).timezone;

test("another community with no zone given: no India zone is written; config.yaml's timezone stays unset", () => {
  const home = temp("box-community-zone-none-");
  const run = install(home, [`--community-name=${COMMUNITY}`]);
  expect(run.code).toBe(0);
  const zone = zoneOf(home);
  expect(zone === undefined || zone === null || zone === "").toBe(true);
  expect(readFileSync(join(home, "config.yaml"), "utf8")).not.toContain("Kolkata");
  expect(run.stdout).not.toContain("Asia/Kolkata");
}, 120_000);

test("another community with its zone given (AV_COMMUNITY_TIMEZONE): that zone, as for any box", () => {
  const home = temp("box-community-zone-given-");
  expect(install(home, [`--community-name=${COMMUNITY}`], true, { AV_COMMUNITY_TIMEZONE: "Asia/Tokyo" }).code).toBe(0);
  expect(zoneOf(home)).toBe("Asia/Tokyo");
}, 120_000);

test("no community name and no zone given: Asia/Kolkata, as before; the default's own name too", () => {
  for (const flags of [[], ["--community-name=Agent Village"]]) {
    const home = temp("box-community-zone-default-");
    expect(install(home, flags).code).toBe(0);
    expect(zoneOf(home)).toBe("Asia/Kolkata");
  }
}, 120_000);

// ---- Research consent in AGENTS.md ---------------------------------------------------------------------------------

test("another community: AGENTS.md says the research choice is made in the community's app, never in chat", () => {
  const home = temp("box-community-consent-");
  expect(install(home, [`--community-name=${COMMUNITY}`]).code).toBe(0);
  const agents = readFileSync(join(home, "AGENTS.md"), "utf8");
  expect(agents).toContain(`Changes happen only in the ${COMMUNITY} app, never in chat.`);
  expect(agents).not.toContain("Research participation panel");
  expect(agents).not.toContain("landing page");
}, 120_000);
