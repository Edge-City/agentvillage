/**
 * How the installer writes `$HERMES_HOME/.env` (install/env.ts): a temporary file in the same folder, then a rename.
 * A write that cannot finish leaves the file as it was, a new file is 0600, and an existing one keeps its mode, its
 * group and a link that stands at its path. Every value here is made up.
 */
import {
  chmodSync, chownSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync,
  symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";

import { upsertEnvVar } from "../env";
import { removeRealTelegramTokens } from "../telegram_relay_pilot";

const INSTALL = join(import.meta.dir, "..");
const work = mkdtempSync(join(tmpdir(), "env-file-"));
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

const envPath = (): string => join(home, ".env");
const mode = (path: string): number => statSync(path).mode & 0o7777;
/** A file longer than the size limit the child below runs under. */
const LONG = `KEEP_ME=1\nFILLER=${"x".repeat(3000)}\n`;

/** Run `code` in a child whose files cannot grow past one block, so a longer write stops part of the way. */
function runWithSmallFiles(code: string): number | null {
  const run = Bun.spawnSync(["bash", "-c", `trap '' XFSZ; ulimit -f 1; exec "$0" -e "$1"`, process.execPath, code], {
    env: { PATH: process.env.PATH ?? "", HOME: work, HERMES_HOME: home }, stdout: "ignore", stderr: "ignore",
  });
  return run.exitCode;
}

test("a write that cannot finish leaves .env as it was, and no other file beside it", () => {
  writeFileSync(envPath(), LONG);
  const code = runWithSmallFiles(
    `const { upsertEnvVar } = await import(${JSON.stringify(join(INSTALL, "env.ts"))}); upsertEnvVar("NEW_KEY", "made-up");`,
  );
  expect(code).not.toBe(0);
  expect(readFileSync(envPath(), "utf8") === LONG).toBe(true);
  expect(readdirSync(home)).toEqual([".env"]);
});

test("a new .env is 0600, whatever the umask", () => {
  const old = process.umask(0o022);
  try {
    upsertEnvVar("NEW_KEY", "made-up");
  } finally {
    process.umask(old);
  }
  expect(readFileSync(envPath(), "utf8")).toBe("NEW_KEY=made-up\n");
  expect(mode(envPath()).toString(8)).toBe("600");
});

test("an existing .env is replaced whole and keeps its mode; the other lines stay", () => {
  writeFileSync(envPath(), "A=1\nB=2\n");
  chmodSync(envPath(), 0o640);
  const before = statSync(envPath()).ino;
  upsertEnvVar("A", "3");
  expect(readFileSync(envPath(), "utf8")).toBe("B=2\nA=3\n");
  expect(mode(envPath()).toString(8)).toBe("640");
  expect(statSync(envPath()).ino).not.toBe(before);
  expect(readdirSync(home)).toEqual([".env"]);
});

test("an existing .env keeps its group", () => {
  writeFileSync(envPath(), "A=1\n");
  const today = statSync(envPath()).gid;
  const other = (process.getgroups?.() ?? []).find((gid) => gid !== today);
  if (other === undefined) return; // this user is in one group only
  chownSync(envPath(), statSync(envPath()).uid, other);
  upsertEnvVar("A", "2");
  expect(statSync(envPath()).gid).toBe(other);
});

test("a link at .env stays a link, and the file it names is the one written", () => {
  const real = join(home, "real");
  mkdirSync(real);
  writeFileSync(join(real, "settings"), "A=1\n");
  symlinkSync(join(real, "settings"), envPath());
  upsertEnvVar("B", "2");
  expect(lstatSync(envPath()).isSymbolicLink()).toBe(true);
  expect(readFileSync(join(real, "settings"), "utf8")).toBe("A=1\nB=2\n");
  expect(readdirSync(real)).toEqual(["settings"]);
});

test("a link at .env whose file is not there yet stays a link, and the file it names is made, 0600", () => {
  mkdirSync(join(home, "real"));
  symlinkSync("next", join(home, "real", "settings")); // a link to a link, each read from its own folder
  symlinkSync(join("real", "settings"), envPath());
  upsertEnvVar("A", "1");
  upsertEnvVar("B", "2");
  expect(lstatSync(envPath()).isSymbolicLink()).toBe(true);
  expect(lstatSync(join(home, "real", "settings")).isSymbolicLink()).toBe(true);
  expect(readFileSync(join(home, "real", "next"), "utf8")).toBe("A=1\nB=2\n");
  expect(mode(join(home, "real", "next")).toString(8)).toBe("600");
  expect(readdirSync(join(home, "real")).sort()).toEqual(["next", "settings"]);
});

test("a link at .env that leads to no folder, or round to itself, is not written and stays as it was", () => {
  for (const to of [join(home, "nowhere", "settings"), envPath()]) {
    rmSync(envPath(), { force: true });
    symlinkSync(to, envPath());
    expect(() => upsertEnvVar("A", "1")).toThrow();
    expect(readlinkSync(envPath())).toBe(to);
    expect(readdirSync(home)).toEqual([".env"]);
  }
});

test("a link to something that is not a file is written to, never replaced", () => {
  symlinkSync("/dev/null", envPath());
  upsertEnvVar("A", "1");
  expect(lstatSync(envPath()).isSymbolicLink()).toBe(true);
  expect(statSync(envPath()).isCharacterDevice()).toBe(true);
  expect(readdirSync(home)).toEqual([".env"]);
});

test("the other lines of .env keep their bytes, UTF-8 or not", () => {
  // The last line is not UTF-8 either, and is the one replaced.
  const kept = Buffer.from("\xef\xbb\xbf# caf\xe9\r\nMY_NOTE=caf\xe9\nMY_\xff=1\nCITY=\xe6\x9d\xb1\xe4\xba\xac\n", "latin1");
  writeFileSync(envPath(), Buffer.concat([kept, Buffer.from("PLACE=caf\xe9\n", "latin1")]));
  upsertEnvVar("PLACE", "caf\u00e9");
  upsertEnvVar("NEW_KEY", "\u6771\u4eac");
  expect(readFileSync(envPath()).equals(Buffer.concat([kept, Buffer.from("PLACE=caf\u00e9\nNEW_KEY=\u6771\u4eac\n")]))).toBe(true);
});

test("the relay pilot's removal of bot token lines writes the same way", () => {
  // Built here, of the real form and made up.
  const token = `1234567890:${"A".repeat(4)}${"b".repeat(31)}`;
  writeFileSync(envPath(), `${LONG}TELEGRAM_BOT_TOKEN=${token}\n`);
  const code = runWithSmallFiles(
    `const { removeRealTelegramTokens } = await import(${JSON.stringify(join(INSTALL, "telegram_relay_pilot.ts"))}); `
      + `removeRealTelegramTokens({ state: "on" });`,
  );
  expect(code).not.toBe(0);
  expect(readFileSync(envPath(), "utf8").endsWith(`TELEGRAM_BOT_TOKEN=${token}\n`)).toBe(true);
  expect(readdirSync(home)).toEqual([".env"]);

  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    chmodSync(envPath(), 0o640);
    expect(removeRealTelegramTokens({ state: "on", base: "https://relay.example" })).toBe(1);
  } finally {
    log.mockRestore();
  }
  expect(readFileSync(envPath(), "utf8") === LONG).toBe(true);
  expect(mode(envPath()).toString(8)).toBe("640");
});
