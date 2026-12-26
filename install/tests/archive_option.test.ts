/**
 * Slice 7 item 7.6: the pusher runs only behind its switch on a relay-only box (install/archive_option.ts), and with
 * the switch off the overlay's output is today's: `sleep.ts wake` prints and does exactly what it did, spawns
 * nothing and imports no pusher module, and the installer reaches no archive module at all.
 */
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

test("S3 (review-b): GATEWAY_RELAY_ALLOW_DIRECT_PLATFORMS in $HERMES_HOME/.env (which Hermes loads over its environment) also turns the switch off, read failing closed; the switch word itself is never read from .env (mutant: .env ignored)", () => {
  const home = mkdtempSync(join(tmpdir(), "av-test-archive-option-"));
  try {
    const on = { ...RELAY, [ARCHIVE_PUSH_ENV]: "1" };
    expect(archivePushOn(on, home)).toBe(true); // no .env
    const N = "GATEWAY_RELAY_ALLOW_DIRECT_PLATFORMS";
    for (const [text, want] of [
      [`${N}=true\n`, false],
      [`export ${N}=telegram # direct again\n`, false],
      [`${N}=\nOTHER=1\n`, true], // the one form read as unset: a plain blank line
      [`${N}=\r\nOTHER=1\r\n`, true],
      ["AV_ARCHIVE_PUSH=0\nOTHER='x'\n", true], // the name absent; the switch is the process environment's
      ["OTHER=\"a\nb\"\n", true], // a multi-line value, but the name nowhere: nothing can set it
      // Every other form refuses, whatever our reader would make of it (python-dotenv may read it as set):
      [`${N}=true\n${N}=\n`, false], // a second assignment, last blank
      [`${N}=\n${N}=\n`, false],
      [`'${N}'=true\n`, false], // a quoted key
      [`"${N}"=\n`, false],
      [`export ${N}=\n`, false],
      [` ${N}=\n`, false],
      [`${N} =\n`, false],
      [`${N}= \n`, false],
      [`${N}=''\n`, false],
      [`${N}=""\n`, false],
      [`${N}="\ntrue"\n`, false], // a multi-line quoted value
      [`OTHER="a\n${N}=\n"\n`, false], // the clean line inside another key's multi-line value
      [`${N}=\nOTHER="unterminated\n`, false], // an unterminated quote anywhere
      [`# ${N}=true\n${N}=\n`, false],
      [`\uFEFF${N}=\n`, false],
    ] as const) {
      writeFileSync(join(home, ".env"), text);
      expect([text, archivePushOn(on, home), relayOnly(RELAY, home)]).toEqual([text, want, want]);
    }
    writeFileSync(join(home, ".env"), "AV_ARCHIVE_PUSH=1\n");
    expect(archivePushOn(RELAY, home)).toBe(false);
    // A .env that exists but cannot be read (here a directory): refused.
    rmSync(join(home, ".env"));
    mkdirSync(join(home, ".env"));
    expect(archivePushOn(on, home)).toBe(false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("byte-equal off: a wake's result is returned as it is, nothing spawned; on, the start trigger is spawned and named", async () => {
  const result: Result = { code: 0, out: { ok: true, knowledgeSync: "no-pack", pack: { status: "none", sha: null } } };
  const before = JSON.stringify(result);
  const spawned: unknown[] = [];
  const spy = (env: NodeJS.ProcessEnv) => { spawned.push(env); return "spawned"; };
  for (const env of [{}, { ...RELAY }, { ...RELAY, [ARCHIVE_PUSH_ENV]: "0" }]) {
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

test("S1 (review-b VERDICT L74480): GATEWAY_RELAY_URL named in $HERMES_HOME/.env (blank or not: Hermes loads it over the environment), or the relay platform named in config.yaml or gateway.json (where `enabled: false` would hand the box back its native adapters), turns the switch off, read by text, failing closed (mutants: the .env URL ignored; config.yaml ignored)", () => {
  const home = mkdtempSync(join(tmpdir(), "av-test-archive-option-s1-"));
  try {
    const on = { ...RELAY, [ARCHIVE_PUSH_ENV]: "1" };
    expect(archivePushOn(on, home)).toBe(true);
    for (const [text, want] of [
      ["GATEWAY_RELAY_URL=\n", false], // blank: Hermes's relay-exclusive pass sees no URL, direct platforms stay on
      ["GATEWAY_RELAY_URL=wss://elsewhere.example/relay\n", false], // any value: the name is refused, not judged
      ["export GATEWAY_RELAY_URL=\n", false],
      ["OTHER=1\n", true],
    ] as const) {
      writeFileSync(join(home, ".env"), text);
      expect([text, archivePushOn(on, home)]).toEqual([text, want]);
    }
    rmSync(join(home, ".env"));
    for (const file of ["config.yaml", "gateway.json"]) {
      for (const [text, want] of [
        ["platforms:\n  relay:\n    enabled: false\n", false],
        ["platforms: {Relay: {enabled: no}}\n", false],
        ['{"platforms": {"relay": {"enabled": false}}}\n', false],
        ['platforms:\n  "rel\\x61y":\n    enabled: false\n', false], // an escape that spells it
        ["model: some-model\nplugins:\n  enabled: [av-approval]\n", true], // a config with no relay: unchanged
      ] as const) {
        writeFileSync(join(home, file), text);
        expect([file, text, archivePushOn(on, home), relayOnly(RELAY, home)]).toEqual([file, text, want, want]);
      }
      // a file that exists but cannot be read (here a directory): refused
      rmSync(join(home, file));
      mkdirSync(join(home, file));
      expect([file, archivePushOn(on, home)]).toEqual([file, false]);
      rmSync(join(home, file), { recursive: true });
    }
    expect(archivePushOn(on, home)).toBe(true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("N1 (review-b VERDICT L74573, lead ANSWER L74575): with the switch word on, a box that does not read as relay-only is refused with its reason, counted in archive-status.json (relay_refused, last_relay_refusal) and named in the command's answer; with the switch word off nothing is noted (mutants: no note; the reason dropped from the answer)", async () => {
  const { runArchiveCommand, noteRelayRefusal } = await import("../archive_push");
  const { relayOffReason } = await import("../archive_option");
  const home = mkdtempSync(join(tmpdir(), "av-test-archive-option-n1-"));
  const status = () => JSON.parse(readFileSync(join(home, "av-events", "archive-status.json"), "utf8"));
  try {
    const on = { ...RELAY, [ARCHIVE_PUSH_ENV]: "1" };
    expect(relayOffReason(on, home)).toBe(null);
    expect(relayOffReason({ [ARCHIVE_PUSH_ENV]: "1" }, home)).toBe("relay_url_unset");
    expect(relayOffReason({ ...on, GATEWAY_RELAY_ALLOW_DIRECT_PLATFORMS: "telegram" }, home)).toBe("allow_direct_env");
    writeFileSync(join(home, "config.yaml"), "platforms:\n  relay:\n    enabled: false\n");
    expect(relayOffReason(on, home)).toBe("relay_in_config");
    // the switch off: not a refusal, nothing written
    expect(noteRelayRefusal(home, { ...RELAY }, new Date("2026-12-04T12:00:00Z"))).toBe(null);
    expect(() => status()).toThrow();
    // the command, switch on, config naming the relay: refused, the reason answered and counted
    const r = await runArchiveCommand(["push"], on, home);
    expect(r).toEqual({ code: 2, out: { ok: false, error: "archive-push-off", reason: "relay_in_config" } });
    expect(status().relay_refused).toEqual({ relay_in_config: 1 });
    expect(status().last_relay_refusal.code).toBe("relay_in_config");
    expect(noteRelayRefusal(home, on, new Date("2026-12-04T12:01:00Z"))).toBe("relay_in_config");
    expect(status().relay_refused).toEqual({ relay_in_config: 2 });
    expect(JSON.stringify(status())).not.toContain("enabled");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("N1 on the wake (review-b VERDICT L74581): the switch word on but the box not relay-only: the wake, the only automatic entry, notes the refusal by reason in archive-status.json and its line says archive relay-refused:<reason>; nothing is spawned; the switch word off stays byte-equal (mutant: the wake returns before noting)", async () => {
  const home = mkdtempSync(join(tmpdir(), "av-test-archive-option-wake-"));
  try {
    const result: Result = { code: 0, out: { ok: true } };
    const spawned: unknown[] = [];
    const spy = (env: NodeJS.ProcessEnv) => { spawned.push(env); return "spawned"; };
    const noUrl = await withArchivePush(result, { [ARCHIVE_PUSH_ENV]: "1" }, spy, home);
    expect(noUrl.out.archive).toBe("relay-refused:relay_url_unset");
    writeFileSync(join(home, "config.yaml"), "platforms:\n  relay:\n    enabled: false\n");
    const cfg = await withArchivePush(result, { ...RELAY, [ARCHIVE_PUSH_ENV]: "1" }, spy, home);
    expect(cfg.out.archive).toBe("relay-refused:relay_in_config");
    expect(spawned).toEqual([]);
    const st = JSON.parse(readFileSync(join(home, "av-events", "archive-status.json"), "utf8"));
    expect([st.relay_refused, st.last_relay_refusal.code]).toEqual([{ relay_url_unset: 1, relay_in_config: 1 }, "relay_in_config"]);
    // the switch word off: byte-equal, nothing written
    const off = await withArchivePush(result, { ...RELAY }, spy, home);
    expect(off).toBe(result);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the wake's refusal note never runs as root (review-b VERDICT L74588 S1): euid 0 answers archive as-root and writes nothing (mutant: the guard removed)", async () => {
  const home = mkdtempSync(join(tmpdir(), "av-test-archive-option-root-"));
  const real = process.geteuid;
  try {
    (process as { geteuid?: () => number }).geteuid = () => 0;
    const out = await withArchivePush({ code: 0, out: { ok: true } }, { [ARCHIVE_PUSH_ENV]: "1" }, () => "spawned", home);
    expect(out.out.archive).toBe("as-root");
    expect(() => readFileSync(join(home, "av-events", "archive-status.json"), "utf8")).toThrow();
  } finally {
    (process as { geteuid?: () => number }).geteuid = real;
    rmSync(home, { recursive: true, force: true });
  }
});
