/**
 * The community a box serves names its zone: AV_COMMUNITY_TIMEZONE (an IANA
 * zone). Unset or refused, every reader gives Edge City India's zone exactly,
 * so today's boxes do not change. The Mox-like cases use America/Los_Angeles,
 * which has daylight time. The zone/date cases are shared with the Python
 * readers (community-zone-vectors.json).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { COMMUNITY_TIMEZONE_VAR, DEFAULT_COMMUNITY_TIMEZONE, communityTimeZone, communityTimeZoneRaw, refusedCommunityTimeZone } from "../community";
import { villageDay } from "../passes";
import { INDIA_END_MS, POST_VILLAGE_KEYS, postVillageAllowed } from "../post-village-policy";

const VARS = [COMMUNITY_TIMEZONE_VAR, "HERMES_HOME", "AV_COMMUNITY_END"];
const ORIGINAL = Object.fromEntries(VARS.map((name) => [name, process.env[name]]));
beforeEach(() => { for (const name of VARS) delete process.env[name]; });
afterEach(() => {
  for (const name of VARS) {
    if (ORIGINAL[name] === undefined) delete process.env[name];
    else process.env[name] = ORIGINAL[name];
  }
});

const VECTORS = JSON.parse(readFileSync(join(import.meta.dir, "community-zone-vectors.json"), "utf8")) as {
  zones: { set: string | null; zone: string }[];
  dates: { set: string | null; at: string; date: string }[];
};
const envWith = (set: string | null): Record<string, string | undefined> => (set === null ? {} : { [COMMUNITY_TIMEZONE_VAR]: set });
const localDate = (at: string, zone: string) => new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(at));

/** A fresh process, so module-level constants are read under `env`. */
function inFreshProcess(env: Record<string, string>, source: string): unknown {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !VARS.includes(name)));
  const run = Bun.spawnSync([process.execPath, "-e", source], { cwd: join(import.meta.dir, ".."), env: { ...clean, ...env } });
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return JSON.parse(run.stdout.toString());
}
const BOUNDS = 'import { villageDate, villageDayBounds } from "./build-daily-brief-context.ts"; import { DEFAULT_TZ } from "./job-settings.ts";'
  + 'console.log(JSON.stringify({ tz: DEFAULT_TZ, date: villageDate(new Date("2026-12-02T03:00:00Z")), winter: villageDayBounds("2026-12-02"), summer: villageDayBounds("2027-07-01") }));';

describe("the shared cases (community-zone-vectors.json), as the Python readers are tested", () => {
  test("each value gives its zone", () => {
    expect(VECTORS.zones.length).toBeGreaterThan(10);
    for (const { set, zone } of VECTORS.zones) expect([set, communityTimeZone(envWith(set))]).toEqual([set, zone]);
  });

  test("each instant falls on its date in the zone used", () => {
    for (const { set, at, date } of VECTORS.dates) expect([set, at, localDate(at, communityTimeZone(envWith(set)))]).toEqual([set, at, date]);
  });

  test("a set value that is refused is reported for the installer's warning; unset or accepted is not", () => {
    expect(refusedCommunityTimeZone({})).toBeNull();
    expect(refusedCommunityTimeZone({ [COMMUNITY_TIMEZONE_VAR]: "Asia/Kolkata" })).toBeNull();
    expect(refusedCommunityTimeZone({ [COMMUNITY_TIMEZONE_VAR]: "America/Los_Angeles" })).toBeNull();
    expect(refusedCommunityTimeZone({ [COMMUNITY_TIMEZONE_VAR]: "UTC" })).toBe("UTC");
  });
});

