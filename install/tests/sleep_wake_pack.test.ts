import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

import { type WakeDeps, heldPackSha, parsePackArgs, runSleepCommand, staleWake, wakeCommand } from "../sleep";
import { RETIRED_MARKER, type SyncOptions, type SyncResult, currentSetDir, previousSetDir, retireKnowledgeSet, runKnowledgeSync } from "../../skills/edge-india/scripts/knowledge-sync";

// K2 (v3 community packs, docs/sleep-mode.md): `bun install/sleep.ts wake` takes the community pack
// on its command line. Under sleep mode a pack is synced pinned (K1), `--pack none` switches the set
// off, and a bare wake syncs nothing (no fallback to the Edge City India default). Off, wake is as
// it was and the pack arguments are ignored.

const keys = ["HERMES_HOME", "AV_SLEEP_MODE"];
let saved: Record<string, string | undefined>;
let home: string;
// No test here may reach the network, even when the code under test regresses to the real
// sync's default URL: the global fetch records and refuses, and afterEach fails on any call.
const realFetch = globalThis.fetch;
let netCalls: string[];

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const BASE = `https://raw.githubusercontent.com/Edge-City/agentvillage/${COMMIT}/packs/mox/`;
const URL_V1 = `${BASE}manifest.json`;
const BASE_V2 = `https://raw.githubusercontent.com/Edge-City/agentvillage/${"f".repeat(40)}/packs/mox/`;
const URL_V2 = `${BASE_V2}manifest.json`;
const SHA = "a".repeat(64);

let served: Map<string, string>;
let requests: string[];
const sha = (body: string): string => createHash("sha256").update(body).digest("hex");
const fakeFetch = async (url: string): Promise<Response> => {
  requests.push(url);
  const body = served.get(url);
  if (body === undefined) return new Response("nope", { status: 404, headers: { "content-type": "text/plain" } });
  return new Response(body, { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } });
};
/** A pack whose manifest hashes every file, index.md included, as a pinned manifest must. */
function servePack(base: string, docs: Record<string, string>): string {
  const listed: Record<string, string> = { "index.md": "# Mox\n", ...docs };
  const manifest = JSON.stringify({ version: 1, event: "mox", community: "mox", label: "Mox", documents: Object.keys(listed).map((path) => ({ path, title: path, hash: sha(listed[path]!) })) });
  served.set(`${base}manifest.json`, manifest);
  served.set(`${base}index.md`, "# Mox\n");
  for (const [path, body] of Object.entries(docs)) served.set(`${base}${path}`, body);
  const files = ["manifest.json", "index.md", ...Object.keys(docs)].map((path) => ({ path, sha256: sha(served.get(`${base}${path}`)!), bytes: 0 }));
  served.set(`${base}SNAPSHOT.json`, JSON.stringify({ schema: 1, source: { repo: "Edge-City/agentvillage", path: "packs/mox", commit: COMMIT }, synced_at: "2026-12-01T00:00:00.000Z", files }));
  return sha(manifest);
}
const V1 = { "house/hours.md": "# Hours\n", "events.md": "# Events\n" };
const V2 = { "house/hours.md": "# Hours v2\n", "events.md": "# Events\n" };

/** The real pinned sync and retire against the stand-in fetch, with the real knowledge/index.md step. */
const real: WakeDeps = {
  sleep: true,
  packSync: (options: SyncOptions) => runKnowledgeSync({ ...options, fetchImpl: fakeFetch }),
  retire: (options) => retireKnowledgeSet(options),
};
const packArgs = (url: string, pin: string, set = "community"): string[] => ["--pack-set", set, "--pack-url", url, "--pack-sha", pin];

function tree(dir: string, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir).sort()) {
    const path = join(dir, entry);
    if (lstatSync(path).isDirectory()) Object.assign(out, tree(path, `${prefix}${entry}/`));
    else out[`${prefix}${entry}`] = readFileSync(path, "utf8");
  }
  return out;
}

