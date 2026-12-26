/**
 * A box installed with `--skip-index` has no Index server behind it: the installer leaves the Index skill
 * unregistered (`index-network`'s SKILL.md, the file Hermes lists a skill bundle by), leaves `index-links`
 * out of `plugins.enabled`, and drops the `index-network` line from the staged AGENTS.md skill list. Nothing
 * else changes, and without the flag the install is what it was. A re-install moves a box either way.
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, expect, test } from "bun:test";
import YAML from "yaml";

import { EDGE_SKILL_NAMES } from "../paths";
import { copySkillBundles, removeSkillFiles } from "../skill_copy";
import { INDEX_LINKS_PLUGIN } from "../config";
import { AGENTS_INDEX_SKILL_LINE, INDEX_SKILL_ENTRY_FILES, withoutIndexSkillLine, withoutIndexWelcome } from "../skip_index";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SKILLS = join(REPO, "skills");
const SHIPPED_AGENTS = join(REPO, "workspace", "AGENTS.md");
const temps: string[] = [];

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Every file below `root`, as sorted relative paths. */
function walk(root: string): string[] {
  const out: string[] = [];
  const visit = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (lstatSync(path).isDirectory()) visit(path);
      else out.push(relative(root, path));
    }
  };
  if (existsSync(root)) visit(root);
  return out.sort();
}

/** The files of the shipped skill bundles, as `<skill>/<path>`. */
function shippedSkillFiles(): string[] {
  return EDGE_SKILL_NAMES.flatMap((name) => walk(join(SKILLS, name)).map((rel) => join(name, rel))).sort();
}

/** The staged files of the same bundles in a home. */
function stagedSkillFiles(home: string): string[] {
  return EDGE_SKILL_NAMES.flatMap((name) => walk(join(home, "skills", name)).map((rel) => join(name, rel))).sort();
}

/** The bundles Hermes lists: a directory directly under skills/ holding a SKILL.md. */
function listedSkills(home: string): string[] {
  const root = join(home, "skills");
  return readdirSync(root).filter((name) => existsSync(join(root, name, "SKILL.md"))).sort();
}

function enabledPlugins(home: string): string[] {
  const doc = YAML.parse(readFileSync(join(home, "config.yaml"), "utf8")) as { plugins?: { enabled?: string[] } };
  return doc?.plugins?.enabled ?? [];
}

/** One installer run in `home` with a stand-in Hermes that is never there (exit 127), as the other install tests do. */
function install(home: string, flags: string[]): { code: number | null; stdout: string; stderr: string } {
  const fakeHermes = join(home, "fake-hermes");
  if (!existsSync(fakeHermes)) {
    writeFileSync(fakeHermes, "#!/bin/sh\nexit 127\n");
    chmodSync(fakeHermes, 0o755);
  }
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, HERMES_HOME: home, HERMES_BIN: fakeHermes };
  for (const key of ["AV_APP_URL", "AV_APPROVAL_ENABLED", "AV_RECALL_ENABLED", "AV_PROFILE", "INDEX_API_KEY", "AV_MORALMOD_ARM", "AV_SLEEP_MODE", "TELEGRAM_BOT_API_BASE", "AV_ELICIT_ENABLED"]) delete env[key];
  const run = Bun.spawnSync({
    cmd: [process.execPath, join(REPO, "install", "install.ts"), "--no-restart", "--skip-crons", ...flags],
    cwd: REPO,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString() };
}

const SKIP = ["--skip-index"];
// The path without the flag: an Index key on the command line (no Index call: --skip-crons, no Hermes).
const KEYED = ["--index-api-key", "ix_skipindex_test"];

function expectOk(run: { code: number | null; stderr: string }): void {
  expect({ code: run.code, stderr: run.code === 0 ? "" : run.stderr }).toEqual({ code: 0, stderr: "" });
}

/** The post-village audit every install runs before it would restart: a verified box says so in one line. */
function auditStatus(stdout: string): string | null {
  const line = stdout.split("\n").find((l) => l.startsWith("agentvillage-install: post_village_policy="));
  if (!line) return null;
  return (JSON.parse(line.slice("agentvillage-install: post_village_policy=".length)) as { status: string }).status;
}

test("the shipped AGENTS.md lists the Index skill on exactly one line, and the filter takes out only that line", () => {
  const text = readFileSync(SHIPPED_AGENTS, "utf8");
  const lines = text.split("\n");
  expect(lines.filter((line) => line.startsWith(AGENTS_INDEX_SKILL_LINE)).length).toBe(1);
  const out = withoutIndexSkillLine(text);
  expect(out.split("\n")).toEqual(lines.filter((line) => !line.startsWith(AGENTS_INDEX_SKILL_LINE)));
  // Text without the line is returned as it is.
  expect(withoutIndexSkillLine(out)).toBe(out);
  expect(INDEX_SKILL_ENTRY_FILES).toEqual(["index-network/SKILL.md"]);
  expect(INDEX_LINKS_PLUGIN).toBe("index-links");
});