describe("where the value is read: $HERMES_HOME/.env first, as Hermes loads it, else the process environment", () => {
  test(".env wins over the process environment; no .env (or no line in it) leaves the environment's", () => {
    const home = mkdtempSync(join(tmpdir(), "agentvillage-community-"));
    try {
      const env = { HERMES_HOME: home, [COMMUNITY_TIMEZONE_VAR]: "Europe/London" };
      expect(communityTimeZone(env)).toBe("Europe/London");
      writeFileSync(join(home, ".env"), "OTHER=1\n");
      expect(communityTimeZone(env)).toBe("Europe/London");
      writeFileSync(join(home, ".env"), `OTHER=1\nexport ${COMMUNITY_TIMEZONE_VAR}="America/Los_Angeles"\n`);
      expect(communityTimeZone(env)).toBe("America/Los_Angeles");
      expect(communityTimeZone({ HERMES_HOME: home })).toBe("America/Los_Angeles");
      // A blank line in .env is a value, as Hermes's loader takes it: India's zone.
      writeFileSync(join(home, ".env"), `${COMMUNITY_TIMEZONE_VAR}=\n`);
      expect(communityTimeZone(env)).toBe(DEFAULT_COMMUNITY_TIMEZONE);
      // Without HERMES_HOME no file is read.
      expect(communityTimeZone({ [COMMUNITY_TIMEZONE_VAR]: "Europe/London" })).toBe("Europe/London");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("a raw .env, parsed as Hermes loads it (community-dotenv-vectors.json; review S1)", () => {
  const DOTENV = JSON.parse(readFileSync(join(import.meta.dir, "community-dotenv-vectors.json"), "utf8")) as {
    cases: { case: string; dotenv: string; env: Record<string, string>; environ: string | null }[];
  };

  test("each file leaves the value Hermes's loader leaves: inline comments, ${VAR}, quotes, multi-line values", () => {
    expect(DOTENV.cases.length).toBeGreaterThan(20);
    const home = mkdtempSync(join(tmpdir(), "agentvillage-community-"));
    try {
      for (const { case: name, dotenv, env, environ } of DOTENV.cases) {
        writeFileSync(join(home, ".env"), dotenv);
        expect([name, communityTimeZoneRaw({ ...env, HERMES_HOME: home }) ?? null]).toEqual([name, environ]);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("the zone used follows: a commented or interpolated Los Angeles line is Los Angeles, not India", () => {
    const home = mkdtempSync(join(tmpdir(), "agentvillage-community-"));
    try {
      writeFileSync(join(home, ".env"), `${COMMUNITY_TIMEZONE_VAR}=America/Los_Angeles # community\n`);
      expect(communityTimeZone({ HERMES_HOME: home })).toBe("America/Los_Angeles");
      writeFileSync(join(home, ".env"), `ZONE=America/Los_Angeles\n${COMMUNITY_TIMEZONE_VAR}=\${ZONE}\n`);
      expect(communityTimeZone({ HERMES_HOME: home })).toBe("America/Los_Angeles");
      expect(refusedCommunityTimeZone({ HERMES_HOME: home })).toBeNull();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("default: Edge City India, exactly as before", () => {
  test("the zone is Asia/Kolkata when the variable is unset", () => {
    expect(DEFAULT_COMMUNITY_TIMEZONE).toBe("Asia/Kolkata");
    expect(communityTimeZone()).toBe("Asia/Kolkata");
  });

  test("a pass's day is the India day", () => {
    expect(villageDay("2026-10-19T18:29:59Z")).toBe("19 Oct");
    expect(villageDay("2026-10-19T18:30:00Z")).toBe("20 Oct");
    expect(villageDay("2026-09-30T18:30:00Z")).toBe("1 Oct");
    expect(villageDay("soon")).toBeNull();
  });

  test("the brief's day and the job windows' zone are India's", () => {
    expect(inFreshProcess({}, BOUNDS)).toEqual({
      tz: "Asia/Kolkata",
      date: "2026-12-02",
      winter: { startIso: "2026-12-01T18:30:00.000Z", endIso: "2026-12-02T18:30:00.000Z" },
      summer: { startIso: "2027-06-30T18:30:00.000Z", endIso: "2027-07-01T18:30:00.000Z" },
    });
  });

  test("the post-village gate is not moved by any community variable: an AV_COMMUNITY_END in the environment is inert", () => {
    const home = mkdtempSync(join(tmpdir(), "agentvillage-community-"));
    try {
      const now = new Date("2026-12-02T20:00:00Z");
      expect(now.getTime()).toBeGreaterThan(INDIA_END_MS);
      process.env.AV_COMMUNITY_END = "2099-01-01T00:00:00Z";
      process.env[COMMUNITY_TIMEZONE_VAR] = "America/Los_Angeles";
      writeFileSync(join(home, ".env"), "AV_COMMUNITY_END=2099-01-01T00:00:00Z\n");
      process.env.HERMES_HOME = home;
      for (const key of POST_VILLAGE_KEYS) expect(postVillageAllowed(home, key, now)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("a Mox-like community: America/Los_Angeles", () => {
  test("the zone is read from AV_COMMUNITY_TIMEZONE", () => {
    process.env[COMMUNITY_TIMEZONE_VAR] = " America/Los_Angeles ";
    expect(communityTimeZone()).toBe("America/Los_Angeles");
  });

  test("a pass's day is the Pacific day, in winter and in daylight time", () => {
    process.env[COMMUNITY_TIMEZONE_VAR] = "America/Los_Angeles";
    expect(villageDay("2026-12-02T07:59:59Z")).toBe("1 Dec");
    expect(villageDay("2026-12-02T08:00:00Z")).toBe("2 Dec");
    expect(villageDay("2027-07-01T06:59:59Z")).toBe("30 Jun");
    expect(villageDay("2027-07-01T07:00:00Z")).toBe("1 Jul");
  });

  test("the brief's day runs midnight to midnight Pacific, and job windows default to that zone", () => {
    expect(inFreshProcess({ [COMMUNITY_TIMEZONE_VAR]: "America/Los_Angeles" }, BOUNDS)).toEqual({
      tz: "America/Los_Angeles",
      date: "2026-12-01",
      winter: { startIso: "2026-12-02T08:00:00.000Z", endIso: "2026-12-03T08:00:00.000Z" },
      summer: { startIso: "2027-07-01T07:00:00.000Z", endIso: "2027-07-02T07:00:00.000Z" },
    });
  });
});