/** Spies that fail the test if any sync runs. */
function spies(): { deps: WakeDeps; calls: string[] } {
  const calls: string[] = [];
  const result: SyncResult = { status: "unchanged", reason: "etag", files: 0, bytes: 0, sha256: null, fetched_at: "" };
  return {
    calls,
    deps: {
      sync: async () => { calls.push("sync"); return result; },
      packSync: async () => { calls.push("packSync"); return result; },
      retire: async () => { calls.push("retire"); return { status: "off", reason: "absent" }; },
    },
  };
}

beforeEach(() => {
  saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  home = mkdtempSync(join(tmpdir(), "av-test-sleep-wake-pack-"));
  process.env.HERMES_HOME = home;
  process.env.AV_SLEEP_MODE = "1";
  served = new Map();
  requests = [];
  netCalls = [];
  globalThis.fetch = (async (input: unknown) => {
    netCalls.push(String(input));
    throw new Error("no network in tests");
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  rmSync(home, { recursive: true, force: true });
  for (const key of keys) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  expect(netCalls).toEqual([]);
});

describe("strict parsing: a malformed pack syncs nothing, reports a code, exits 0", () => {
  test("the two forms parse, in any order", () => {
    expect(parsePackArgs(packArgs(URL_V1, SHA))).toEqual({ kind: "pin", set: "community", url: URL_V1, sha: SHA });
    expect(parsePackArgs(["--pack-sha", SHA, "--pack-url", URL_V1, "--pack-set", "community"])).toEqual({ kind: "pin", set: "community", url: URL_V1, sha: SHA });
    expect(parsePackArgs(["--pack-set", "community", "--pack", "none"])).toEqual({ kind: "off", set: "community" });
    expect(parsePackArgs(["--pack", "none", "--pack-set", "community"])).toEqual({ kind: "off", set: "community" });
    expect(parsePackArgs([])).toEqual({ kind: "bare" });
  });

  const cases: [string, string[], string][] = [
    ["a sha in upper case", packArgs(URL_V1, "A".repeat(64)), "bad-pack-sha"],
    ["a short sha", packArgs(URL_V1, "a".repeat(63)), "bad-pack-sha"],
    ["a sha that is not hex", packArgs(URL_V1, "g".repeat(64)), "bad-pack-sha"],
    ["a url without a sha", ["--pack-set", "community", "--pack-url", URL_V1], "url-without-sha"],
    ["a sha without a url", ["--pack-set", "community", "--pack-sha", SHA], "sha-without-url"],
    ["--pack off", ["--pack-set", "community", "--pack", "off"], "bad-pack-value"],
    ["--pack None", ["--pack-set", "community", "--pack", "None"], "bad-pack-value"],
    ["--pack with a url", ["--pack-set", "community", "--pack", URL_V1], "bad-pack-value"],
    ["--pack none with a url and sha", ["--pack-set", "community", "--pack", "none", "--pack-url", URL_V1, "--pack-sha", SHA], "pack-none-with-url"],
    ["a set name failing the rule", packArgs(URL_V1, SHA, "../community"), "bad-pack-set"],
    ["a set name in upper case", packArgs(URL_V1, SHA, "Community"), "bad-pack-set"],
    ["a one-letter set name", ["--pack-set", "c", "--pack", "none"], "bad-pack-set"],
    ["no set", ["--pack-url", URL_V1, "--pack-sha", SHA], "no-pack-set"],
    ["a set alone", ["--pack-set", "community"], "no-pack"],
    ["an unknown argument", ["now"], "unknown-argument"],
    ["an unknown flag", [...packArgs(URL_V1, SHA), "--pack-hosts", "evil.example"], "unknown-argument"],
    ["the --flag=value form", ["--pack-set=community", "--pack", "none"], "unknown-argument"],
    ["a flag with no value", ["--pack-set", "community", "--pack-url"], "missing-value"],
    ["a flag followed by a flag", ["--pack-set", "--pack", "none"], "missing-value"],
    ["a flag given twice", [...packArgs(URL_V1, SHA), "--pack-sha", SHA], "duplicate-argument"],
    ["an http url", packArgs(URL_V1.replace("https:", "http:"), SHA), "bad-pack-url"],
    ["a url off the allowlist", packArgs("https://raw.githubusercontent.com/evil/x/main/manifest.json", SHA), "bad-pack-url"],
    ["a url with a query", packArgs(`${URL_V1}?x=1`, SHA), "bad-pack-url"],
    ["a url that is not a manifest", packArgs(`${BASE}index.md`, SHA), "bad-pack-url"],
    ["a url on a branch, not a commit", packArgs("https://raw.githubusercontent.com/Edge-City/agentvillage/main/packs/mox/manifest.json", SHA), "pack-url-not-commit"],
    ["a url on a short sha", packArgs("https://raw.githubusercontent.com/Edge-City/agentvillage/0123456/packs/mox/manifest.json", SHA), "pack-url-not-commit"],
  ];
  for (const [label, args, code] of cases) {
    test(`${label}: ${code}`, async () => {
      const { deps, calls } = spies();
      const result = await wakeCommand(home, args, { ...deps, sleep: true });
      expect(result).toEqual({ code: 0, out: { ok: true, knowledgeSync: "refused", reason: code, pack: { status: "invalid", code, sha: null } } });
      expect(calls).toEqual([]);
    });
  }

  test("through runSleepCommand and the real sync: nothing written, no log line", async () => {
    const result = await runSleepCommand(["wake", ...packArgs(URL_V1, "nope")], home);
    expect(result.code).toBe(0);
    expect(result.out).toMatchObject({ knowledgeSync: "refused", reason: "bad-pack-sha" });
    expect(existsSync(join(home, "knowledge"))).toBe(false);
    expect(existsSync(join(home, "av-events"))).toBe(false);
  });

  test("the command line: one JSON line, exit 0", () => {
    const run = Bun.spawnSync([process.execPath, join(import.meta.dir, "..", "sleep.ts"), "wake", "--pack-set", "community", "--pack", "maybe"], { env: { ...process.env, HERMES_HOME: home } });
    expect(run.exitCode).toBe(0);
    const lines = run.stdout.toString().trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual({ ok: true, knowledgeSync: "refused", reason: "bad-pack-value", pack: { status: "invalid", code: "bad-pack-value", sha: null } });
  });
});

describe("under sleep mode, a wake with a pack runs the pinned sync for that set", () => {
  function stampFresh(): void {
    const log = join(home, "av-events", "knowledge", "sync.jsonl");
    mkdirSync(dirname(log), { recursive: true });
    writeFileSync(log, "{}\n");
    const at = (Date.now() - 60_000) / 1000;
    utimesSync(log, at, at);
  }

  test("whatever the 30-minute rule says: the pinned sync is called with the caller's set, URL and sha only", async () => {
    stampFresh();
    const seen: SyncOptions[] = [];
    const result = await wakeCommand(home, packArgs(URL_V1, SHA), {
      sleep: true,
      sync: async () => { throw new Error("the unpinned sync must not run"); },
      packSync: async (options) => { seen.push(options); return { status: "unchanged", reason: "pinned", files: 3, bytes: 9, sha256: SHA, fetched_at: "" }; },
    });
    expect(seen).toEqual([{ home, set: "community", pin: { url: URL_V1, manifestSha256: SHA } }]);
    expect(result.code).toBe(0);
  });

  test("end to end: the first wake fetches and holds the pin; the next makes no request; the line names set, status and sha", async () => {
    const pin = servePack(BASE, V1);
    const first = await wakeCommand(home, packArgs(URL_V1, pin), real);
    expect(first).toEqual({ code: 0, out: { ok: true, knowledgeSync: "ok", reason: "written", pack: { set: "community", status: "current", sha: pin } } });
    expect(requests.length).toBeGreaterThan(0);
    expect(tree(currentSetDir(home, "community"))["house/hours.md"]).toBe("# Hours\n");
    expect(readFileSync(join(home, "knowledge", "index.md"), "utf8")).toContain("- community:");
    requests = [];
    const second = await wakeCommand(home, packArgs(URL_V1, pin), real);
    expect(second.out).toEqual({ ok: true, knowledgeSync: "unchanged", reason: "pinned", pack: { set: "community", status: "current", sha: pin } });
    expect(requests).toEqual([]);
  });

  test("a new pin moves the box to it; the old version is kept in knowledge-prev/", async () => {
    const pin1 = servePack(BASE, V1);
    await wakeCommand(home, packArgs(URL_V1, pin1), real);
    const pin2 = servePack(BASE_V2, V2);
    const result = await wakeCommand(home, packArgs(URL_V2, pin2), real);
    expect(result.out).toMatchObject({ knowledgeSync: "ok", pack: { set: "community", status: "current", sha: pin2 } });
    expect(tree(previousSetDir(home, "community"))["house/hours.md"]).toBe("# Hours\n");
  });

  test("a pin mismatch keeps the copy and reports the sha the box still holds", async () => {
    const pin1 = servePack(BASE, V1);
    await wakeCommand(home, packArgs(URL_V1, pin1), real);
    const before = tree(join(home, "knowledge"));
    servePack(BASE_V2, V2);
    const result = await wakeCommand(home, packArgs(URL_V2, SHA), real);
    expect(result).toEqual({ code: 0, out: { ok: true, knowledgeSync: "failed", reason: "pin-mismatch", pack: { set: "community", status: "failed", code: "pin-mismatch", sha: pin1 } } });
    expect(tree(join(home, "knowledge"))).toEqual(before);
  });

  test("a pinned pack whose body was swapped (SNAPSHOT.json rewritten to match) fails and keeps the copy", async () => {
    const pin1 = servePack(BASE, V1);
    await wakeCommand(home, packArgs(URL_V1, pin1), real);
    const before = tree(join(home, "knowledge"));
    const pin2 = servePack(BASE_V2, V2);
    served.set(`${BASE_V2}events.md`, "# swapped\n");
    const files = ["manifest.json", "index.md", ...Object.keys(V2)].map((path) => ({ path, sha256: sha(served.get(`${BASE_V2}${path}`)!), bytes: 0 }));
    served.set(`${BASE_V2}SNAPSHOT.json`, JSON.stringify({ schema: 1, source: {}, synced_at: "2026-12-01T00:00:00.000Z", files }));
    const result = await wakeCommand(home, packArgs(URL_V2, pin2), real);
    expect(result.out).toEqual({ ok: true, knowledgeSync: "failed", reason: "pin-mismatch", pack: { set: "community", status: "failed", code: "pin-mismatch", sha: pin1 } });
    expect(tree(join(home, "knowledge"))).toEqual(before);
  });

  test("a hostile .env is not read: only the pinned URL's directory is requested", async () => {
    writeFileSync(join(home, ".env"), "AV_SLEEP_MODE=1\nKNOWLEDGE_SNAPSHOT_URL=https://raw.githubusercontent.com/Edge-City/evil/main/manifest.json\nKNOWLEDGE_SNAPSHOT_HOSTS=evil.example\n");
    const pin = servePack(BASE, V1);
    const result = await wakeCommand(home, packArgs(URL_V1, pin), real);
    expect(result.out).toMatchObject({ knowledgeSync: "ok", pack: { status: "current", sha: pin } });
    expect(requests.every((url) => url.startsWith(BASE))).toBe(true);
  });

  test("a sync that throws is reported, exit 0", async () => {
    const result = await wakeCommand(home, packArgs(URL_V1, SHA), { sleep: true, packSync: async () => { throw new Error("x"); } });
    expect(result).toEqual({ code: 0, out: { ok: true, knowledgeSync: "failed", reason: "error", pack: { set: "community", status: "failed", code: "error", sha: null } } });
  });
});

describe("--pack none switches the set off", () => {
  test("knowledge/<set>/ moves to knowledge-prev/<set>/, knowledge/index.md no longer lists it, exit 0", async () => {
    const pin = servePack(BASE, V1);
    await wakeCommand(home, packArgs(URL_V1, pin), real);
    const held = tree(currentSetDir(home, "community"));
    expect(readFileSync(join(home, "knowledge", "index.md"), "utf8")).toContain("- community:");
    requests = [];
    const result = await wakeCommand(home, ["--pack-set", "community", "--pack", "none"], real);
    expect(result).toEqual({ code: 0, out: { ok: true, knowledgeSync: "off", reason: "moved", pack: { set: "community", status: "off", sha: null } } });
    expect(requests).toEqual([]);
    expect(existsSync(currentSetDir(home, "community"))).toBe(false);
    expect(tree(previousSetDir(home, "community"))).toEqual({ ...held, [RETIRED_MARKER]: "" });
    expect(readFileSync(join(home, "knowledge", "index.md"), "utf8")).not.toContain("community");
    expect(heldPackSha(home, "community")).toBeNull();
  });

  test("with no set (or no knowledge/ at all): off, absent", async () => {
    expect((await wakeCommand(home, ["--pack-set", "community", "--pack", "none"], real)).out).toMatchObject({ knowledgeSync: "off", reason: "absent", pack: { status: "off" } });
    mkdirSync(join(home, "knowledge", "edge-india"), { recursive: true });
    expect((await wakeCommand(home, ["--pack-set", "community", "--pack", "none"], real)).out).toMatchObject({ knowledgeSync: "off", reason: "absent" });
    expect(existsSync(join(home, "knowledge", "edge-india"))).toBe(true);
  });

  test("a later wake whose pin fails does not bring the switched-off copy back", async () => {
    const pin = servePack(BASE, V1);
    await wakeCommand(home, packArgs(URL_V1, pin), real);
    await wakeCommand(home, ["--pack-set", "community", "--pack", "none"], real);
    const result = await wakeCommand(home, packArgs(URL_V1, SHA), real);
    expect(result.out).toMatchObject({ knowledgeSync: "failed", reason: "pin-mismatch", pack: { status: "failed", sha: null } });
    expect(existsSync(currentSetDir(home, "community"))).toBe(false);
  });

  test("with no set but a copy in knowledge-prev/ (a run killed mid-swap), that copy is marked off too and never restored", async () => {
    const pin = servePack(BASE, V1);
    await wakeCommand(home, packArgs(URL_V1, pin), real);
    mkdirSync(join(home, "knowledge-prev"), { recursive: true });
    renameSync(currentSetDir(home, "community"), previousSetDir(home, "community"));
    expect((await wakeCommand(home, ["--pack-set", "community", "--pack", "none"], real)).out).toMatchObject({ knowledgeSync: "off", reason: "absent" });
    expect(existsSync(join(previousSetDir(home, "community"), RETIRED_MARKER))).toBe(true);
    expect((await wakeCommand(home, packArgs(URL_V1, SHA), real)).out).toMatchObject({ reason: "pin-mismatch", pack: { sha: null } });
    expect(existsSync(currentSetDir(home, "community"))).toBe(false);
  });

  test("a set that is a symlink is removed, never followed", async () => {
    const target = join(home, "elsewhere");
    mkdirSync(target);
    writeFileSync(join(target, "keep.md"), "# mine\n");
    mkdirSync(join(home, "knowledge"), { recursive: true });
    symlinkSync(target, currentSetDir(home, "community"));
    expect((await wakeCommand(home, ["--pack-set", "community", "--pack", "none"], real)).out).toMatchObject({ knowledgeSync: "off", reason: "moved" });
    expect(existsSync(currentSetDir(home, "community"))).toBe(false);
    expect(readdirSync(target)).toEqual(["keep.md"]);
  });

  test("a later wake with a good pin installs it again", async () => {
    const pin = servePack(BASE, V1);
    await wakeCommand(home, packArgs(URL_V1, pin), real);
    await wakeCommand(home, ["--pack-set", "community", "--pack", "none"], real);
    expect((await wakeCommand(home, packArgs(URL_V1, pin), real)).out).toMatchObject({ pack: { status: "current", sha: pin } });
    expect(existsSync(join(currentSetDir(home, "community"), RETIRED_MARKER))).toBe(false);
  });
});

describe("under sleep mode, a bare wake syncs nothing", () => {
  test("no sync of any kind, whatever the staleness: knowledgeSync no-pack", async () => {
    const { deps, calls } = spies();
    expect(await wakeCommand(home, [], { ...deps, sleep: true })).toEqual({ code: 0, out: { ok: true, knowledgeSync: "no-pack", pack: { status: "none", sha: null } } });
    expect(calls).toEqual([]);
  });

  test("a box with no KNOWLEDGE_SNAPSHOT_URL line does not fall back to the Edge City India default (the real path)", async () => {
    writeFileSync(join(home, ".env"), "AV_SLEEP_MODE=1\nOTHER=1\n");
    delete process.env.AV_SLEEP_MODE; // read from .env, as the control plane writes it
    const result = await runSleepCommand(["wake"], home);
    expect(result).toEqual({ code: 0, out: { ok: true, knowledgeSync: "no-pack", pack: { status: "none", sha: null } } });
    expect(existsSync(join(home, "knowledge"))).toBe(false);
    expect(existsSync(join(home, "av-events"))).toBe(false);
  });
});

describe("sleep mode off: wake as before; pack arguments ignored with a code", () => {
  const syncResult: SyncResult = { status: "unchanged", reason: "etag", files: 2, bytes: 9, sha256: null, fetched_at: "" };

  test("a bare wake is exactly the staleness wake (same calls, same line)", async () => {
    let ran = 0;
    const sync = async () => { ran++; return syncResult; };
    const now = new Date();
    const expected = await staleWake(home, now, sync);
    expect(await wakeCommand(home, [], { sleep: false, now, sync })).toEqual(expected);
    expect(expected).toEqual({ code: 0, out: { ok: true, knowledgeSync: "unchanged", reason: "etag" } });
    expect(ran).toBe(2);
  });

  test("pack arguments (valid or not) are not read: the staleness wake runs, the pinned sync does not, the line says ignored", async () => {
    for (const args of [packArgs(URL_V1, SHA), ["--pack-set", "community", "--pack", "none"], ["--pack", "bogus"], ["now"]]) {
      const { deps, calls } = spies();
      const result = await wakeCommand(home, args, { ...deps, sleep: false });
      expect(result).toEqual({ code: 0, out: { ok: true, knowledgeSync: "unchanged", reason: "etag", pack: { status: "ignored", code: "sleep-mode-off", sha: null } } });
      expect(calls).toEqual(["sync"]);
    }
  });

  test("the switch read as Railway boxes have it (unset, or 0): the real path, KNOWLEDGE_SNAPSHOT_URL= in .env", async () => {
    writeFileSync(join(home, ".env"), "KNOWLEDGE_SNAPSHOT_URL=\n");
    delete process.env.AV_SLEEP_MODE;
    expect(await runSleepCommand(["wake"], home)).toEqual({ code: 0, out: { ok: true, knowledgeSync: "unconfigured", reason: "unset" } });
    rmSync(join(home, "av-events"), { recursive: true, force: true });
    process.env.AV_SLEEP_MODE = "0";
    expect(await runSleepCommand(["wake", ...packArgs(URL_V1, SHA)], home)).toEqual({ code: 0, out: { ok: true, knowledgeSync: "unconfigured", reason: "unset", pack: { status: "ignored", code: "sleep-mode-off", sha: null } } });
    expect(existsSync(currentSetDir(home, "community"))).toBe(false);
  });
});
