/**
 * The place the morning brief's weather is for. `AV_COMMUNITY_WEATHER_PLACE`
 * (`latitude,longitude`) names it; a box that names no community of its own is
 * an Edge City India box and asks for Mandrem, exactly as before; a box of any
 * other community with no place set asks for no weather at all. The community's
 * zone is read once at load, so each case builds the brief in its own process,
 * with fetch replaced: nothing leaves the machine.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DEFAULT_AUDIENCE } from "../community";

const SCRIPTS = join(import.meta.dir, "..");
const SOURCE = `
import { buildDailyBriefContext } from "./build-daily-brief-context.ts";
import { useCommunityFileForTests } from "./community.ts";
useCommunityFileForTests(process.env.TEST_COMMUNITY_FILE, process.getuid());
const asked = [];
globalThis.fetch = async (input) => {
  asked.push(String(input));
  return Response.json({ daily: { temperature_2m_max: [31.4], weather_code: [2] } });
};
const { weather = null, timezone, diagnostics } = await buildDailyBriefContext({ date: "2026-10-15", userFiles: [] });
console.log(JSON.stringify({ asked, weather, timezone, source: diagnostics.weatherSource, warnings: diagnostics.warnings }));
`;

interface Box {
  env?: Record<string, string>;
  dotenv?: string;
  /** The name the installer recorded (`--community-name`). */
  name?: string;
  /** The box image's community record (community.ts COMMUNITY_FILE). */
  record?: unknown;
}

function brief(box: Box): { asked: string[]; weather: unknown; timezone: string; source: string; warnings: string[] } {
  const home = mkdtempSync(join(tmpdir(), "agentvillage-weather-"));
  try {
    const file = join(home, "community.json");
    if (box.record !== undefined) writeFileSync(file, JSON.stringify(box.record), { mode: 0o644 });
    if (box.dotenv !== undefined) writeFileSync(join(home, ".env"), box.dotenv);
    if (box.name !== undefined) {
      mkdirSync(join(home, "av-events"));
      writeFileSync(join(home, "av-events", "install-status.json"), JSON.stringify({ community_name: box.name }));
    }
    const run = Bun.spawnSync([process.execPath, "-e", SOURCE], {
      cwd: SCRIPTS,
      env: { PATH: process.env.PATH ?? "", HOME: home, HERMES_HOME: home, TEST_COMMUNITY_FILE: file, ...box.env },
    });
    if (run.exitCode !== 0) throw new Error(run.stderr.toString());
    return JSON.parse(run.stdout.toString());
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const place = (url: string) => [new URL(url).searchParams.get("latitude"), new URL(url).searchParams.get("longitude")];

/** What the code before this setting printed for an Edge City India box: its one request, byte for byte, and its result. */
const INDIA_BEFORE = {
  asked: [
    "https://api.open-meteo.com/v1/forecast?latitude=15.66&longitude=73.71&daily=temperature_2m_max%2Cweather_code&temperature_unit=celsius&timezone=Asia%2FKolkata&start_date=2026-10-15&end_date=2026-10-15",
  ],
  weather: { forecast: "Expect partly cloudy skies and a high of 31°C", emoji: "⛅", source: "open-meteo" },
  timezone: "Asia/Kolkata",
  source: "open-meteo",
  warnings: [],
};

describe("an Edge City India box, no place set: Mandrem, as before", () => {
  const boxes: Record<string, Box> = {
    "nothing set": {},
    "the control plane's India zone line": { dotenv: "AV_COMMUNITY_TIMEZONE=Asia/Kolkata\n" },
    "blank lines": { dotenv: "AV_COMMUNITY_ID=\nAV_COMMUNITY_WEATHER_PLACE=\n" },
    "the default community's own name": { name: "Agent Village" },
    "India's community record": { record: { version: 1, audience_id: DEFAULT_AUDIENCE.audienceId, share_label: DEFAULT_AUDIENCE.shareLabel } },
    "a resident's own zone": { env: { HERMES_TIMEZONE: "Europe/Berlin" } },
  };
  for (const [what, box] of Object.entries(boxes)) {
    test(what, () => expect(brief(box)).toEqual(INDIA_BEFORE));
  }
});

describe("another community's box, no place set: no weather is asked for", () => {
  const boxes: Record<string, Box> = {
    "its own zone": { dotenv: "AV_COMMUNITY_TIMEZONE=America/Los_Angeles\n" },
    "its own id, in India's zone": { dotenv: "AV_COMMUNITY_ID=7a6b5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d\nAV_COMMUNITY_TIMEZONE=Asia/Kolkata\n" },
    "its own name": { name: "Example Commons" },
    "its own community record": { record: { version: 1, audience_id: "agentvillage/example2027", share_label: "Example 2027" } },
    "a community record that cannot be used": { record: { version: 2 } },
  };
  for (const [what, box] of Object.entries(boxes)) {
    test(what, () => {
      const got = brief(box);
      expect(got.asked).toEqual([]);
      expect([got.weather, got.source]).toEqual([null, "unavailable"]);
      expect(got.warnings).toEqual(["open-meteo weather unavailable: AV_COMMUNITY_WEATHER_PLACE is not set for this community"]);
    });
  }
});

describe("AV_COMMUNITY_WEATHER_PLACE set", () => {
  test("another community's forecast is for its place, in its zone", () => {
    const got = brief({ dotenv: 'AV_COMMUNITY_TIMEZONE=America/Los_Angeles\nAV_COMMUNITY_WEATHER_PLACE="37.76, -122.42"\n' });
    expect(got.asked.map(place)).toEqual([["37.76", "-122.42"]]);
    expect(new URL(got.asked[0]!).searchParams.get("timezone")).toBe("America/Los_Angeles");
    expect(got.weather).toEqual(INDIA_BEFORE.weather);
  });

  test("the process environment names it too, and it wins on any box", () => {
    expect(brief({ env: { AV_COMMUNITY_WEATHER_PLACE: "-33.9,18" } }).asked.map(place)).toEqual([["-33.9", "18"]]);
  });

  test("a value that is not a place asks for no weather, never Mandrem's, and the warning does not repeat it", () => {
    for (const bad of ["Example Town", "37.76", "91,10", "10,181", "37.76,-122.42,5", "1e1,2", "37.76;-122.42"]) {
      const got = brief({ env: { AV_COMMUNITY_WEATHER_PLACE: bad } });
      expect([bad, got.asked, got.weather, got.warnings]).toEqual([
        bad, [], null, ["open-meteo weather unavailable: AV_COMMUNITY_WEATHER_PLACE is not latitude,longitude in decimal degrees"],
      ]);
    }
  });
});