test("copySkillBundles leaves out the named files only; with none named it stages every shipped file", () => {
  const all = temp("skipidx-all-");
  const some = temp("skipidx-some-");
  copySkillBundles(SKILLS, all, undefined, null);
  copySkillBundles(SKILLS, some, undefined, null, INDEX_SKILL_ENTRY_FILES);
  const allFiles = EDGE_SKILL_NAMES.flatMap((name) => walk(join(all, name)).map((rel) => join(name, rel))).sort();
  const someFiles = EDGE_SKILL_NAMES.flatMap((name) => walk(join(some, name)).map((rel) => join(name, rel))).sort();
  expect(allFiles).toEqual(shippedSkillFiles());
  expect(someFiles).toEqual(shippedSkillFiles().filter((rel) => rel !== "index-network/SKILL.md"));
});

test("removeSkillFiles removes a staged entry file, logs it once, and is a no-op when it is gone", () => {
  const root = temp("skipidx-remove-");
  copySkillBundles(SKILLS, root, ["index-network", "edgeos"], null);
  const lines: string[] = [];
  expect(removeSkillFiles(root, INDEX_SKILL_ENTRY_FILES, (l) => lines.push(l))).toEqual(["index-network/SKILL.md"]);
  expect(existsSync(join(root, "index-network", "SKILL.md"))).toBe(false);
  expect(existsSync(join(root, "index-network", "tools.md"))).toBe(true);
  expect(existsSync(join(root, "edgeos", "SKILL.md"))).toBe(true);
  expect(lines.length).toBe(1);
  expect(removeSkillFiles(root, INDEX_SKILL_ENTRY_FILES, (l) => lines.push(l))).toEqual([]);
  expect(lines.length).toBe(1);
});

test("removeSkillFiles refuses a path that is not one plain relative path and removes nothing", () => {
  const base = temp("skipidx-refuse-");
  const root = join(base, "skills");
  mkdirSync(join(root, "edgeos"), { recursive: true });
  writeFileSync(join(root, "edgeos", "SKILL.md"), "kept\n");
  writeFileSync(join(base, "SKILL.md"), "outside\n");
  const lines: string[] = [];
  const asked = ["../SKILL.md", join(root, "edgeos", "SKILL.md"), "SKILL.md", "edgeos/../edgeos/SKILL.md", "edgeos/./SKILL.md", ""];
  expect(removeSkillFiles(root, asked, (l) => lines.push(l))).toEqual([]);
  expect(lines.length).toBe(asked.length);
  for (const line of lines) expect(line).toStartWith("  warning: refused skill file ");
  expect(readFileSync(join(root, "edgeos", "SKILL.md"), "utf8")).toBe("kept\n");
  expect(readFileSync(join(base, "SKILL.md"), "utf8")).toBe("outside\n");
});

test("--skip-index: the Index skill is not listed, index-links is not enabled, AGENTS.md does not list it; the rest is staged", () => {
  const home = temp("skipidx-fresh-");
  const run = install(home, SKIP);
  expectOk(run);

  // Not registered: Hermes lists a bundle by its SKILL.md, and there is none.
  expect(existsSync(join(home, "skills", "index-network", "SKILL.md"))).toBe(false);
  expect(listedSkills(home)).toEqual([...EDGE_SKILL_NAMES].filter((name) => name !== "index-network").sort());
  // Every other shipped file is staged, byte for byte (AV_APP_URL unset): the welcome gate's script and
  // tools.md's shared rules, which AGENTS.md sends every box to, stay.
  expect(stagedSkillFiles(home)).toEqual(shippedSkillFiles().filter((rel) => rel !== "index-network/SKILL.md"));
  for (const rel of stagedSkillFiles(home)) {
    expect({ rel, same: readFileSync(join(home, "skills", rel)).equals(readFileSync(join(SKILLS, rel))) }).toEqual({ rel, same: true });
  }
  expect(existsSync(join(home, "skills", "index-network", "scripts", "welcome.ts"))).toBe(true);
  expect(existsSync(join(home, "skills", "index-network", "tools.md"))).toBe(true);

  // Not enabled: index-links rewrites Index tool results only, and there are none. Its files stay staged, as for ODIN.
  expect(enabledPlugins(home)).not.toContain(INDEX_LINKS_PLUGIN);
  expect(existsSync(join(home, "plugins", INDEX_LINKS_PLUGIN, "__init__.py"))).toBe(true);
  expect(enabledPlugins(home)).toContain("av-events");

  // Not listed in the agent's own instructions: the shipped AGENTS.md less that one line and the fallback welcome's
  // intents part (skip_index_welcome.test.ts), nothing else.
  const shipped = readFileSync(SHIPPED_AGENTS, "utf8");
  expect(readFileSync(join(home, "AGENTS.md"), "utf8")).toBe(withoutIndexWelcome(withoutIndexSkillLine(shipped)));
  expect(readFileSync(join(home, "AGENTS.md"), "utf8")).not.toBe(shipped);
  expect(statSync(join(home, "AGENTS.md")).mode & 0o777).toBe(statSync(SHIPPED_AGENTS).mode & 0o777);
  expect(readFileSync(join(home, "SOUL.md"))).toEqual(readFileSync(join(REPO, "workspace", "SOUL.md")));

  // The self-checks every install runs still pass: the post-village audit, and the status file.
  expect(auditStatus(run.stdout)).not.toBe("unverified");
  expect(auditStatus(run.stdout)).not.toBeNull();
  expect(existsSync(join(home, "av-events", "install-status.json"))).toBe(true);
  expect(run.stdout).not.toContain("bundled skills remain installed");
}, 120_000);

