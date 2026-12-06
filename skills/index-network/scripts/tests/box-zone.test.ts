import { runAllowedProactive } from "./post-village-fixtures";
/**
 * A job's default window is read in the zone Hermes fires the box's schedules
 * in (job-settings.ts boxZone): config.yaml `timezone`, else `HERMES_TIMEZONE`
 * in the tenant's `.env`, else the community's zone. A box in Los Angeles with
 * no community zone set gets its 08:00 brief and its daytime pending alerts;
 * an India box decides exactly as before. The alert's deadline words are in the
 * window's zone with its label; the brief's event times stay in the
 * community's zone with its label. A job with a window takes its day mark on
 * the date in the window's zone; a job without one, on the community's date.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { hermesZone } from "../../../../install/jobs";
import { type BriefOpportunity, type DailyBriefContext, formatVillageTime, selectEvents, villageDate } from "../build-daily-brief-context";
import { DEFAULT_TZ, DEFAULT_WINDOWS, SETTINGS_JOB_KEYS, boxZone, deliveryFor, hermesFiringZone, inWindow, jobSettingsPath, minuteOfDay, readJobSettings } from "../job-settings";
import { pendingAlertZone, respondByText } from "../pending-alert";
import { type ProactiveOptions, RUNS_KEY, dayMarkDate, pendingView, windowDecision } from "../proactive";
import { rc13WindowDecision } from "./fixtures/rc13-decision";

let home: string;
const ENV_KEYS = ["AV_TEAM_TENANT", "AV_PORTAL_URL", "AV_CONNECTIONS_URL", "AV_EVENTS_TOKEN", "AV_EVENTS_ENABLED", "AV_HOOKS_DISABLED", "AV_OUTCOME_TEXT_ASK", "AV_RATE_CARDS", "HERMES_TIMEZONE"];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

beforeAll(() => {
  // Every case below is a box with no community zone set.
  expect(DEFAULT_TZ).toBe("Asia/Kolkata");
});

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "av-box-zone-"));
  mkdirSync(join(home, "memory"), { recursive: true });
  for (const key of ENV_KEYS) delete process.env[key];
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

function config(text: string): void {
  writeFileSync(join(home, "config.yaml"), text);
}

function dotenv(text: string): void {
  writeFileSync(join(home, ".env"), text);
}

function settings(jobs: unknown): void {
  mkdirSync(join(home, "av-events"), { recursive: true });
  writeFileSync(jobSettingsPath(home), typeof jobs === "string" ? jobs : JSON.stringify({ v: 1, jobs }));
}

function state(): Record<string, any> {
  const path = join(home, "memory", "heartbeat-state.json");
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
}

function last(lines: string[]): unknown {
  return JSON.parse(lines[lines.length - 1]);
}

function card(name: string, id: string): BriefOpportunity {
  return { name, opportunityId: id, userUrl: `https://index.network/u/${id}`, opportunityUrl: `https://index.network/o/${id}`, feedCategory: "connection" };
}

/** A community event at 15:00 IST (09:30Z), highlighted. */
const EVENT = { id: "e1", title: "Morning circle", start_time: "2026-12-08T09:30:00Z", end_time: "2026-12-08T10:30:00Z", highlighted: true };

function context(date: string): DailyBriefContext {
  const { highlightedEvents } = selectEvents([EVENT], []);
  return {
    date, displayDate: "Tuesday, December 8", timezone: "Asia/Kolkata", announcements: [], rsvpEvents: [], highlightedEvents, interestEvents: [],
    opportunities: [], connectionOpportunities: [card("Maya Rao", "op1")], communityOpportunities: [], connectionsStillWaiting: 0, moreWaitingThanListed: false,
    eligibleMatchCount: 1, userModel: { phrases: [], interestTags: [] }, weather: null, questions: [],
    diagnostics: { announcementsSource: "control-plane", calendarSource: "edgeos", rsvpSource: "edgeos", opportunitySource: "mcp", weatherSource: "open-meteo", dreamingFresh: true, warnings: [], interestTags: [] },
  } as unknown as DailyBriefContext;
}

