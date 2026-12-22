/**
 * A box given a community of its own is given, and told of, only the shared skills whose service it has
 * (community_skills.ts). The default community's boxes, and a box that has every service, are staged as before.
 */
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

import { afterEach, expect, test } from "bun:test";

import { type LeftOut, leftOutPhrases, PLAZA_FILES, SERVICE_SKILLS, skillsNotHere } from "../community_skills";
import { placeAgentsMd, placePhrases, stagedPhrasesFor } from "../box_place";
import { EDGE_SKILL_NAMES } from "../paths";
import { removeLeftOutSkills } from "../skill_copy";
import { withoutIndexSkillLine, withoutIndexWelcome } from "../skip_index";
import { skillsLeftOut } from "../../skills/agent-profile/scripts/box-community";
import { EVERY_SERVICE, SERVICE_VARS } from "./service_env";

const REPO = join(import.meta.dir, "..", "..");
const SKILLS = join(REPO, "skills");
const COMMUNITY = "Harbor Commons";
const OWN = [`--community-name=${COMMUNITY}`, "--agent-name=Kai"];
const OFF = { AV_COMMUNITY_FEATURES_OFF: "1" };
const DIRECTORY = ["edgeos", "rolodex", "gold-stars", "skylight"];
const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "community-skills-"));
  temps.push(dir);
  return dir;
}

