/**
 * The idle tail under sleep mode (docs/sleep-mode.md, "The keep-awake lease"): the install writes Hermes's
 * `gateway.scale_to_zero.idle_timeout_minutes` from `AV_IDLE_TAIL_MIN` (the install's own environment), 1 to 120,
 * else 2. With sleep mode off nothing is written.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import YAML from "yaml";

import { DEFAULT_IDLE_TAIL_MIN, IDLE_TAIL_ENV, configureSleepIdleTail } from "../config";

const SAVED = { home: process.env.HERMES_HOME, tail: process.env[IDLE_TAIL_ENV], sleep: process.env.AV_SLEEP_MODE };
let logSpy: ReturnType<typeof spyOn>;
let home: string;

beforeEach(() => {
  logSpy = spyOn(console, "log").mockImplementation(() => {});
  home = mkdtempSync(join(tmpdir(), "agentvillage-idle-tail-"));
  process.env.HERMES_HOME = home;
  delete process.env[IDLE_TAIL_ENV];
  delete process.env.AV_SLEEP_MODE;
});

afterEach(() => {
  logSpy.mockRestore();
  rmSync(home, { recursive: true, force: true });
  for (const [name, value] of [["HERMES_HOME", SAVED.home], [IDLE_TAIL_ENV, SAVED.tail], ["AV_SLEEP_MODE", SAVED.sleep]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const path = () => join(home, "config.yaml");
const config = () => YAML.parse(readFileSync(path(), "utf8"));
const tail = () => config().gateway.scale_to_zero.idle_timeout_minutes;
const logged = () => logSpy.mock.calls.map((c) => String(c[0]));
const warnings = () => logged().filter((line) => line.includes("warning"));

test("the name and the default", () => {
  expect(IDLE_TAIL_ENV).toBe("AV_IDLE_TAIL_MIN");
  expect(DEFAULT_IDLE_TAIL_MIN).toBe(2);
});

test("sleep mode off: nothing is written, the config byte-equal, even with AV_IDLE_TAIL_MIN set", () => {
  const text = "timezone: Asia/Kolkata\ngateway:\n  pairing:\n    global_mode: pair\n";
  writeFileSync(path(), text);
  for (const value of ["5", "", "abc", "0"]) {
    configureSleepIdleTail(false, { [IDLE_TAIL_ENV]: value });
    expect(readFileSync(path(), "utf8")).toBe(text);
  }
  // The default reads the switch: off here (AV_SLEEP_MODE unset), so nothing either.
  process.env[IDLE_TAIL_ENV] = "7";
  configureSleepIdleTail();
  expect(readFileSync(path(), "utf8")).toBe(text);
  rmSync(path());
  configureSleepIdleTail(false, { [IDLE_TAIL_ENV]: "5" });
  expect(existsSync(path())).toBe(false);
  expect(logged()).toEqual([]);
});

test("sleep mode on: a whole number from 1 to 120 is written", () => {
  writeFileSync(path(), "timezone: Asia/Kolkata\n");
  for (const [value, minutes] of [["15", 15], ["1", 1], ["120", 120], ["2", 2], ["45", 45]] as const) {
    configureSleepIdleTail(true, { [IDLE_TAIL_ENV]: value });
    expect(tail()).toBe(minutes);
  }
  expect(warnings()).toEqual([]);
  expect(config().timezone).toBe("Asia/Kolkata");
});

test("sleep mode on: unset or empty writes 2, with no warning", () => {
  configureSleepIdleTail(true, {});
  expect(tail()).toBe(2);
  writeFileSync(path(), "gateway:\n  scale_to_zero:\n    idle_timeout_minutes: 30\n");
  configureSleepIdleTail(true, { [IDLE_TAIL_ENV]: "" });
  expect(tail()).toBe(2);
  expect(warnings()).toEqual([]);
});

test("sleep mode on: anything else writes 2 with one warning line that does not echo the value", () => {
  for (const value of ["0", "121", "abc", "2.5", "-3", "07", " 7", "1e1", "999999999999", "ten"]) {
    logSpy.mockClear();
    writeFileSync(path(), "gateway:\n  scale_to_zero:\n    idle_timeout_minutes: 30\n");
    configureSleepIdleTail(true, { [IDLE_TAIL_ENV]: value });
    expect({ value, minutes: tail() }).toEqual({ value, minutes: 2 });
    // One fixed line, the same for every value: the value itself is never printed.
    expect(warnings()).toEqual(["→ warning: AV_IDLE_TAIL_MIN is not a whole number from 1 to 120; gateway.scale_to_zero.idle_timeout_minutes set to 2"]);
  }
});

test("sleep mode on: the other keys of gateway and of gateway.scale_to_zero are kept; a second run rewrites nothing", () => {
  writeFileSync(path(), YAML.stringify({
    model: "m",
    gateway: { pairing: { global_mode: "pair" }, message_timestamps: { enabled: true }, scale_to_zero: { idle_timeout_minutes: 9, other: "kept" } },
  }));
  configureSleepIdleTail(true, { [IDLE_TAIL_ENV]: "4" });
  expect(config()).toEqual({
    model: "m",
    gateway: { pairing: { global_mode: "pair" }, message_timestamps: { enabled: true }, scale_to_zero: { idle_timeout_minutes: 4, other: "kept" } },
  });
  const once = readFileSync(path(), "utf8");
  writeFileSync(path(), once);
  configureSleepIdleTail(true, { [IDLE_TAIL_ENV]: "4" });
  expect(readFileSync(path(), "utf8")).toBe(once);
});

test("sleep mode on: a gateway.scale_to_zero that is not a mapping is replaced, with a warning", () => {
  writeFileSync(path(), "gateway:\n  scale_to_zero: true\n  pairing:\n    global_mode: pair\n");
  configureSleepIdleTail(true, { [IDLE_TAIL_ENV]: "3" });
  expect(config().gateway).toEqual({ scale_to_zero: { idle_timeout_minutes: 3 }, pairing: { global_mode: "pair" } });
  expect(warnings()).toHaveLength(1);
});

test("the install runs the step, beside the other sleep-mode config steps", () => {
  const install = readFileSync(join(import.meta.dir, "..", "install.ts"), "utf8");
  const at = install.indexOf('keepTelegramBacklogOnColdBoot(sleepModeOn() || relayPilot.state === "on");');
  expect(at).toBeGreaterThan(0);
  expect(install.indexOf("configureSleepIdleTail();")).toBeGreaterThan(at);
});