function options(now: Date, over: Partial<ProactiveOptions> = {}): ProactiveOptions {
  return {
    home,
    now: () => now,
    lock: { waitMs: 50, pollMs: 5 },
    buildContext: async (opts: { date: string }) => context(opts.date),
    approvals: () => 0,
    ...over,
  } as ProactiveOptions;
}

const PENDING_ID = "ffffffff-0000-4000-8000-000000000001";
function pendingDue(respondBy: string, firstSeen: string) {
  const pendingCard: BriefOpportunity = {
    name: "Asha", status: "pending", opportunityId: PENDING_ID, userUrl: "https://index.network/u/u1",
    acceptUrl: `https://index.network/o/${PENDING_ID}?action=accept&viewer=v1&sig=s1`, respondBy,
  } as BriefOpportunity;
  return { card: pendingCard, opportunityId: PENDING_ID, firstSeen };
}

// Instants on a Los Angeles box (PST, UTC-8, in December), with what they are in India.
/** Mon 7 Dec 08:05 PST; 21:35 IST. */
const LA_0805 = new Date("2026-12-07T16:05:00Z");
/** Mon 7 Dec 13:20 PST; Tue 8 Dec 02:50 IST. */
const LA_1320 = new Date("2026-12-07T21:20:00Z");
/** Mon 7 Dec 03:20 PST; 16:50 IST. */
const LA_0320 = new Date("2026-12-07T11:20:00Z");
/** Mon 7 Dec 10:45 PST; Tue 8 Dec 00:15 IST. */
const LA_1045 = new Date("2026-12-07T18:45:00Z");

describe("(a) a Los Angeles box, no community zone set", () => {
  for (const [how, set] of [
    ["config.yaml timezone", () => config("timezone: America/Los_Angeles\n")],
    ["HERMES_TIMEZONE in .env", () => dotenv("HERMES_TIMEZONE=America/Los_Angeles\n")],
  ] as const) {
    test(`${how}: the brief at 08:05 local is inside its window; the pending alert at 13:20 is inside 08:00-22:00 and at 03:20 outside`, () => {
      set();
      expect(boxZone(home)).toBe("America/Los_Angeles");
      const brief = windowDecision("brief", home, LA_0805);
      expect(brief).toEqual({ delivery: { window: DEFAULT_WINDOWS.brief!, tz: "America/Los_Angeles" }, gated: null });
      expect(windowDecision("pending", home, LA_1320)).toEqual({ delivery: { window: DEFAULT_WINDOWS.pending!, tz: "America/Los_Angeles" }, gated: null });
      expect(windowDecision("pending", home, LA_0320).gated).toEqual({ lines: [JSON.stringify({ wakeAgent: false, reason: "outside-window" })], exitCode: 0, woke: false, reason: "outside-window" });
    });
  }

  test("the trigger itself: the 08:05 brief wakes, and the 03:20 pending run is silent before anything is read", async () => {
    config("timezone: America/Los_Angeles\n");
    expect((await runAllowedProactive("brief", options(LA_0805))).woke).toBe(true);
    let picked = 0;
    const pending = (async () => (picked++, { silent: true, reason: "nothing-new" })) as ProactiveOptions["pending"];
    expect(last((await runAllowedProactive("pending", options(LA_0320, { pending }))).lines)).toEqual({ wakeAgent: false, reason: "outside-window" });
    expect(picked).toBe(0);
  });

  test("the alert's respond-by words are in Los Angeles time with its label, and 'today' is the Los Angeles day", async () => {
    config("timezone: America/Los_Angeles\n");
    expect(pendingAlertZone(home)).toBe("America/Los_Angeles");
    const zone = pendingAlertZone(home);
    // 18:30 PST the same Los Angeles day (08:00 on the 8th in India).
    expect(respondByText("2026-12-08T02:30:00Z", LA_1320, zone)).toBe("by 6:30 pm PST today");
    // 09:00 PST tomorrow is not "today", though it is the same day in India (22:30 IST on the 8th).
    expect(respondByText("2026-12-08T17:00:00Z", LA_1320, zone)).toBe("by Tue 9:00 am PST");
    // Summer: the label follows the season.
    expect(respondByText("2026-07-08T01:30:00Z", new Date("2026-07-07T20:20:00Z"), zone)).toBe("by 6:30 pm PDT today");
    // Through the trigger: the Script Output carries the same words.
    const pending = (async () => ({ cards: [pendingDue("2026-12-08T02:30:00Z", LA_1320.toISOString())] })) as unknown as ProactiveOptions["pending"];
    const woke = await runAllowedProactive("pending", options(LA_1320, { pending }));
    expect(woke.woke).toBe(true);
    const view = JSON.parse(woke.lines.slice(0, -1).join("\n"));
    expect(view.cards.map((c: any) => c.respondBy)).toEqual(["by 6:30 pm PST today"]);
  });

  test("the brief's event time carries the community zone's label, never converted to the box's clock", async () => {
    config("timezone: America/Los_Angeles\n");
    expect(formatVillageTime(EVENT.start_time)).toBe("3:00 PM IST");
    expect(selectEvents([EVENT], []).highlightedEvents[0].timeLocal).toBe("3:00 PM IST");
    const brief = await runAllowedProactive("brief", options(LA_0805));
    expect(brief.woke).toBe(true);
    expect(JSON.parse(brief.lines.slice(0, -1).join("\n")).schedule.highlighted).toEqual([{ title: "Morning circle", time: "3:00 PM IST" }]);
  });

  test("a community zone set elsewhere labels its events with its own zone (a process of its own: the zone is read at load)", () => {
    const code = `const b = await import(${JSON.stringify(join(import.meta.dir, "..", "build-daily-brief-context.ts"))}); console.log(JSON.stringify([b.formatVillageTime("2026-12-08T17:30:00Z"), b.formatVillageTime("2026-07-08T16:30:00Z")]));`;
    const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "AV_COMMUNITY_TIMEZONE" && k !== "HERMES_HOME")) as Record<string, string>;
    const run = spawnSync(process.execPath, ["-e", code], { env: { ...base, AV_COMMUNITY_TIMEZONE: "America/Los_Angeles" }, encoding: "utf8", timeout: 30_000 });
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout.trim().split("\n").at(-1)!)).toEqual(["9:30 AM PST", "9:30 AM PDT"]);
  });
});