function put(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function install(home: string, flags: string[], extra: Record<string, string> = {}): string {
  const fakeHermes = join(home, "fake-hermes");
  if (!existsSync(fakeHermes)) {
    writeFileSync(fakeHermes, "#!/bin/sh\nexit 127\n");
    chmodSync(fakeHermes, 0o755);
  }
  const env: Record<string, string | undefined> = { ...process.env };
  for (const key of [...SERVICE_VARS, "INDEX_API_KEY", "INDEX_MCP_URL", "AV_CONNECTIONS_URL", "AV_APP_URL", "AV_INDEX_NETWORK_ID",
    "AV_APPROVAL_ENABLED", "AV_RECALL_ENABLED", "AV_PROFILE", "AV_MORALMOD_ARM", "AV_SLEEP_MODE", "AV_ELICIT_ENABLED",
    "TELEGRAM_BOT_API_BASE", "TELEGRAM_BOT_TOKEN", "AV_COMMUNITY_TIMEZONE", "HERMES_TIMEZONE"]) delete env[key];
  Object.assign(env, { HOME: home, HERMES_HOME: home, HERMES_BIN: fakeHermes, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" }, extra);
  const run = Bun.spawnSync({
    cmd: [process.execPath, "--no-env-file", join(REPO, "install", "install.ts"), "--no-restart", "--skip-crons", ...flags],
    cwd: REPO, env, stdout: "pipe", stderr: "pipe",
  });
  expect({ code: run.exitCode, err: run.exitCode === 0 ? "" : run.stderr.toString() }).toEqual({ code: 0, err: "" });
  return run.stdout.toString();
}

const listed = (home: string): string[] =>
  readdirSync(join(home, "skills")).filter((name) => existsSync(join(home, "skills", name, "SKILL.md"))).sort();

/** Every file and empty directory of the staged skills and the three standing files, with its bytes. */
function staged(home: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    const names = readdirSync(dir);
    if (names.length === 0) out[`${relative(home, dir)}/`] = "";
    for (const name of names) {
      const path = join(dir, name);
      if (lstatSync(path).isDirectory()) walk(path);
      else out[relative(home, path)] = readFileSync(path, "latin1");
    }
  };
  walk(join(home, "skills"));
  for (const name of ["AGENTS.md", "SOUL.md", "USER.md"]) out[name] = readFileSync(join(home, name), "latin1");
  return out;
}

const status = (home: string) => JSON.parse(readFileSync(join(home, "av-events", "install-status.json"), "utf8")) as Record<string, unknown>;

// ---- How the box knows ---------------------------------------------------------------------------------------------

const ask = (env: Record<string, string>, over: Partial<Parameters<typeof skillsNotHere>[0]> = {}, home = temp()) =>
  skillsNotHere({ home, ownCommunity: true, skipIndex: true, ...over }, env) as readonly string[];

test("a community of its own with none of the services does without all eight; with every one, without none", () => {
  expect(ask(OFF)).toEqual([...SERVICE_SKILLS]);
  expect(ask(EVERY_SERVICE)).toEqual([]);
  expect(ask({ ...EVERY_SERVICE, ...OFF })).toEqual([]);
});

test("the default community is never asked: nothing is left out whatever the box lacks", () => {
  for (const env of [OFF, {}, EVERY_SERVICE]) for (const skipIndex of [true, false]) {
    expect(ask(env, { ownCommunity: false, skipIndex })).toEqual([]);
  }
});

test("each skill follows its own setting, from the environment or the box's .env", () => {
  const rest = (env: Record<string, string>) => ask({ ...EVERY_SERVICE, ...env });
  expect(rest({ EDGEOS_API_KEY: "", ...OFF })).toEqual(DIRECTORY);
  // A missing EdgeOS key alone is not a community without EdgeOS: it may still be on its way.
  expect(rest({ EDGEOS_API_KEY: "" })).toEqual([]);
  expect(rest({ EDGEOS_API_KEY: "", AV_COMMUNITY_FEATURES_OFF: "0" })).toEqual([]);
  for (const name of ["ADMIN_TOKEN", "EDGE_AGENT_CONTROL_PLANE_URL"]) expect(rest({ [name]: "" })).toEqual(["agent-commons", "simocracy"]);
  for (const name of ["TURING_FALLS_AGENT_ID", "TURING_FALLS_CLAIM_TOKEN"]) expect(rest({ [name]: "" })).toEqual(["agent-plaza"]);
  expect(rest({ AV_RECORD_INTENTION: "0" })).toEqual(["record-intention"]);
  // With Index the skill stays: the switch may be turned on without an install.
  expect(ask({ ...EVERY_SERVICE, AV_RECORD_INTENTION: "" }, { skipIndex: false })).toEqual([]);

  const home = temp();
  put(join(home, ".env"), Object.entries(EVERY_SERVICE).map(([name, value]) => `${name}=${value}\n`).join(""));
  expect(ask(OFF, {}, home)).toEqual([]);
});

test("a Plaza packet setting or file keeps the Plaza; the Gold Stars mini-app keeps the three it reads", () => {
  for (const name of ["AGENT_PLAZA_SELFIE_PACKET_URL", "AGENT_PLAZA_SELFIE_PACKET_FILE", "AGENT_PLAZA_SELFIE_ENABLED"]) {
    expect(ask({ ...OFF, [name]: "x" })).not.toContain("agent-plaza");
  }
  for (const file of PLAZA_FILES) {
    const home = temp();
    put(join(home, file), "{}");
    expect({ file, out: ask(OFF, {}, home).includes("agent-plaza") }).toEqual({ file, out: false });
  }
  for (const [text, kept] of [
    ['{"version":1,"apps":[{"id":"gold-stars"}]}', true], ['{"version":1,"apps":[{"id":"zzzbot"}]}', false],
    ['{"version":1,"apps":[]}', false], ["{", true], ['{"version":1}', true],
  ] as const) {
    const home = temp();
    put(join(home, "mini-apps.json"), text);
    const out = ask(OFF, {}, home);
    expect({ text, kept: !["rolodex", "gold-stars", "skylight"].some((name) => out.includes(name)) }).toEqual({ text, kept });
    expect(out).toContain("edgeos");
  }
});

// ---- The words -----------------------------------------------------------------------------------------------------

test("each phrase is in its shipped file exactly once, on its line", () => {
  for (const [file, phrases] of Object.entries(leftOutPhrases())) {
    const text = readFileSync(join(REPO, file), "utf8");
    for (const phrase of phrases) {
      const at = text.indexOf(phrase.today);
      expect({ file, today: phrase.today.slice(0, 60), once: at >= 0 && text.indexOf(phrase.today, at + 1) < 0 })
        .toEqual({ file, today: phrase.today.slice(0, 60), once: true });
      expect({ today: phrase.today.slice(0, 60), line: text.slice(0, at).split("\n").length }).toEqual({ today: phrase.today.slice(0, 60), line: phrase.line });
    }
  }
});

/** What each absent skill or service is called in a standing instruction. */
const NAMES: Record<LeftOut, RegExp> = {
  edgeos: /edgeos|ask_village|RSVP|\*\*Group chat|attendee directory/i, rolodex: /`rolodex|the rolodex|rolodex\.search/i, "gold-stars": /gold.stars/i,
  skylight: /skylight/i, "agent-plaza": /plaza|turing falls/i, "agent-commons": /agent.commons/i, simocracy: /simocracy/i,
  "record-intention": /record_intention|record-intention/i, "index-network": /`index-network`|index-network skill|via Index|rolodex, Index|\(Index\)|from Index/,
};

/** Every set of left-out skills an install can come to. */
function combinations(): LeftOut[][] {
  const groups: LeftOut[][][] = [
    [[], ["edgeos"], ["edgeos", "rolodex", "gold-stars", "skylight"]], [[], ["agent-commons", "simocracy"]], [[], ["agent-plaza"]],
    [[], ["index-network"], ["index-network", "record-intention"]],
  ];
  return groups.reduce<LeftOut[][]>((all, group) => all.flatMap((a) => group.map((b) => [...a, ...b])), [[]]);
}

test("AGENTS.md names no skill left out, in every combination, and still names each one that is there", () => {
  const shippedText = readFileSync(join(REPO, "workspace", "AGENTS.md"), "utf8");
  expect(combinations().length).toBe(36);
  for (const leftOut of combinations()) {
    const base = leftOut.includes("index-network") ? withoutIndexWelcome(withoutIndexSkillLine(shippedText)) : shippedText;
    const text = placeAgentsMd(base, { community: COMMUNITY, agent: null, leftOut }, leftOut.includes("edgeos"));
    for (const [name, pattern] of Object.entries(NAMES)) {
      // The Rolodex's line says "Rolodex and Skylight names": that one is the Rolodex's.
      const read = leftOut.includes("rolodex") ? text : text.replace("Rolodex and Skylight names", "");
      // A lens on Plaza photos, in the line of a skill that is there.
      if (name === "agent-plaza" && !leftOut.includes("simocracy")) continue;
      if (leftOut.includes(name as LeftOut)) expect({ leftOut, name, said: pattern.exec(read)?.[0] ?? null }).toEqual({ leftOut, name, said: null });
      else if (!["gold-stars", "skylight"].includes(name)) expect({ leftOut, name, said: pattern.test(text) }).toEqual({ leftOut, name, said: true });
    }
    expect(text).not.toMatch(/\n\n\n|\(\)|, \)|; ;|  - |\n- \n/);
    // The rule for a photo stays with or without the Plaza.
    expect(text).toContain("A photo is private by default: never identify faces");
    expect(text).toContain("## First-message gates");
  }
});

test("nothing left out, or the default community: every phrase list leaves its file as it was", () => {
  const all = [...SERVICE_SKILLS, "index-network"] as LeftOut[];
  for (const file of Object.keys(leftOutPhrases())) {
    const text = readFileSync(join(REPO, file), "utf8");
    const phrases = leftOutPhrases()[file]!;
    expect(placePhrases(text, phrases, { community: COMMUNITY, agent: "Kai", leftOut: [] })).toBe(text);
    expect(placePhrases(text, phrases, { community: "Agent Village", agent: "Kai", leftOut: all })).toBe(text);
    expect(placePhrases(text, phrases, { community: null, agent: "Kai", leftOut: all })).toBe(text);
    if (file !== "workspace/AGENTS.md") expect(stagedPhrasesFor(join(REPO, file)) ?? []).not.toContain(phrases[0]!);
  }
});

// ---- Through the installer -----------------------------------------------------------------------------------------

test("the default community: every skill and file as shipped, with and without Telegram, whatever the box lacks", () => {
  for (const flags of [[], ["--community-name=Agent Village"], ["--no-telegram"]]) {
    const extra = { ...OFF, ...(flags.includes("--no-telegram") ? {} : { TELEGRAM_BOT_TOKEN: "placeholder" }) };
    const home = temp();
    const out = install(home, ["--skip-index", ...flags], extra);
    expect(listed(home)).toEqual(EDGE_SKILL_NAMES.filter((name) => name !== "index-network").sort());
    expect(out).not.toContain("no service for");
    expect(status(home)).not.toHaveProperty("skills_left_out");
    if (flags.some((flag) => flag.startsWith("--community-name"))) continue; // the name's own phrases, box_names_staged.test.ts
    for (const name of SERVICE_SKILLS) {
      if (flags.includes("--no-telegram") && name === "record-intention") continue; // its Telegram words, box_names_no_telegram.test.ts
      expect({ name, same: readFileSync(join(home, "skills", name, "SKILL.md")).equals(readFileSync(join(SKILLS, name, "SKILL.md"))) }).toEqual({ name, same: true });
    }
    expect(readFileSync(join(home, "SOUL.md"), "utf8")).toBe(readFileSync(join(REPO, "workspace", "SOUL.md"), "utf8"));
    const agents = withoutIndexWelcome(withoutIndexSkillLine(readFileSync(join(REPO, "workspace", "AGENTS.md"), "utf8")));
    expect(readFileSync(join(home, "AGENTS.md"), "utf8")).toBe(agents.split("\n").filter((line) => !line.startsWith("- **Mosaic** — ")).join("\n"));
  }
}, 120_000);

test("none of the services: two skills, no pointer to a file or skill that is not there, and every script still runs", async () => {
  const home = temp();
  const out = install(home, ["--skip-index", "--no-telegram", ...OWN], OFF);
  expect(listed(home)).toEqual(["agent-profile", "token-usage-audit"]);
  expect(readdirSync(join(home, "skills")).sort()).toEqual(["agent-profile", "edgeos", "index-network", "token-usage-audit"]);
  expect(out).toContain(`→ skills this community has no service for: not listed (${SERVICE_SKILLS.join(", ")})`);
  expect(status(home).skills_left_out).toEqual([...SERVICE_SKILLS]);
  expect([...skillsLeftOut(home)]).toEqual([...SERVICE_SKILLS]);

  for (const file of ["AGENTS.md", "SOUL.md"]) {
    const text = readFileSync(join(home, file), "utf8");
    for (const [path] of text.matchAll(/skills\/[A-Za-z0-9_./-]*[A-Za-z0-9_/]/g)) expect({ file, path, there: existsSync(join(home, path)) }).toEqual({ file, path, there: true });
    for (const name of EDGE_SKILL_NAMES) {
      if (!existsSync(join(home, "skills", name, "SKILL.md"))) expect({ file, name, said: text.includes(`\`${name}\``) }).toEqual({ file, name, said: false });
    }
    expect(text).not.toMatch(/simocracy|agent commons|plaza|skylight|edgeos|gold star/i);
  }

  // The scripts other parts run (the welcome, the brief, the name gate, the jobs) resolve everything they import.
  const scripts = ["index-network", "edgeos", "agent-profile"].flatMap((name) => {
    const dir = join(home, "skills", name, "scripts");
    return readdirSync(dir).filter((file) => file.endsWith(".ts")).map((file) => join(dir, file));
  });
  expect(scripts.length).toBeGreaterThan(20);
  const built = await Bun.build({ entrypoints: scripts, target: "bun", packages: "external" });
  expect(built.logs.map(String)).toEqual([]);
  expect(built.success).toBe(true);
  const env = { ...process.env, HOME: home, HERMES_HOME: home, ...OFF };
  for (const script of ["agent-profile/scripts/profile.ts", "index-network/scripts/welcome.ts"]) {
    const run = Bun.spawnSync({ cmd: [process.execPath, "--no-env-file", join(home, "skills", script)], cwd: home, env, stdout: "pipe", stderr: "pipe" });
    expect({ script, code: run.exitCode }).toEqual({ script, code: 0 });
    expect(run.stdout.toString()).toContain("Kai");
    expect(run.stdout.toString()).not.toMatch(/rolodex|gold star|skylight/i);
  }
}, 120_000);

