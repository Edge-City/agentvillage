/**
 * The welcome's Rolodex and gold stars lines are left out on a box whose install left both skills out for a community of
 * its own (`skills_left_out` in av-events/install-status.json, install/community_skills.ts). On every other box the
 * welcome is the text it was.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, test } from "bun:test";

import { skillsLeftOut } from "../../../agent-profile/scripts/box-community";
import { TODAYS_PLACE, welcomePlace, welcomeText } from "../welcome";

const URL_ = "https://agents.edgecity.live/intents-v2";
const NO_INDEX = { kind: "unreachable", reason: "no_key" } as const;
const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function box(status: string | null): string {
  const home = mkdtempSync(join(tmpdir(), "welcome-skills-"));
  homes.push(home);
  if (status !== null) {
    mkdirSync(join(home, "av-events"));
    writeFileSync(join(home, "av-events", "install-status.json"), status);
  }
  return home;
}

test("the list the installer recorded, or none for anything else", () => {
  expect([...skillsLeftOut(box('{"skills_left_out":["edgeos","rolodex"]}'))]).toEqual(["edgeos", "rolodex"]);
  for (const status of [null, "{", "[]", "{}", '{"skills_left_out":"rolodex"}', '{"skills_left_out":["rolodex",1]}', '{"skills_left_out":null}']) {
    expect({ status, out: [...skillsLeftOut(box(status))] }).toEqual({ status, out: [] });
  }
});

test("only both skills left out takes the two lines away", () => {
  const place = (skills: string[]) => welcomePlace(box(JSON.stringify({ community_name: "Harbor Commons", skills_left_out: skills }))).noRolodex;
  expect(place(["edgeos", "rolodex", "gold-stars", "skylight"])).toBe(true);
  for (const skills of [[], ["edgeos"], ["rolodex"], ["gold-stars", "simocracy"]]) expect({ skills, no: place(skills) }).toEqual({ skills, no: undefined });
});

test("English, word for word: the app's address and no list", () => {
  expect(welcomeText("Kai", NO_INDEX, URL_, false, true, { community: "Harbor Commons", featuresOff: true, noTelegram: true, noRolodex: true })).toBe([
    "Welcome to Harbor Commons ☀️", "",
    "I'm Kai, your personal agent in Harbor Commons. It's a pleasure to meet you.", "",
    "What can you ask me?", "• Help me with what matters to me now.", "",
    "To complete your onboarding", "Explore the Harbor Commons app: https://agents.edgecity.live/", "",
    "I'm here to help with what matters to you now.",
  ].join("\n"));
});

test("Japanese: the steps are gone, and one line stands for the two about people", () => {
  const place = { community: "海辺工業大学", featuresOff: true, noTelegram: true, language: "ja" } as const;
  const before = welcomeText("Kai", NO_INDEX, URL_, false, true, place);
  const after = welcomeText("Kai", NO_INDEX, URL_, false, true, { ...place, noRolodex: true });
  const steps = "\n\n1) Rolodex: 参加している人を見たり、会った人を記録したりできます。\n2) 感謝の気持ちを伝えたい人に、ゴールドスターを送れます（1日3つまで）。";
  expect(before.split(steps).length).toBe(2);
  const people = "• 前に会った人に連絡したいので、手伝ってください。\n• いまやりたいことに合う人を探してください。";
  expect(before.split(people).length).toBe(2);
  expect(after).toBe(before.replace(steps, "").replace(people, "• いまの私にとって大切なことを、手伝ってください。"));
  expect(after).not.toMatch(/Rolodex|ゴールドスター|Skylight/);
});

test("the two lines about people stay while the box has Index or a directory", () => {
  const people = "• Help me follow up with someone I met.\n• Help me find people for what I want to do now.";
  const own = { community: "Harbor Commons", featuresOff: true };
  const index = { kind: "titles", titles: [] as string[] } as unknown as Parameters<typeof welcomeText>[1];
  expect(welcomeText("Kai", index, URL_, false, false, { ...own, noRolodex: true })).toContain(people);
  expect(welcomeText("Kai", NO_INDEX, URL_, false, true, own)).toContain(people);
  expect(welcomeText("Kai", NO_INDEX, URL_, false, true, { ...own, noRolodex: true })).not.toMatch(/people|someone I met/);
});

test("a community of its own with no app address is not sent to Edge City's app", () => {
  const home = (status: object) => box(JSON.stringify(status));
  const saved = process.env.AV_CONNECTIONS_URL;
  delete process.env.AV_CONNECTIONS_URL;
  try {
    expect(welcomePlace(home({ community_name: "Harbor Commons" })).noApp).toBe(true);
    expect(welcomePlace(home({})).noApp).toBeUndefined();
    expect(welcomePlace(home({ community_name: "Agent Village" })).noApp).toBeUndefined();
    process.env.AV_CONNECTIONS_URL = "https://app.example.org/insights";
    expect(welcomePlace(home({ community_name: "Harbor Commons" })).noApp).toBeUndefined();
  } finally {
    if (saved === undefined) delete process.env.AV_CONNECTIONS_URL;
    else process.env.AV_CONNECTIONS_URL = saved;
  }
  const own = { community: "Harbor Commons", featuresOff: true, noTelegram: true, noApp: true };
  // Nothing left under the heading: no heading. With the Rolodex there, the heading and its steps.
  expect(welcomeText("Kai", NO_INDEX, URL_, false, true, { ...own, noRolodex: true })).toBe([
    "Welcome to Harbor Commons ☀️", "",
    "I'm Kai, your personal agent in Harbor Commons. It's a pleasure to meet you.", "",
    "What can you ask me?", "• Help me with what matters to me now.", "",
    "I'm here to help with what matters to you now.",
  ].join("\n"));
  expect(welcomeText("Kai", NO_INDEX, URL_, false, true, own)).toContain("\n\nTo complete your onboarding\n1) Rolodex: ");
});

test("every other box: both lines, and Skylight's where the community has it", () => {
  for (const featuresOff of [false, true]) {
    const text = welcomeText("Edge", NO_INDEX, URL_, false, true, { ...TODAYS_PLACE, featuresOff });
    expect(text).toContain(`: https://agents.edgecity.live/\n\n1) Rolodex: browse people and track who you've met.\n2) Send someone a gold star to show gratitude (three per day).${
      featuresOff ? "" : "\n3) Skylight: make an avatar for me in the virtual village."}\n\nI'm here`);
  }
});