describe("(b) an India box (Hermes zone Asia/Kolkata, no community zone): the same decisions at the same instants", () => {
  /** Today's rule, written out: a default window read in Asia/Kolkata. */
  const before = (key: (typeof SETTINGS_JOB_KEYS)[number], now: Date): string | null => {
    const window = DEFAULT_WINDOWS[key];
    return window && !inWindow(minuteOfDay(now, "Asia/Kolkata"), window) ? "outside-window" : null;
  };

  for (const [how, set] of [
    ["config.yaml timezone: Asia/Kolkata", () => config("timezone: Asia/Kolkata\n")],
    ["config.yaml timezone: Asia/Calcutta (the installer's other spelling)", () => config("timezone: Asia/Calcutta\n")],
    ["HERMES_TIMEZONE=Asia/Kolkata in .env", () => dotenv("HERMES_TIMEZONE=Asia/Kolkata\n")],
    ["no zone set at all", () => {}],
  ] as const) {
    test(`${how}: every job, every 10 minutes over two days, the same Delivery and gate as before; rc13's brief unchanged`, () => {
      set();
      const absent = readJobSettings(home);
      let gated = 0;
      for (let t = Date.UTC(2026, 11, 6, 0, 0); t < Date.UTC(2026, 11, 8, 0, 0); t += 600_000) {
        const now = new Date(t);
        for (const key of SETTINGS_JOB_KEYS) {
          const live = windowDecision(key as any, home, now);
          // Byte-equal to the old deliveryFor's output (the zone read once at load), and to today's rule.
          if (JSON.stringify(live.delivery) !== JSON.stringify(deliveryFor(key, absent))) throw new Error(`${key} delivery differs at ${now.toISOString()}`);
          if (JSON.stringify(live.delivery) !== JSON.stringify({ window: DEFAULT_WINDOWS[key] ?? null, tz: "Asia/Kolkata" })) throw new Error(`${key} delivery not today's at ${now.toISOString()}`);
          if ((live.gated?.reason ?? null) !== before(key, now)) throw new Error(`${key} gate differs at ${now.toISOString()}`);
          if (live.gated) gated++;
        }
        for (const key of ["brief", "drop-midday", "drop-evening", "negotiation", "evening"] as const) {
          if ((windowDecision(key, home, now).gated?.reason ?? null) !== rc13WindowDecision(key, now)) throw new Error(`${key} differs from rc13 at ${now.toISOString()}`);
        }
      }
      // brief and tpl-brief closed 18 h a day, pending 10 h a day, over two days.
      expect(gated).toBe(2 * (2 * 18 * 6 + 10 * 6));
    });
  }

  test("a settings file (an entry with a window and no zone, an invalid one) reads its windows in Asia/Kolkata, as before", () => {
    config("timezone: Asia/Kolkata\n");
    settings({ brief: { window: "06:30-09:00" }, "drop-midday": { window: "nope" } });
    const read = readJobSettings(home);
    expect(windowDecision("brief", home, LA_0805).delivery).toEqual({ window: { start: 390, end: 540 }, tz: "Asia/Kolkata", settings: "custom" });
    expect(windowDecision("drop-midday", home, LA_0805).delivery).toEqual({ window: null, tz: "Asia/Kolkata", settings: "invalid:window", hold: true });
    for (const key of SETTINGS_JOB_KEYS) expect(deliveryFor(key, read, home)).toEqual(deliveryFor(key, read));
  });

  test("the only India-visible text that changes is the ruled label: pinned outputs from before, byte-equal but for ` IST`", () => {
    config("timezone: Asia/Kolkata\n");
    const zone = pendingAlertZone(home);
    expect(zone).toBe("Asia/Kolkata");
    // Monday 2026-10-12 15:00 IST; the outputs before this change, as its tests pinned them.
    const now = new Date("2026-10-12T09:30:00Z");
    const pinned: Array<[string, string]> = [
      ["2026-10-12T13:00:00Z", "by 6:30 pm today"],
      ["2026-10-16T13:00:00Z", "by Fri 6:30 pm"],
      ["2026-10-18T13:00:00Z", "by Sun 6:30 pm"],
      ["2026-10-19T13:00:00Z", "by Mon 19 Oct 6:30 pm"],
      ["2026-10-30T13:00:00Z", "by Fri 30 Oct 6:30 pm"],
      ["2026-10-12T19:00:00Z", "by Tue 12:30 am"],
    ];
    for (const [deadline, old] of pinned) {
      const labelled = old.replace(/ (am|pm)\b/, " $1 IST");
      expect({ deadline, got: respondByText(deadline, now, zone) }).toEqual({ deadline, got: labelled });
      expect(respondByText(deadline, now)).toBe(labelled);
      expect(labelled.replace(" IST", "")).toBe(old);
    }
    // The pending alert's Script Output: the old view, its respondBy with the label.
    const due = pendingDue("2026-10-12T13:00:00Z", now.toISOString());
    const view = pendingView([due], now, zone).view as Record<string, any>;
    const old = {
      job: "pending-opportunity",
      cards: [{
        name: "Asha",
        profileUrl: "https://agents.edgecity.live/rolodex?person=u1",
        appUrl: `https://agents.edgecity.live/intents-v2?opportunity=${PENDING_ID}`,
        acceptUrl: `https://agents.edgecity.live/intro/${PENDING_ID}?via=agent`,
        opportunityId: PENDING_ID,
        firstSeen: now.toISOString(),
        respondBy: "by 6:30 pm today",
      }],
    };
    expect(JSON.stringify(view)).toBe(JSON.stringify(old).replace('"by 6:30 pm today"', '"by 6:30 pm IST today"'));
    // The brief's event times, before: "10:00 PM", "9:00 AM", "3:00 PM".
    for (const [iso, oldTime] of [["2026-10-15T16:30:00Z", "10:00 PM"], ["2026-10-16T03:30:00Z", "9:00 AM"], [EVENT.start_time, "3:00 PM"]]) {
      expect(formatVillageTime(iso)).toBe(`${oldTime} IST`);
    }
  });
});