test("no code outside the skills taken away whole reads one of their files", () => {
  const whole = SERVICE_SKILLS.filter((name) => name !== "edgeos");
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (lstatSync(path).isDirectory()) { if (!["tests", "node_modules", "__pycache__", ...whole].includes(name)) walk(path); }
      else if (/\.(ts|py|sh)$/.test(name)) files.push(path);
    }
  };
  for (const root of ["skills", "plugins", "install"]) walk(join(REPO, root));
  expect(files.length).toBeGreaterThan(100);
  const pattern = new RegExp(`["'\`](?:[^"'\`\\s]*/)?(?:${whole.join("|")})/[^"'\`]*["'\`]`);
  const found = files.flatMap((path) => readFileSync(path, "utf8").split("\n")
    .filter((line) => !/^\s*(\*|\/\/|#)/.test(line) && pattern.test(line)).map((line) => `${relative(REPO, path)}: ${line.trim().slice(0, 100)}`));
  // The words lists' own keys, never a read of the staged file.
  expect(found.filter((line) => !line.startsWith("install/box_place.ts: \"skills/") && !line.startsWith("plugins/av-events/_skill_label.py: `python3 "))).toEqual([]);
});

test("a re-install takes the skills away and leaves the resident's own; the keys, when they come, bring them back", () => {
  const home = temp();
  install(home, ["--skip-index", ...OWN], EVERY_SERVICE);
  const every = staged(home);
  expect(listed(home)).toEqual(EDGE_SKILL_NAMES.filter((name) => !["index-network", "edge-india"].includes(name)).sort());
  expect(status(home)).not.toHaveProperty("skills_left_out");

  const own = { "skills/sourdough/SKILL.md": "my own skill\n", "skills/rolodex/my-notes.md": "mine\n", "memory/2026-12-01.md": "a day\n" };
  for (const [path, text] of Object.entries(own)) put(join(home, path), text);
  // The installer keeps the key it was given in the box's .env; the operator takes it out there.
  writeFileSync(join(home, ".env"), readFileSync(join(home, ".env"), "utf8").replace(/^EDGEOS_API_KEY=.*\n?/m, ""));
  const out = install(home, ["--skip-index", ...OWN], OFF);
  expect(listed(home)).toEqual(["agent-profile", "sourdough", "token-usage-audit"]);
  for (const name of SERVICE_SKILLS) expect(out).toContain(`→ removed skill ${name} from ${join(home, "skills")}`);
  for (const [path, text] of Object.entries(own)) expect({ path, text: readFileSync(join(home, path), "utf8") }).toEqual({ path, text });
  expect(readdirSync(join(home, "skills", "rolodex"))).toEqual(["my-notes.md"]);
  expect(existsSync(join(home, "skills", "agent-plaza"))).toBe(false);
  expect(existsSync(join(home, "skills", "edgeos", "scripts", "events.ts"))).toBe(true);

  // Again: nothing left to take away.
  expect(install(home, ["--skip-index", ...OWN], OFF)).not.toContain("→ removed skill");

  install(home, ["--skip-index", ...OWN], EVERY_SERVICE);
  const back = staged(home);
  delete back["skills/sourdough/SKILL.md"];
  delete back["skills/rolodex/my-notes.md"];
  expect(back).toEqual(every);
  expect(status(home)).not.toHaveProperty("skills_left_out");
}, 180_000);

test("another app's address: the words are left out there too", () => {
  const home = temp();
  install(home, ["--skip-index", "--no-telegram", ...OWN], { ...OFF, AV_APP_URL: "https://app.example.org" });
  const plain = temp();
  install(plain, ["--skip-index", "--no-telegram", ...OWN], OFF);
  for (const file of ["AGENTS.md", "SOUL.md"]) {
    expect(readFileSync(join(home, file), "utf8")).toBe(readFileSync(join(plain, file), "utf8").replaceAll("agents.edgecity.live", "app.example.org"));
  }
}, 120_000);

test("the welcome and /village as staged: the community's own app when the box was given one, else no app link", () => {
  for (const [app, own] of [["", true], ["https://app.example.org", true], ["", false]] as const) {
    const home = temp();
    const extra = { ...OFF, ...(app ? { AV_APP_URL: app } : {}) };
    install(home, ["--skip-index", "--no-telegram", ...(own ? OWN : [])], extra);
    const env = { ...process.env, HOME: home, HERMES_HOME: home, TELEGRAM_BOT_TOKEN: "", ...extra };
    const village = Bun.spawnSync({
      cmd: ["python3", "-c", `import importlib.util as u, sys
s = u.spec_from_file_location("av_display", sys.argv[1], submodule_search_locations=[]); m = u.module_from_spec(s); s.loader.exec_module(m)
sys.stdout.reconfigure(encoding="utf-8"); print(m.village_command())`, join(home, "plugins", "av-display", "__init__.py")], cwd: home, env, stdout: "pipe", stderr: "pipe",
    });
    const welcome = Bun.spawnSync({ cmd: [process.execPath, "--no-env-file", join(home, "skills/index-network/scripts/welcome.ts")], cwd: home, env, stdout: "pipe", stderr: "pipe" });
    for (const [what, run, path] of [["/village", village, "/context"], ["welcome", welcome, "/"]] as const) {
      const said = run.stdout.toString();
      expect({ what, app, code: run.exitCode, err: run.exitCode ? run.stderr.toString() : "" }).toEqual({ what, app, code: 0, err: "" });
      expect({ what, app, own, edgeCity: said.includes("edgecity.live") }).toEqual({ what, app, own, edgeCity: !own });
      expect({ what, app, there: said.includes(`https://app.example.org${path}`) }).toEqual({ what, app, there: app !== "" });
    }
  }
}, 120_000);

// ---- What the removal may touch ------------------------------------------------------------------------------------

test("a skill of the same name the resident made since the last install is theirs; a shipped copy is not", () => {
  const root = temp();
  const lines: string[] = [];
  const run = (already: string[]) => removeLeftOutSkills(SKILLS, root, ["skylight", "edgeos"], ["edgeos"], new Set(already), null, (line) => lines.push(line));
  put(join(root, "skylight", "SKILL.md"), "---\nname: skylight\n---\nthe resident's own\n");
  expect(run(["skylight"])).toEqual([]);
  expect(readFileSync(join(root, "skylight", "SKILL.md"), "utf8")).toContain("the resident's own");
  writeFileSync(join(root, "skylight", "SKILL.md"), readFileSync(join(SKILLS, "skylight", "SKILL.md")));
  expect(run(["skylight"])).toEqual(["skylight"]);
  expect(existsSync(join(root, "skylight"))).toBe(false);
  // Before a first such install the file is the last install's, whatever version it was.
  put(join(root, "skylight", "SKILL.md"), "an older release's words\n");
  put(join(root, "edgeos", "SKILL.md"), "an older release's words\n");
  put(join(root, "edgeos", "scripts", "events.ts"), "kept\n");
  expect(run([])).toEqual(["skylight", "edgeos"]);
  expect(readFileSync(join(root, "edgeos", "scripts", "events.ts"), "utf8")).toBe("kept\n");
  expect(lines.length).toBe(3);
});

test("a link is never followed, and a name that is not one plain directory is not acted on", () => {
  const root = temp();
  const elsewhere = temp();
  put(join(elsewhere, "SKILL.md"), "elsewhere\n");
  put(join(elsewhere, "agent_plaza_selfie.py"), "elsewhere\n");
  symlinkSync(elsewhere, join(root, "skylight"));
  put(join(root, "agent-plaza", "SKILL.md"), "x\n");
  symlinkSync(elsewhere, join(root, "agent-plaza", "scripts"));
  expect(removeLeftOutSkills(SKILLS, root, ["skylight", "agent-plaza", "../skills", ""], [], new Set(), null, () => {})).toEqual(["skylight", "agent-plaza"]);
  expect(existsSync(join(root, "skylight"))).toBe(false);
  expect(readdirSync(elsewhere).sort()).toEqual(["SKILL.md", "agent_plaza_selfie.py"]);
  expect(lstatSync(join(root, "agent-plaza", "scripts")).isSymbolicLink()).toBe(true);
});
