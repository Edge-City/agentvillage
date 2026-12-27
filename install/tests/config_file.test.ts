/**
 * How the installer writes `$HERMES_HOME/config.yaml` (config.ts `writeConfig`): the way it writes `.env`, through
 * env.ts `writeFileWhole`. A write that cannot finish leaves the file as it was, an existing file keeps its mode and a
 * link that stands at its path, and until the rename the old file is there whole. Every value here is made up.
 */
import * as fs from "node:fs";
import {
  chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import YAML from "yaml";

import { writeConfig } from "../config";

const INSTALL = join(import.meta.dir, "..");
const work = mkdtempSync(join(tmpdir(), "config-file-"));
const savedHome = process.env.HERMES_HOME;
let home = "";
let n = 0;

beforeEach(() => {
  home = join(work, `home-${n++}`);
  mkdirSync(home);
  process.env.HERMES_HOME = home;
});
afterEach(() => {
  if (savedHome === undefined) delete process.env.HERMES_HOME;
  else process.env.HERMES_HOME = savedHome;
});
afterAll(() => rmSync(work, { recursive: true, force: true }));

const configPath = (): string => join(home, "config.yaml");
const read = (): string => readFileSync(configPath(), "utf8");
const mode = (path: string): string => (statSync(path).mode & 0o7777).toString(8);
/** A config longer than the size limit the child below runs under, with an Index entry for a step to change. */
const LONG = `filler: ${"x".repeat(3000)}\nmcp_servers:\n  index:\n    url: https://old.example\n`;

/** Every step that writes config.yaml, each through the code an install or a reset runs. */
const WRITERS: [string, string][] = [
  ["an installer step", `(await import(${JSON.stringify(join(INSTALL, "config.ts"))})).setTerminalCwd();`],
  ["the Index step", `process.argv.push("--skip-crons"); `
    + `(await import(${JSON.stringify(join(INSTALL, "install_index.ts"))})).installIndex();`],
  ["a reset", `(await import(${JSON.stringify(join(INSTALL, "reset.ts"))})).resetSteps(false)`
    + `.find(([name]) => name === "removeIndexMcpEntry")[1]();`],
];

/** Run `code` in a child; with `small`, one whose files cannot grow past one block, so a longer write stops part of the way. */
function run(code: string, small: boolean): number | null {
  const limit = small ? "trap '' XFSZ; ulimit -f 1; " : "";
  return Bun.spawnSync(["bash", "-c", `${limit}exec "$0" -e "$1"`, process.execPath, code], {
    env: { PATH: process.env.PATH ?? "", HOME: work, HERMES_HOME: home, INDEX_API_KEY: "made-up-key" }, stdout: "ignore", stderr: "ignore",
  }).exitCode;
}

test.each(WRITERS)("%s: a write that cannot finish leaves config.yaml as it was, and nothing beside it", (_name, code) => {
  writeFileSync(configPath(), LONG);
  expect(run(code, true)).not.toBe(0);
  expect(read() === LONG).toBe(true);
  expect(readdirSync(home).filter((name) => name !== ".env")).toEqual(["config.yaml"]);
});

test.each(WRITERS)("%s: config.yaml is replaced whole and keeps its mode", (_name, code) => {
  writeFileSync(configPath(), LONG);
  chmodSync(configPath(), 0o640);
  const before = statSync(configPath()).ino;
  expect(run(code, false)).toBe(0);
  expect(read() === LONG).toBe(false);
  expect(YAML.parse(read()).filler).toBe("x".repeat(3000));
  expect(mode(configPath())).toBe("640");
  expect(statSync(configPath()).ino).not.toBe(before);
});

test("until the rename a reader finds the old file whole; the new text waits in a private file named like .env's", () => {
  writeFileSync(configPath(), "model: old\n");
  const rename = fs.renameSync;
  const seen: unknown[] = [];
  const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    seen.push([read(), readFileSync(from, "utf8"), mode(String(from)) === mode(configPath()), dirname(String(from)) === dirname(String(to))]);
    // `.env.*` is what the dashboard's file views and the box's copies already keep private.
    expect(basename(String(from))).toStartWith(".env.");
    rename(from, to);
  });
  try {
    writeConfig({ model: "new" });
  } finally {
    spy.mockRestore();
  }
  expect(seen).toEqual([["model: old\n", "model: new\n", true, true]]);
  expect(read()).toBe("model: new\n");
});

test("a link at config.yaml stays a link, and the file it names is the one written", () => {
  const real = join(home, "real");
  mkdirSync(real);
  writeFileSync(join(real, "settings.yaml"), "model: old\n");
  symlinkSync(join(real, "settings.yaml"), configPath());
  writeConfig({ model: "new" });
  expect(lstatSync(configPath()).isSymbolicLink()).toBe(true);
  expect(readFileSync(join(real, "settings.yaml"), "utf8")).toBe("model: new\n");
  expect(readdirSync(real)).toEqual(["settings.yaml"]);
});

test("a new config.yaml is 0600, whatever the umask", () => {
  const old = process.umask(0o022);
  try {
    writeConfig({ model: "new" });
  } finally {
    process.umask(old);
  }
  expect(mode(configPath())).toBe("600");
});
