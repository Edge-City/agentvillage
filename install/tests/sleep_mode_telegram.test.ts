import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import YAML from "yaml";

import { SLEEP_MODE_ENV, keepTelegramBacklogOnColdBoot, sleepModeOn } from "../config";

// v3 sleep mode (AV_SLEEP_MODE): the box is stopped or suspended most of the day and a resident's
// message is what wakes it. On a cold start that message is by definition pending, so under sleep
// mode drop_pending_on_cold_boot is forced false, over a hand-set true too. Off (the default), the
// key is written only when absent, as telegram_cold_boot.test.ts pins.

const SAVED = { home: process.env.HERMES_HOME, sleep: process.env[SLEEP_MODE_ENV] };
let logSpy: ReturnType<typeof spyOn>;
let home: string;

beforeEach(() => {
  logSpy = spyOn(console, "log").mockImplementation(() => {});
  home = mkdtempSync(join(tmpdir(), "agentvillage-sleep-telegram-"));
  process.env.HERMES_HOME = home;
  delete process.env[SLEEP_MODE_ENV];
});

afterEach(() => {
  logSpy.mockRestore();
  for (const [name, value] of [["HERMES_HOME", SAVED.home], [SLEEP_MODE_ENV, SAVED.sleep]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function write(doc: unknown): string {
  const path = join(home, "config.yaml");
  writeFileSync(path, YAML.stringify(doc));
  return path;
}

function telegram(path: string): Record<string, unknown> {
  return (YAML.parse(readFileSync(path, "utf8")).platforms as Record<string, Record<string, unknown>>).telegram!;
}

function logged(): string {
  return logSpy.mock.calls.map((c) => String(c[0])).join("\n");
}

test("the switch: unset, blank and unknown words are off; the TRUTHY words are on; the environment beats .env", () => {
  expect(sleepModeOn({})).toBe(false);
  for (const word of ["", "0", "false", "off", "sleep", "enabled"]) expect(sleepModeOn({ [SLEEP_MODE_ENV]: word })).toBe(false);
  for (const word of ["1", "true", "yes", "on", " ON "]) expect(sleepModeOn({ [SLEEP_MODE_ENV]: word })).toBe(true);
  writeFileSync(join(home, ".env"), `${SLEEP_MODE_ENV}=1\n`);
  expect(sleepModeOn({})).toBe(true);
  expect(sleepModeOn({ [SLEEP_MODE_ENV]: "" })).toBe(false);
});

test("sleep mode off: a hand-set true is left as it is (today's behaviour)", () => {
  const path = write({ platforms: { telegram: { extra: { drop_pending_on_cold_boot: true } } } });
  const before = readFileSync(path, "utf8");
  keepTelegramBacklogOnColdBoot(false);
  expect(readFileSync(path, "utf8")).toBe(before);
});

for (const [name, doc] of [
  ["extra true", { platforms: { telegram: { extra: { drop_pending_on_cold_boot: true, disable_link_previews: true } } } }],
  ["extra null", { platforms: { telegram: { extra: { drop_pending_on_cold_boot: null } } } }],
  ["extra string 'false'", { platforms: { telegram: { extra: { drop_pending_on_cold_boot: "false" } } } }],
  ["promoted top-level true", { platforms: { telegram: { drop_pending_on_cold_boot: true, extra: { drop_pending_on_cold_boot: false } } } }],
] as Array<[string, unknown]>) {
  test(`sleep mode on: ${name} is forced to false, other keys kept`, () => {
    const path = write(doc);
    keepTelegramBacklogOnColdBoot(true);
    const tg = telegram(path);
    expect((tg.extra as Record<string, unknown>).drop_pending_on_cold_boot).toBe(false);
    if ("drop_pending_on_cold_boot" in tg) expect(tg.drop_pending_on_cold_boot).toBe(false);
    expect(logged()).toContain("sleep mode");
    if ((doc as any).platforms.telegram.extra?.disable_link_previews) expect((tg.extra as Record<string, unknown>).disable_link_previews).toBe(true);
  });
}

test("sleep mode on: an absent key is written, and a second run leaves the file byte-identical", () => {
  const path = write({ platforms: { telegram: { enabled: true } } });
  keepTelegramBacklogOnColdBoot(true);
  const first = readFileSync(path, "utf8");
  expect((telegram(path).extra as Record<string, unknown>).drop_pending_on_cold_boot).toBe(false);
  keepTelegramBacklogOnColdBoot(true);
  expect(readFileSync(path, "utf8")).toBe(first);
});

test("sleep mode on: no router base_url is ever written (the doorbell keeps Hermes polling Telegram)", () => {
  const path = write({ platforms: { telegram: { extra: { drop_pending_on_cold_boot: true } } } });
  keepTelegramBacklogOnColdBoot(true);
  expect(readFileSync(path, "utf8")).not.toContain("base_url");
});

test("sleep mode on: a top-level telegram block that Hermes reads first is forced too (review S4)", () => {
  const path = write({ telegram: { drop_pending_on_cold_boot: true, extra: { drop_pending_on_cold_boot: true, other: 1 } }, platforms: { telegram: { extra: { drop_pending_on_cold_boot: false } } } });
  keepTelegramBacklogOnColdBoot(true);
  const doc = YAML.parse(readFileSync(path, "utf8"));
  expect(doc.telegram).toEqual({ drop_pending_on_cold_boot: false, extra: { drop_pending_on_cold_boot: false, other: 1 } });
  expect(doc.platforms.telegram.extra.drop_pending_on_cold_boot).toBe(false);
  expect(logged()).toContain("set telegram.extra.drop_pending_on_cold_boot: false (sleep mode");
  // A second run changes nothing.
  const bytes = readFileSync(path, "utf8");
  keepTelegramBacklogOnColdBoot(true);
  expect(readFileSync(path, "utf8")).toBe(bytes);
});

test("sleep mode off: a top-level telegram block is never edited", () => {
  const path = write({ telegram: { extra: { drop_pending_on_cold_boot: true } }, platforms: { telegram: {} } });
  keepTelegramBacklogOnColdBoot(false);
  expect(YAML.parse(readFileSync(path, "utf8")).telegram).toEqual({ extra: { drop_pending_on_cold_boot: true } });
});

test("sleep mode read from .env: the default call forces the key", () => {
  writeFileSync(join(home, ".env"), `${SLEEP_MODE_ENV}=true\n`);
  const path = write({ platforms: { telegram: { extra: { drop_pending_on_cold_boot: true } } } });
  keepTelegramBacklogOnColdBoot();
  expect((telegram(path).extra as Record<string, unknown>).drop_pending_on_cold_boot).toBe(false);
});
