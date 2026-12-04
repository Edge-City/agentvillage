/**
 * Slice 7 item 7.6: the pusher runs only behind its switch on a relay-only box (install/archive_option.ts), and with
 * the switch off the overlay's output is today's: `sleep.ts wake` prints and does exactly what it did, spawns
 * nothing and imports no pusher module, and the installer reaches no archive module at all.
 */
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { ARCHIVE_PUSH_ENV, archivePushOn, relayOnly } from "../archive_option";
import { withArchivePush, type Result } from "../sleep";

const RELAY = { GATEWAY_RELAY_URL: "wss://connector.example/relay" };

test("the switch: on only for a truthy AV_ARCHIVE_PUSH in the process environment on a relay-only box", () => {
  for (const word of ["1", "true", "yes", "on", " ON "]) expect(archivePushOn({ ...RELAY, [ARCHIVE_PUSH_ENV]: word })).toBe(true);
  for (const word of [undefined, "", "0", "off", "no", "enabled", "1x"]) expect(archivePushOn({ ...RELAY, [ARCHIVE_PUSH_ENV]: word })).toBe(false);
  expect(archivePushOn({ [ARCHIVE_PUSH_ENV]: "1" })).toBe(false); // no relay: not a relay-only box
  expect(archivePushOn({ ...RELAY, GATEWAY_RELAY_ALLOW_DIRECT_PLATFORMS: "telegram", [ARCHIVE_PUSH_ENV]: "1" })).toBe(false);
  expect(relayOnly({ ...RELAY, GATEWAY_RELAY_ALLOW_DIRECT_PLATFORMS: " " })).toBe(true);
});

test("S3 (review-b): GATEWAY_RELAY_ALLOW_DIRECT_PLATFORMS in $HERMES_HOME/.env (which Hermes loads over its environment) also turns the switch off; the switch word itself is never read from .env", () => {
  const home = mkdtempSync(join(tmpdir(), "av-test-archive-option-"));
  try {
    const on = { ...RELAY, [ARCHIVE_PUSH_ENV]: "1" };
    expect(archivePushOn(on, home)).toBe(true); // no .env
    for (const [text, want] of [
      ["GATEWAY_RELAY_ALLOW_DIRECT_PLATFORMS=true\n", false],
      ["export GATEWAY_RELAY_ALLOW_DIRECT_PLATFORMS=telegram # direct again\n", false],
      ["GATEWAY_RELAY_ALLOW_DIRECT_PLATFORMS=true\nGATEWAY_RELAY_ALLOW_DIRECT_PLATFORMS=\n", true], // last wins: blank
      ["GATEWAY_RELAY_ALLOW_DIRECT_PLATFORMS=\nOTHER=1\n", true],
      ["AV_ARCHIVE_PUSH=0\n", true], // the switch is the process environment's
    ] as const) {
      writeFileSync(join(home, ".env"), text);
      expect([text, archivePushOn(on, home), relayOnly(RELAY, home)]).toEqual([text, want, want]);
    }
    writeFileSync(join(home, ".env"), "AV_ARCHIVE_PUSH=1\n");
    expect(archivePushOn(RELAY, home)).toBe(false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("byte-equal off: a wake's result is returned as it is, nothing spawned; on, the start trigger is spawned and named", async () => {
  const result: Result = { code: 0, out: { ok: true, knowledgeSync: "no-pack", pack: { status: "none", sha: null } } };
  const before = JSON.stringify(result);
  const spawned: unknown[] = [];
  const spy = (env: NodeJS.ProcessEnv) => { spawned.push(env); return "spawned"; };
  for (const env of [{}, { [ARCHIVE_PUSH_ENV]: "1" }, { ...RELAY }, { ...RELAY, [ARCHIVE_PUSH_ENV]: "0" }]) {
    const out = await withArchivePush(result, env, spy);
    expect(out).toBe(result);
    expect(JSON.stringify(out)).toBe(before);
  }
  expect(spawned).toEqual([]);
  const on = { ...RELAY, [ARCHIVE_PUSH_ENV]: "1" };
  const out = await withArchivePush(result, on, spy);
  expect(out).toEqual({ code: 0, out: { ...result.out, archive: "spawned" } });
  expect(spawned).toEqual([on]);
  expect(JSON.stringify(result)).toBe(before);
  const thrown = await withArchivePush(result, on, () => { throw new Error("no"); });
  expect(thrown.out.archive).toBe("spawn-failed");
});

/** Every file reached from `entry` by static relative imports. */
function staticGraph(entry: string): Set<string> {
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(/^\s*(?:import|export)[^;]*?\sfrom\s+"(\.{1,2}\/[^"]+)"/gm)) {
      const target = resolve(dirname(file), m[1]!);
      for (const candidate of [target, `${target}.ts`]) {
        try {
          readFileSync(candidate);
          if (candidate.endsWith(".ts")) visit(candidate);
          break;
        } catch { /* try the next */ }
      }
    }
  };
  visit(entry);
  return seen;
}

test("byte-equal off: the installer reaches no archive module; sleep.ts reaches only the switch, and the pusher only by a dynamic import when on", () => {
  const install = join(import.meta.dir, "..", "install.ts");
  const archive = [...staticGraph(install)].filter((f) => /archive_(push|store|redaction|option)\.ts$/.test(f));
  expect(archive.every((f) => f.endsWith("archive_option.ts"))).toBe(true);
  const sleep = [...staticGraph(join(import.meta.dir, "..", "sleep.ts"))].filter((f) => /archive_/.test(f)).map((f) => f.split("/").pop());
  expect(sleep).toEqual(["archive_option.ts"]);
});