test("without --skip-index: every shipped skill file, the Index skill listed, index-links enabled, AGENTS.md as shipped", () => {
  const home = temp("skipidx-keyed-");
  const run = install(home, KEYED);
  expectOk(run);
  expect(stagedSkillFiles(home)).toEqual(shippedSkillFiles());
  for (const rel of stagedSkillFiles(home)) {
    expect({ rel, same: readFileSync(join(home, "skills", rel)).equals(readFileSync(join(SKILLS, rel))) }).toEqual({ rel, same: true });
  }
  expect(listedSkills(home)).toEqual([...EDGE_SKILL_NAMES].sort());
  expect(enabledPlugins(home)).toContain(INDEX_LINKS_PLUGIN);
  expect(readFileSync(join(home, "AGENTS.md"))).toEqual(readFileSync(SHIPPED_AGENTS));
  expect(run.stdout).not.toContain("--skip-index");
  expect(auditStatus(run.stdout)).not.toBe("unverified");
}, 120_000);

test("a re-install moves a box both ways: keyed, then --skip-index (Index skill gone), then keyed again (back)", () => {
  const home = temp("skipidx-reinstall-");
  expectOk(install(home, KEYED));
  expect(listedSkills(home)).toContain("index-network");
  expect(enabledPlugins(home)).toContain(INDEX_LINKS_PLUGIN);

  const skipped = install(home, SKIP);
  expectOk(skipped);
  expect(existsSync(join(home, "skills", "index-network", "SKILL.md"))).toBe(false);
  expect(listedSkills(home)).not.toContain("index-network");
  expect(enabledPlugins(home)).not.toContain(INDEX_LINKS_PLUGIN);
  expect(readFileSync(join(home, "AGENTS.md"), "utf8")).toBe(withoutIndexWelcome(withoutIndexSkillLine(readFileSync(SHIPPED_AGENTS, "utf8"))));
  expect(skipped.stdout).toContain(`→ removed index-network/SKILL.md from ${join(home, "skills")}`);
  expect(skipped.stdout).toContain(`→ removed plugin ${INDEX_LINKS_PLUGIN} from plugins.enabled (--skip-index)`);
  // Another plugin and a skill the resident added stay.
  expect(enabledPlugins(home)).toContain("av-events");

  // Twice in a row: nothing left to remove, nothing logged as removed.
  const again = install(home, SKIP);
  expectOk(again);
  expect(again.stdout).not.toContain("→ removed index-network/SKILL.md");
  expect(again.stdout).not.toContain(`→ removed plugin ${INDEX_LINKS_PLUGIN}`);

  expectOk(install(home, KEYED));
  expect(readFileSync(join(home, "skills", "index-network", "SKILL.md"))).toEqual(readFileSync(join(SKILLS, "index-network", "SKILL.md")));
  expect(listedSkills(home)).toEqual([...EDGE_SKILL_NAMES].sort());
  expect(enabledPlugins(home)).toContain(INDEX_LINKS_PLUGIN);
  expect(enabledPlugins(home).filter((name) => name === INDEX_LINKS_PLUGIN).length).toBe(1);
  expect(readFileSync(join(home, "AGENTS.md"))).toEqual(readFileSync(SHIPPED_AGENTS));
}, 240_000);

test("--skip-index keeps a skill the resident added and Hermes's own", () => {
  const home = temp("skipidx-own-");
  mkdirSync(join(home, "skills", "resident-notes"), { recursive: true });
  writeFileSync(join(home, "skills", "resident-notes", "SKILL.md"), "---\nname: resident-notes\n---\n");
  expectOk(install(home, SKIP));
  expect(readFileSync(join(home, "skills", "resident-notes", "SKILL.md"), "utf8")).toBe("---\nname: resident-notes\n---\n");
}, 120_000);
