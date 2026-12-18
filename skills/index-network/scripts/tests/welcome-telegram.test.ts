/**
 * The welcome on a box that offers no Telegram (no `TELEGRAM_BOT_TOKEN`: box-community.ts telegramOffered, the twin of
 * av-events' `_core.telegram_offered`): the one sentence that names Telegram, "You can also send me Telegram voice
 * notes.", is left out whole, in every branch, and nothing else moves (the intent titles are cut exactly as today).
 * Today's box, and a read that fails, get today's welcome byte for byte (the golden texts).
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type IntentsRead, type Place, TELEGRAM_VOICE_NOTES, TODAYS_PLACE, WELCOME_MAX_CHARS, welcomePlace, welcomeRun, welcomeText,
} from "../welcome";
import golden from "./fixtures/welcome-texts.json";

const URL_ = "https://agents.edgecity.live/intents-v2";
const LINE = `\n${TELEGRAM_VOICE_NOTES}`;
const MEMORY = "Looking for people building agent memory";
const DINNER = "Open to co-hosting a village dinner";
const SURF = "Want a surfing buddy for early mornings";
const RUST = "Hiring a founding engineer who loves Rust";
const SEED = "Want advice on raising a seed round in India";
const NO_TELEGRAM: Place = { ...TODAYS_PLACE, noTelegram: true };

/** Every golden branch, as welcomeText's arguments: [name, read, context]. */
const BRANCHES: Record<keyof typeof golden, [string, IntentsRead, boolean]> = {
  three: ["Mira", { kind: "listed", titles: [MEMORY, DINNER, SURF] }, false],
  moreThanThree: ["Mira", { kind: "listed", titles: [MEMORY, DINNER, SURF, "A fourth intent"] }, false],
  two: ["Edge", { kind: "listed", titles: [MEMORY, DINNER] }, false],
  one: ["Mira", { kind: "listed", titles: [MEMORY] }, false],
  zero: ["Edge", { kind: "listed", titles: [] }, false],
  unreachable: ["Edge", { kind: "unreachable" }, false],
  seededThree: ["Mira", { kind: "listed", titles: [MEMORY, RUST, SEED], seeded: "publish" }, false],
  seededOne: ["Edge", { kind: "listed", titles: [MEMORY], seeded: "publish" }, false],
  seededPausedThree: ["Mira", { kind: "listed", titles: [MEMORY, RUST, SEED], seeded: "paused" }, false],
  seededPausedOne: ["Edge", { kind: "listed", titles: [MEMORY], seeded: "paused" }, false],
  context: ["Edge", { kind: "listed", titles: [] }, true],
};

/** The questions block on a box with no Telegram, exactly. */
const QUESTIONS_NO_TELEGRAM = [
  "What can you ask me?",
  "• Help me follow up with someone I met.",
  "• Help me find people for what I want to do now.",
].join("\n");

test("the sentence is the welcome's only Telegram words, once in every golden text", () => {
  expect(TELEGRAM_VOICE_NOTES).toBe("You can also send me Telegram voice notes.");
  for (const [key, text] of Object.entries(golden)) {
    expect({ key, n: text.split(TELEGRAM_VOICE_NOTES).length - 1 }).toEqual({ key, n: 1 });
    expect({ key, telegram: text.replace(TELEGRAM_VOICE_NOTES, "").includes("Telegram") }).toEqual({ key, telegram: false });
  }
});

test("every branch: today's box is the golden text; no Telegram is the golden text less that one line", () => {
  for (const [key, [name, read, context]] of Object.entries(BRANCHES) as [keyof typeof golden, [string, IntentsRead, boolean]][]) {
    const today = golden[key];
    expect({ key, today: welcomeText(name, read, URL_, context) }).toEqual({ key, today });
    expect({ key, today: welcomeText(name, read, URL_, context, false, { ...TODAYS_PLACE, noTelegram: false }) }).toEqual({ key, today });
    const cut = welcomeText(name, read, URL_, context, false, NO_TELEGRAM);
    expect({ key, cut }).toEqual({ key, cut: today.replace(LINE, "") });
    expect({ key, telegram: cut.includes("Telegram"), blank3: cut.includes("\n\n\n"), questions: cut.includes(`${QUESTIONS_NO_TELEGRAM}\n\nTo complete your onboarding\n`) })
      .toEqual({ key, telegram: false, blank3: false, questions: true });
  }
});