describe("(c) precedence", () => {
  test("a job's own tz still wins over the box's zone", () => {
    config("timezone: America/Los_Angeles\n");
    settings({ pending: { tz: "Asia/Tokyo" }, brief: { window: "06:00-09:00", tz: "Europe/London" } });
    expect(windowDecision("pending", home, LA_1320).delivery).toEqual({ window: DEFAULT_WINDOWS.pending!, tz: "Asia/Tokyo", settings: "custom" });
    expect(windowDecision("brief", home, LA_1320).delivery).toEqual({ window: { start: 360, end: 540 }, tz: "Europe/London", settings: "custom" });
    expect(pendingAlertZone(home)).toBe("Asia/Tokyo");
    // A job with no entry, and an invalid file, read the box's zone.
    expect(windowDecision("drop-midday", home, LA_1320).delivery).toEqual({ window: null, tz: "America/Los_Angeles", settings: "default" });
    settings("{");
    expect(windowDecision("brief", home, LA_1320).delivery).toEqual({ window: DEFAULT_WINDOWS.brief!, tz: "America/Los_Angeles", settings: "invalid:file-not-json" });
  });

  test("config.yaml's timezone beats HERMES_TIMEZONE (the gateway copies it over), in either file order", () => {
    config("timezone: America/Los_Angeles\n");
    dotenv("HERMES_TIMEZONE=Europe/London\n");
    expect(boxZone(home)).toBe("America/Los_Angeles");
    expect(windowDecision("brief", home, LA_0805).gated).toBeNull();
    config("model: x\n");
    expect(boxZone(home)).toBe("Europe/London");
    config('timezone: ""\n');
    expect(boxZone(home)).toBe("Europe/London");
  });

  test("with neither set, the community zone; a name Hermes would refuse counts as unknown, never the next source", () => {
    expect(boxZone(home)).toBe("Asia/Kolkata");
    expect(windowDecision("brief", home, LA_0805).delivery.tz).toBe("Asia/Kolkata");
    dotenv("HERMES_TIMEZONE=Europe/London\n");
    config("timezone: america/los_angeles\n");
    expect(boxZone(home)).toBe("Asia/Kolkata");
    rmSync(join(home, "config.yaml"));
    dotenv("HERMES_TIMEZONE=PST\n");
    expect(boxZone(home)).toBe("Asia/Kolkata");
  });

  test("this process's own HERMES_TIMEZONE is never read: only the tenant's files", () => {
    process.env.HERMES_TIMEZONE = "America/Los_Angeles";
    expect(boxZone(home)).toBe("Asia/Kolkata");
    expect(hermesFiringZone(home)).toBeNull();
  });

  test("with no home (the old call), the community zone, as before", () => {
    config("timezone: America/Los_Angeles\n");
    expect(deliveryFor("brief", readJobSettings(home))).toEqual({ window: DEFAULT_WINDOWS.brief!, tz: "Asia/Kolkata" });
  });

  test("the same reading as the installer's hermesZone wherever that one names a zone; where the two files disagree, config.yaml's", () => {
    const agree: Array<[string | null, string | null, string | null]> = [
      ["timezone: America/Los_Angeles\n", null, "America/Los_Angeles"],
      [null, "HERMES_TIMEZONE=America/Los_Angeles\n", "America/Los_Angeles"],
      ['timezone: "Europe/London"   # set by hand\n', null, "Europe/London"],
      [null, "export HERMES_TIMEZONE='Asia/Tokyo'\n", "Asia/Tokyo"],
      ["timezone: Asia/Calcutta\n", "HERMES_TIMEZONE=Asia/Kolkata\n", "Asia/Kolkata"],
      ["timezone: UTC\n", null, "Etc/UTC"],
      ["timezone:\n", "HERMES_TIMEZONE=America/Denver\n", "America/Denver"],
      ["timezone: [\n", "HERMES_TIMEZONE=America/Denver\n", "America/Denver"],
      ["timezone: america/denver\n", null, null],
      [null, "HERMES_TIMEZONE=+05:30\n", null],
      [null, null, null],
    ];
    for (const [yaml, env, zone] of agree) {
      rmSync(join(home, "config.yaml"), { force: true });
      rmSync(join(home, ".env"), { force: true });
      if (yaml !== null) config(yaml);
      if (env !== null) dotenv(env);
      expect({ yaml, env, installer: hermesZone(home), runtime: hermesFiringZone(home) }).toEqual({ yaml, env, installer: zone, runtime: zone });
    }
    config("timezone: America/Los_Angeles\n");
    dotenv("HERMES_TIMEZONE=Europe/London\n");
    expect([hermesZone(home), hermesFiringZone(home)]).toEqual([null, "America/Los_Angeles"]);
  });
});

