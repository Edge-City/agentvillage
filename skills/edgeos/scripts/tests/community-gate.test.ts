/**
 * Every EdgeOS script answers a box marked `AV_COMMUNITY_FEATURES_OFF=1` with no EdgeOS key locally, with the one
 * sentence (`events.ts` COMMUNITY_UNAVAILABLE), before any request. A configured key wins; an unmarked box keeps
 * today's answer byte for byte.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { run as directory } from "../directory";
import { run as edgeos } from "../edgeos";
import { COMMUNITY_UNAVAILABLE, run as events } from "../events";
import { run as profile } from "../profile";

const EVENT = "0b5f6a1e-2c3d-4e5f-8a9b-0c1d2e3f4a5b";
const POPUP = "7a6b5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d";
const TENANT = "3f2e1d0c-9b8a-4c7d-8e6f-5a4b3c2d1e0f";
const KEY = "example-not-a-key";
const NOW = Date.parse("2026-12-10T06:00:00Z");

type Run = (env: Record<string, string>, fetcher: typeof fetch) => Promise<{ code: number; out: string; err: string }>;

/** Every script and every exported verb of edgeos.ts, with arguments that pass its parser. */
const CALLS: [string, Run][] = [
  ["events --when today", (env, f) => events(["--when", "today"], env, f, new Date(NOW))],
  ["events --when weekend --rsvped", (env, f) => events(["--when", "weekend", "--rsvped"], env, f, new Date(NOW))],
  ["edgeos list", (env, f) => edgeos(["list", "--after", "2026-12-10T00:00:00Z"], env, f, NOW)],
  ["edgeos event", (env, f) => edgeos(["event", EVENT], env, f, NOW)],
  ["edgeos rsvp (recurring check first)", (env, f) => edgeos(["rsvp", EVENT], env, f, NOW)],
  ["edgeos rsvp --occurrence", (env, f) => edgeos(["rsvp", EVENT, "--occurrence", "2026-12-11T08:00:00Z"], env, f, NOW)],
  ["edgeos cancel", (env, f) => edgeos(["cancel", EVENT], env, f, NOW)],
  ["edgeos participants", (env, f) => edgeos(["participants", EVENT], env, f, NOW)],
  ["edgeos venues", (env, f) => edgeos(["venues"], env, f, NOW)],
  ["directory", (env, f) => directory(["--search", "ada"], env, f)],
  ["profile", (env, f) => profile([], env, f)],
];

const homes: string[] = [];
afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A temp HERMES_HOME holding `.env` lines; the process env given beside it. */
function box(lines: string[], processEnv: Record<string, string> = {}): Record<string, string> {
  const home = mkdtempSync(join(tmpdir(), "community-gate-"));
  homes.push(home);
  writeFileSync(join(home, ".env"), lines.join("\n") + "\n");
  return { HERMES_HOME: home, HERMES_TIMEZONE: "Asia/Kolkata", ...processEnv };
}

/** A stub that fails the test on any request. */
function refusing(): { impl: typeof fetch; calls: () => number } {
  let n = 0;
  const impl = (async () => {
    n++;
    throw new Error("no request may leave a marked box without a key");
  }) as unknown as typeof fetch;
  return { impl, calls: () => n };
}

/** A stub that answers every request with an empty JSON list and counts them. */
function answering(): { impl: typeof fetch; calls: () => number } {
  let n = 0;
  const impl = (async () => {
    n++;
    return new Response(JSON.stringify({ results: [], data: [] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { impl, calls: () => n };
}

const SETTINGS = [`AV_POPUP_ID=${POPUP}`, `TENANT_ID=${TENANT}`, "CONTROL_PLANE_URL=https://control-plane-production-606c.up.railway.app"];

describe("a marked box with no EdgeOS key: the sentence, no request", () => {
  for (const [name, call] of CALLS) {
    test(name, async () => {
      for (const env of [box(SETTINGS, { AV_COMMUNITY_FEATURES_OFF: "1" }), box([...SETTINGS, "AV_COMMUNITY_FEATURES_OFF=1"])]) {
        const stub = refusing();
        const result = await call(env, stub.impl);
        expect({ result, calls: stub.calls() }).toEqual({ result: { code: 2, out: "", err: `${COMMUNITY_UNAVAILABLE}\n` }, calls: 0 });
      }
    });
  }
});

describe("an unmarked box with no key: today's answer, byte for byte", () => {
  for (const [name, call] of CALLS) {
    test(name, async () => {
      const before = await call(box(SETTINGS), refusing().impl);
      expect(before.err).not.toContain(COMMUNITY_UNAVAILABLE);
      for (const marker of ["", "0", "true", "yes", "on", "2", " 1x"]) {
        const stub = refusing();
        expect(await call(box(SETTINGS, { AV_COMMUNITY_FEATURES_OFF: marker }), stub.impl)).toEqual(before);
        expect(stub.calls()).toBe(0);
      }
    });
  }
});

describe("a configured key wins over the marker: the request goes out, as without the marker", () => {
  for (const [name, call] of CALLS) {
    test(name, async () => {
      for (const keyInFile of [false, true]) {
        const lines = keyInFile ? [...SETTINGS, `EDGEOS_API_KEY=${KEY}`] : SETTINGS;
        const keyEnv: Record<string, string> = keyInFile ? {} : { EDGEOS_API_KEY: KEY };
        const plain = answering();
        const before = await call(box(lines, keyEnv), plain.impl);
        expect(plain.calls()).toBeGreaterThan(0);
        const marked = answering();
        const after = await call(box(lines, { ...keyEnv, AV_COMMUNITY_FEATURES_OFF: "1" }), marked.impl);
        expect({ after, calls: marked.calls() }).toEqual({ after: before, calls: plain.calls() });
      }
    });
  }
});