test("a --skip-index box (no intents part), with names and with features off: the same line left out, nothing else", () => {
  for (const place of [TODAYS_PLACE, { community: "Harbor Commons", featuresOff: false }, { community: "Harbor Commons", featuresOff: true }]) {
    for (const name of ["Edge", "Kai"]) {
      const today = welcomeText(name, { kind: "unreachable", reason: "no_key" }, URL_, false, true, place);
      expect(today.split(TELEGRAM_VOICE_NOTES).length - 1).toBe(1);
      expect(welcomeText(name, { kind: "unreachable", reason: "no_key" }, URL_, false, true, { ...place, noTelegram: true }))
        .toBe(today.replace(LINE, ""));
    }
  }
  expect(welcomeText("Kai", { kind: "unreachable", reason: "no_key" }, URL_, false, true, { community: "Harbor Commons", featuresOff: true, noTelegram: true })).toBe([
    "Welcome to Harbor Commons ☀️",
    "I'm Kai, your personal agent in Harbor Commons. It's a pleasure to meet you.",
    QUESTIONS_NO_TELEGRAM,
    "To complete your onboarding\nExplore the Harbor Commons app: https://agents.edgecity.live/\n\n1) Rolodex: browse people and track who you've met.\n2) Send someone a gold star to show gratitude (three per day).",
    "I'm here to help with what matters to you now.",
  ].join("\n\n"));
});

test("long titles are cut exactly as today: the room the line frees is not given to the titles", () => {
  const long = (word: string) => `${word} ${"lorem ipsum dolor sit amet ".repeat(30)}`.trim();
  const read: IntentsRead = { kind: "listed", titles: [long("alpha"), long("beta"), long("gamma")] };
  const today = welcomeText("Mira", read, URL_);
  expect(today.length).toBeLessThanOrEqual(WELCOME_MAX_CHARS);
  expect(today).toContain("…");
  expect(welcomeText("Mira", read, URL_, false, false, NO_TELEGRAM)).toBe(today.replace(LINE, ""));
});

// ---- The run: the box's own read ----------------------------------------------------------------------------------

const VARS = ["TELEGRAM_BOT_TOKEN", "HERMES_HOME", "INDEX_API_KEY", "AV_APP_URL", "AV_CONNECTIONS_URL", "EDGEOS_API_KEY", "AV_COMMUNITY_FEATURES_OFF"];
const saved: Record<string, string | undefined> = {};
let home = "";

beforeEach(() => {
  for (const name of VARS) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
  home = mkdtempSync(join(tmpdir(), "welcome-telegram-"));
  mkdirSync(join(home, "av-events"), { recursive: true });
  // A --skip-index box: no Index call, the welcome without its intents part.
  writeFileSync(join(home, "av-events", "install-status.json"), JSON.stringify({ version: 1, cron_failed: [], index_skipped: true }));
});

afterEach(() => {
  for (const name of VARS) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  rmSync(home, { recursive: true, force: true });
});

const refusing = (async () => {
  throw new Error("no request");
}) as unknown as typeof fetch;
const run = async () => (await welcomeRun(["--home", home, "--draft"], { fetch: refusing, budgetMs: 1000, timeoutMs: 500 })).text;
const todaysSkipIndex = () => welcomeText("Edge", { kind: "unreachable", reason: "no_key" }, URL_, false, true);

test("the run: a token (environment or .env) is today's welcome; none is the welcome less the line", async () => {
  process.env.TELEGRAM_BOT_TOKEN = "placeholder-token";
  expect(welcomePlace(home)).toEqual(TODAYS_PLACE);
  expect(await run()).toBe(todaysSkipIndex());
  delete process.env.TELEGRAM_BOT_TOKEN;
  writeFileSync(join(home, ".env"), "TELEGRAM_BOT_TOKEN=placeholder-token\n");
  expect(await run()).toBe(todaysSkipIndex());
  writeFileSync(join(home, ".env"), "TELEGRAM_BOT_TOKEN=\n");
  expect(welcomePlace(home)).toEqual({ ...TODAYS_PLACE, noTelegram: true });
  expect(await run()).toBe(todaysSkipIndex().replace(LINE, ""));
  rmSync(join(home, ".env"));
  expect(await run()).toBe(todaysSkipIndex().replace(LINE, ""));
  // A blank token in the environment is no token, whatever .env holds.
  process.env.TELEGRAM_BOT_TOKEN = " ";
  writeFileSync(join(home, ".env"), "TELEGRAM_BOT_TOKEN=placeholder-token\n");
  expect(await run()).toBe(todaysSkipIndex().replace(LINE, ""));
});

test("the run: a read that fails is today's welcome", async () => {
  writeFileSync(join(home, ".env"), Buffer.concat([Buffer.from("TELEGRAM_BOT_TOKEN="), Buffer.from([0xff]), Buffer.from("\n")]));
  expect(welcomePlace(home)).toEqual(TODAYS_PLACE);
  expect(await run()).toBe(todaysSkipIndex());
});