describe("(d) day marks: a job with a window marks the date in its window's zone; one without, the community's date", () => {
  /** Tue 8 Dec 08:05 PST; 21:35 IST. */
  const LA_DAY2_0805 = new Date("2026-12-08T16:05:00Z");

  test("Los Angeles: a brief at 10:45 on day 1 and at 08:05 on day 2 each deliver once; a second run at 10:50 on day 1 is done-today", async () => {
    config("timezone: America/Los_Angeles\n");
    const dates: string[] = [];
    const build = { buildContext: async (opts: { date: string }) => (dates.push(opts.date), context(opts.date)) } as Partial<ProactiveOptions>;
    // 10:45 PST on the 7th is already the 8th in India.
    expect(villageDate(LA_1045)).toBe("2026-12-08");
    const first = await runAllowedProactive("brief", options(LA_1045, build));
    expect(first.woke).toBe(true);
    expect(state()[RUNS_KEY]).toEqual({ brief: "2026-12-07" });
    expect(last((await runAllowedProactive("brief", options(new Date("2026-12-07T18:50:00Z"), build))).lines)).toEqual({ wakeAgent: false, reason: "done-today" });
    const second = await runAllowedProactive("brief", options(LA_DAY2_0805, build));
    expect(second.woke).toBe(true);
    expect(state()[RUNS_KEY]).toEqual({ brief: "2026-12-08" });
    // Only the mark moved: the brief's own day (its events, its date) is still the community's.
    expect(dates).toEqual(["2026-12-08", "2026-12-08"]);
  });

  test("a job's own tz marks in that zone; a job without a window keeps the community date", async () => {
    config("timezone: America/Los_Angeles\n");
    settings({ brief: { window: "05:00-23:00", tz: "Asia/Tokyo" } });
    // 21:00Z on the 7th: 13:00 on the 7th in Los Angeles, 02:30 on the 8th in India, 06:00 on the 8th in Tokyo.
    const at = new Date("2026-12-07T21:00:00Z");
    expect((await runAllowedProactive("brief", options(at))).woke).toBe(true);
    const drop = await runAllowedProactive("drop-midday", options(LA_1045, { drop: async () => ({ opportunity: card("Arjun", "op2") }) } as Partial<ProactiveOptions>));
    expect(drop.woke).toBe(true);
    // brief: the 8th in Tokyo; drop-midday (no window): the 8th in India, though it is the 7th in Los Angeles.
    expect(state()[RUNS_KEY]).toEqual({ brief: "2026-12-08", "drop-midday": "2026-12-08" });
    expect(dayMarkDate(windowDecision("drop-midday", home, LA_1045).delivery, LA_1045)).toBe("2026-12-08");
    expect(dayMarkDate({ window: DEFAULT_WINDOWS.brief!, tz: "America/Los_Angeles" }, LA_1045)).toBe("2026-12-07");
  });

  test("India (Hermes zone Asia/Kolkata, no community zone): every job with a window marks exactly the old date, every 5 minutes over two days", () => {
    config("timezone: Asia/Kolkata\n");
    const custom = Object.fromEntries(SETTINGS_JOB_KEYS.filter((key) => !DEFAULT_WINDOWS[key]).map((key) => [key, { window: "00:00-23:59" }]));
    let checked = 0;
    for (const withFile of [false, true]) {
      if (withFile) settings(custom);
      for (let t = Date.UTC(2026, 11, 6, 12, 0); t < Date.UTC(2026, 11, 8, 12, 0); t += 300_000) {
        const now = new Date(t);
        const old = villageDate(now);
        for (const key of SETTINGS_JOB_KEYS) {
          const { delivery } = windowDecision(key as any, home, now);
          if (!delivery.window) continue;
          if (dayMarkDate(delivery, now) !== old) throw new Error(`${key} mark differs at ${now.toISOString()}`);
          checked++;
        }
      }
    }
    // Without a file: brief, tpl-brief, pending (3 jobs); with one, all 9; 576 instants each.
    expect(checked).toBe(576 * (3 + 9));
  });
});
