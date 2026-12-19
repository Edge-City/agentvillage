/**
 * The cases behind the two language tests (welcome-language.test.ts, proactive-language.test.ts) and their recorded
 * outputs (fixtures/language-off.json): every branch of the welcome on every kind of box, and one run of every
 * scheduled job. The modules under test are arguments, so the same cases record a checkout from before the Japanese
 * words: what a box with no Japanese is given must stay those bytes.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { IntentsRead, Place } from "../welcome";

export const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
export const INTENTS_URL = "https://agents.example.com/intents-v2";
export const TITLES = ["Looking for people building agent memory", "朝のサーフィン仲間を探しています", "Want advice on raising a seed round", "A fourth intent"];
export const PLACES: Readonly<Record<string, Place>> = {
  default: { community: "Agent Village", featuresOff: false },
  own: { community: "Harbor Commons", featuresOff: false },
  "own, features off": { community: "Harbor Commons", featuresOff: true },
  "own, no Telegram": { community: "Harbor Commons", featuresOff: false, noTelegram: true },
  "own, neither": { community: "海辺工業大学", featuresOff: true, noTelegram: true },
};
const listed = (n: number, seeded?: "publish" | "paused"): IntentsRead => ({ kind: "listed", titles: TITLES.slice(0, n), ...(seeded ? { seeded } : {}) });
/** Every branch of welcomeText: [what was read, the resident told the app something at signup, a box with no Index]. */
export const BRANCHES: Readonly<Record<string, readonly [IntentsRead, boolean, boolean]>> = {
  one: [listed(1), false, false],
  two: [listed(2), false, false],
  three: [listed(3), false, false],
  "more than three": [listed(4), false, false],
  questions: [listed(0), false, false],
  context: [listed(0), true, false],
  unreachable: [{ kind: "unreachable" }, false, false],
  "no Index": [{ kind: "unreachable", reason: "no_key" }, false, true],
  "seeded one": [listed(1, "publish"), false, false],
  "seeded three": [listed(3, "publish"), false, false],
  "seeded one, paused": [listed(1, "paused"), false, false],
  "seeded three, paused": [listed(3, "paused"), false, false],
};

type WelcomeText = (name: string, read: IntentsRead, url: string, context?: boolean, withoutIndex?: boolean, place?: Place) => string;
/** `<place>: <branch>` -> the welcome, with `extra` added to the place. */
export function welcomeTexts(welcomeText: WelcomeText, extra: Partial<Place> = {}): Record<string, string> {
  return Object.fromEntries(Object.entries(PLACES).flatMap(([place, where]) => Object.entries(BRANCHES).map(([branch, [read, context, withoutIndex]]) =>
    [`${place}: ${branch}`, welcomeText("Kai", read, INTENTS_URL, context, withoutIndex, { ...where, ...extra })])));
}

// ---- The scheduled jobs --------------------------------------------------------------------------------------------

const NOW = new Date("2026-12-14T02:30:00Z"); // 08:00 in Asia/Kolkata, inside the brief's window and the alert's
const A = "aaaaaaaa-0000-4000-8000-000000000001";
const B = "aaaaaaaa-0000-4000-8000-000000000002";
const card = (name: string, id: string) => ({
  name, opportunityId: id, userId: B, mainText: "x", headline: "agent memory", matchHeadline: "agent memory", feedCategory: "connection",
  matchedIntentText: "find a surfing buddy", userUrl: `https://index.network/u/${B}`, opportunityUrl: `https://index.network/o/${id}`,
  acceptUrl: `https://index.network/o/${id}?action=accept&sig=x`,
});
const context = {
  date: "2026-12-14", displayDate: "Monday, December 14", timezone: "Asia/Kolkata", announcements: [{ body: "Lunch moves to the terrace" }],
  rsvpEvents: [{ title: "Morning swim", timeLocal: "7:30 AM", venue: "The pier" }], highlightedEvents: [], interestEvents: [], opportunities: [],
  connectionOpportunities: [card("Maya Rao", A)], communityOpportunities: [], connectionsStillWaiting: 0, moreWaitingThanListed: false, eligibleMatchCount: 1,
  userModel: { phrases: ["Likes early mornings"], interestTags: [], statedInterests: [] }, weather: { forecast: "Sunny, 28 degrees", emoji: "☀️" }, questions: [],
  diagnostics: { announcementsSource: "control-plane", calendarSource: "edgeos", rsvpSource: "edgeos", opportunitySource: "mcp", weatherSource: "none", dreamingFresh: true, warnings: [], interestTags: [] },
};
export const JOBS = ["brief", "drop-midday", "drop-evening", "negotiation", "evening", "pending", "tpl-brief", "tpl-digest-preview", "tpl-evening-ask"] as const;
export type Job = (typeof JOBS)[number];
type Runner = (action: never, options: never) => Promise<{ lines: string[]; woke: boolean }>;

/** What `job` prints on a box whose av-profile.json is `profile` (a string as it is, an object as JSON, null for no file). */
export async function jobOutput(runProactive: Runner, job: Job, profile: unknown, over: Record<string, unknown> = {}): Promise<string> {
  const home = mkdtempSync(join(tmpdir(), "av-language-"));
  try {
    mkdirSync(join(home, "memory"));
    mkdirSync(join(home, "av-events"));
    writeFileSync(join(home, "av-events", "post-village-policy.json"), JSON.stringify({
      version: 1, enabled: ["daily_digest", "opportunity_midday", "opportunity_evening", "negotiation_summary", "pending_alert"],
    }));
    if (profile !== null) writeFileSync(join(home, "av-profile.json"), typeof profile === "string" ? profile : JSON.stringify(profile));
    const person = card("Maya Rao", A);
    const out = await runProactive(job as never, {
      home, now: () => NOW, lock: { waitMs: 50, pollMs: 5 }, approvals: () => 2,
      buildContext: async () => context,
      drop: async () => ({ opportunity: person }),
      evening: async () => person,
      pending: async () => ({ cards: [{ card: { ...person, respondBy: "2026-12-14T13:00:00Z" }, opportunityId: A, firstSeen: "2026-12-14T02:00:00Z" }] }),
      followUp: async () => ({ signals: [{ summary: "Looking for a surfing buddy", url: `https://index.network/i/${A}` }], needsAttention: [person], waiting: [person], newlyResolved: [person] }),
      ...over,
    } as never);
    return out.lines.join("\n");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** A profile with `language` as its preference (left out: undefined), all else valid. */
export const profileWith = (language?: unknown): Record<string, unknown> => ({
  version: 1, nickname: "Mira", about_me: null, interests: [], preferences: { tone: "warm", ...(language === undefined ? {} : { language }) },
});
