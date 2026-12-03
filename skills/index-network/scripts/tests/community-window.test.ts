import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

// A new community's box (AV_COMMUNITY_TIMEZONE, community.ts) reads the default delivery windows in
// its own zone: a brief the control plane fires at 07:30 in Los Angeles is inside the brief window
// (05:00-11:00), not 21:00 in India. Unset, the zone is Asia/Kolkata, as before. DEFAULT_TZ is read
// once at load, so each case loads job-settings.ts in its own process.

const SETTINGS = join(import.meta.dir, "..", "job-settings.ts");

function delivery(env: Record<string, string>, at: string): { tz: string; inside: boolean } {
  const code = [
    `const s = await import(${JSON.stringify(SETTINGS)});`,
    `const d = s.deliveryFor("brief", { status: "absent" });`,
    `console.log(JSON.stringify({ tz: d.tz, inside: s.inWindow(s.minuteOfDay(new Date(${JSON.stringify(at)}), d.tz), d.window) }));`,
  ].join("\n");
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "AV_COMMUNITY_TIMEZONE")) as Record<string, string>;
  const run = spawnSync(process.execPath, ["-e", code], { env: { ...base, ...env }, encoding: "utf8", timeout: 30_000 });
  expect(run.status).toBe(0);
  return JSON.parse(run.stdout.trim().split("\n").at(-1)!);
}

// 2026-12-03 07:30 in Los Angeles (PST, UTC-8) is 15:30Z, which is 21:00 in India.
const LA_0730 = "2026-12-03T15:30:00Z";

test("AV_COMMUNITY_TIMEZONE=America/Los_Angeles: a 07:30 local brief is inside its default window", () => {
  expect(delivery({ AV_COMMUNITY_TIMEZONE: "America/Los_Angeles" }, LA_0730)).toEqual({ tz: "America/Los_Angeles", inside: true });
});

test("unset: Asia/Kolkata as before, and the same instant (21:00 there) is outside", () => {
  expect(delivery({}, LA_0730)).toEqual({ tz: "Asia/Kolkata", inside: false });
});

test("a name Hermes would not resolve the same way falls back to Asia/Kolkata", () => {
  for (const bad of ["america/los_angeles", "PST", "UTC-8", "Mars/Olympus"]) {
    expect(delivery({ AV_COMMUNITY_TIMEZONE: bad }, LA_0730).tz).toBe("Asia/Kolkata");
  }
});
