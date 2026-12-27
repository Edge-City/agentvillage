/**
 * O.161 precondition p: `configureRelaySlashAccess` writes SEC-6's slash gate for the web chat. Hermes v2026.9.24 files a
 * web chat under its generic `relay` platform (gateway/relay/ws_transport.py `_event_from_wire`: a frame platform Hermes
 * has no name for, `web`, becomes `Platform.RELAY`) and resolves slash access from `platforms.relay.extra`
 * (gateway/slash_access.py `policy_for_source`). The same four keys and values as Telegram's, by the same machinery
 * (`configurePlatformSlashAccess`); Telegram's step is unchanged.
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import YAML from "yaml";

import {
  configureRelaySlashAccess,
  configureSlashAccess,
  dumpConfig,
  RESIDENT_SLASH_COMMANDS,
  SLASH_ACCESS_KEYS,
  SLASH_NO_ADMIN,
} from "../config";
import {
  installStatusPath,
  recordRelaySlashAccessStatus,
  recordSlashAccessStatus,
  relaySlashAccessFailedLine,
  writeInstallStatus,
} from "../install_status";

const HERMES_REF = "/Users/carter/dev/hermes-agent-ref-v2026.9.24";
const REPO_ROOT = join(import.meta.dir, "..", "..");
const ORIGINAL = { home: process.env.HERMES_HOME, admins: process.env.AV_SLASH_ADMIN_IDS };
let logSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  logSpy = spyOn(console, "log").mockImplementation(() => {});
  delete process.env.AV_SLASH_ADMIN_IDS;
});

afterEach(() => {
  logSpy.mockRestore();
  for (const [name, value] of [["HERMES_HOME", ORIGINAL.home], ["AV_SLASH_ADMIN_IDS", ORIGINAL.admins]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function withText(text: string | null): string {
  const home = mkdtempSync(join(tmpdir(), "agentvillage-relay-slash-"));
  process.env.HERMES_HOME = home;
  const path = join(home, "config.yaml");
  if (text !== null) writeFileSync(path, text);
  return path;
}

const read = (path: string) => YAML.parse(readFileSync(path, "utf8")) as Record<string, any>;
const lines = (): string[] => logSpy.mock.calls.map((c: unknown[]) => String(c[0]));
const logged = () => lines().join("\n");

/** What a group is offered: the resident list less the commands that answer from beyond the group's own session. */
const PRIVATE_CHAT_ONLY = ["save", "insights", "memory"];
const GROUP_COMMANDS = RESIDENT_SLASH_COMMANDS.filter((name) => !PRIVATE_CHAT_ONLY.includes(name));
const SENTINEL_KEYS = {
  allow_admin_from: [SLASH_NO_ADMIN],
  group_allow_admin_from: [SLASH_NO_ADMIN],
  user_allowed_commands: [...RESIDENT_SLASH_COMMANDS],
  group_user_allowed_commands: GROUP_COMMANDS,
};
const RELAY_DONE = `→ web chat slash access: a web chat may run ${RESIDENT_SLASH_COMMANDS.length} commands; /model and config commands are admin-only`;

test("relay: fresh config writes each of the four keys under platforms.relay.extra, Telegram's values exactly", () => {
  const path = withText(null);
  expect(configureRelaySlashAccess()).toBeNull();
  const extra = read(path).platforms.relay.extra;
  expect(Object.keys(extra)).toEqual([...SLASH_ACCESS_KEYS]);
  for (const key of SLASH_ACCESS_KEYS) expect([key, extra[key]]).toEqual([key, SENTINEL_KEYS[key]]);
  expect(read(path).platforms).not.toHaveProperty("telegram"); // the relay step writes no Telegram key
  expect(read(path).platforms.relay).not.toHaveProperty("enabled"); // never an enable: no adapter starts for the key
  expect(lines()).toEqual([RELAY_DONE]);
});

test("relay: a hand-set admin id and command list on relay are overwritten, the promoted top-level copy too; other keys kept", () => {
  const path = withText(
    YAML.stringify({
      platforms: {
        relay: {
          user_allowed_commands: ["model"],
          allow_admin_from: "1",
          extra: { allow_admin_from: ["1"], group_allow_admin_from: [], group_user_allowed_commands: ["config"], slack: { unfurl_links: false } },
        },
        telegram: { extra: { disable_link_previews: true } },
      },
    }),
  );
  expect(configureRelaySlashAccess()).toBeNull();
  const relay = read(path).platforms.relay;
  expect(relay.extra).toEqual({ ...SENTINEL_KEYS, slack: { unfurl_links: false } });
  expect(relay.user_allowed_commands).toEqual([...RESIDENT_SLASH_COMMANDS]);
  expect(relay.allow_admin_from).toEqual([SLASH_NO_ADMIN]);
  expect(relay).not.toHaveProperty("group_allow_admin_from"); // a key that was not promoted is not added at the top
  expect(read(path).platforms.telegram).toEqual({ extra: { disable_link_previews: true } });
});

test("relay: the four keys are deleted from every block Hermes may read over platforms.relay", () => {
  const competing = { allow_admin_from: [], user_allowed_commands: ["model"], keep: "root" };
  const path = withText(
    YAML.stringify({
      relay: { ...competing, extra: { group_user_allowed_commands: ["model"], keep: 1 } },
      gateway: {
        relay: { group_allow_admin_from: [], extra: { allow_admin_from: [], keep: 2 } },
        platforms: { relay: { ...competing, extra: { group_allow_admin_from: [] } } },
      },
    }),
  );
  expect(configureRelaySlashAccess()).toBeNull();
  const doc = read(path);
  for (const block of [doc.relay, doc.relay.extra, doc.gateway.relay, doc.gateway.relay.extra,
    doc.gateway.platforms.relay, doc.gateway.platforms.relay.extra]) {
    for (const key of SLASH_ACCESS_KEYS) expect(block).not.toHaveProperty(key);
  }
  expect(doc.relay.keep).toBe("root");
  expect(doc.relay.extra.keep).toBe(1);
  expect(doc.gateway.relay.extra.keep).toBe(2);
  expect(doc.platforms.relay.extra).toEqual(SENTINEL_KEYS);
  expect(logged()).toContain("→ web chat slash access: removed relay.allow_admin_from (Hermes would read it over platforms.relay)");
  expect(logged()).toContain("→ web chat slash access: removed gateway.relay.extra.allow_admin_from");
  expect(logged()).toContain("→ web chat slash access: removed gateway.platforms.relay.user_allowed_commands");
  expect(logged()).not.toContain("→ slash access:"); // Telegram's wording is Telegram's alone
});

test("relay: an uneditable level, a merge key or an unparsable file writes nothing and returns the reason", () => {
  for (const [text, why] of [
    ["platforms:\n  relay: oops\n", "platforms.relay is not a mapping"],
    ["platforms:\n  relay:\n    extra: [a]\n", "platforms.relay.extra is not a mapping"],
    ["platforms: [relay]\n", "platforms is not a mapping"],
    ["base: &b {a: 1}\nplatforms:\n  relay:\n    extra:\n      <<: *b\n", 'YAML merge key "<<" under platforms.relay.extra'],
    ["base: &b {a: 1}\nrelay:\n  <<: *b\n", 'YAML merge key "<<" under relay'],
    ["rdef: &r {relay: {extra: {allow_admin_from: []}}}\ngateway:\n  <<: *r\n", 'YAML merge key "<<" under gateway'],
    ["platforms:\n  relay: {}\nplatforms:\n  relay: {allow_admin_from: []}\n", "parse_error"],
    ["- a list\n", "the top level of config.yaml is not a mapping"],
  ] as const) {
    logSpy.mockClear();
    const path = withText(text);
    expect([text, configureRelaySlashAccess()]).toEqual([text, why]);
    expect(readFileSync(path, "utf8")).toBe(text);
    expect(lines()).toEqual([`→ error: ${why}; web chat slash access NOT configured (a web chat can run /model)`]);
  }
});

test("relay: a second run is byte-identical and does not rewrite the file", () => {
  const path = withText("platforms:\n  relay:\n    extra:\n      slack:\n        unfurl_links: false\n");
  configureSlashAccess();
  configureRelaySlashAccess();
  const first = readFileSync(path, "utf8");
  writeFileSync(path, `# a comment the installer's writer would drop\n${first}`);
  const commented = readFileSync(path, "utf8");
  expect(configureSlashAccess()).toBeNull();
  expect(configureRelaySlashAccess()).toBeNull();
  expect(readFileSync(path, "utf8")).toBe(commented); // nothing changed, so nothing was written
});

test("relay: recordRelaySlashAccessStatus sets its own field, leaving slash_access_failed alone", () => {
  const home = mkdtempSync(join(tmpdir(), "agentvillage-relay-slash-status-"));
  expect(recordRelaySlashAccessStatus(home, "x")).toBe(false); // no status file written this run
  writeInstallStatus(home, []);
  expect(recordSlashAccessStatus(home, null)).toBe(true);
  expect(recordRelaySlashAccessStatus(home, "platforms.relay is not a mapping")).toBe(true);
  expect(JSON.parse(readFileSync(installStatusPath(home), "utf8"))).toMatchObject({
    version: 1, cron_failed: [], slash_access_failed: null, relay_slash_access_failed: "platforms.relay is not a mapping",
  });
  expect(relaySlashAccessFailedLine("platforms.relay is not a mapping")).toBe(
    'agentvillage-install: relay_slash_access_failed="platforms.relay is not a mapping"',
  );
});

/** Run install.ts end to end over `configText`, as the control plane does (--no-restart). */
function runInstall(configText: string): { code: number | null; stdout: string; status: Record<string, unknown> } {
  const home = mkdtempSync(join(tmpdir(), "agentvillage-relay-slash-install-"));
  const fakeHermes = join(home, "fake-hermes");
  writeFileSync(fakeHermes, "#!/bin/sh\nexit 127\n");
  chmodSync(fakeHermes, 0o755);
  writeFileSync(join(home, "config.yaml"), configText);
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, HERMES_HOME: home, HERMES_BIN: fakeHermes };
  for (const key of ["AV_APPROVAL_ENABLED", "AV_RECALL_ENABLED", "AV_SLASH_ADMIN_IDS"]) delete env[key];
  const run = Bun.spawnSync({
    cmd: ["bun", join(REPO_ROOT, "install", "install.ts"), "--no-restart", "--skip-crons", "--skip-index"],
    cwd: REPO_ROOT, env, stdout: "pipe", stderr: "pipe",
  });
  const statusPath = installStatusPath(home);
  const status = existsSync(statusPath) ? JSON.parse(readFileSync(statusPath, "utf8")) : {};
  return { code: run.exitCode, stdout: run.stdout.toString(), status };
}

test("relay: install.ts runs every other step, records relay_slash_access_failed (its own word) and exits non-zero", () => {
  const why = "platforms.relay is not a mapping";
  const run = runInstall("platforms:\n  relay: oops\n");
  expect(run.code).toBe(1);
  expect(run.stdout).toContain(`agentvillage-install: relay_slash_access_failed=${JSON.stringify(why)}`);
  expect(run.stdout).not.toContain("agentvillage-install: slash_access_failed=");
  expect(run.stdout).toContain("✓ installed"); // the remaining steps ran first
  expect(run.status.relay_slash_access_failed).toBe(why);
  expect(run.status.slash_access_failed).toBeNull(); // Telegram's gate was written: the status file says which
});

test("relay: a config.yaml that cannot be parsed records relay_slash_access_failed=parse_error too and exits 1", () => {
  const run = runInstall("platforms:\n  relay: {}\nplatforms:\n  relay: {allow_admin_from: []}\n");
  expect(run.code).toBe(1);
  expect(run.stdout).toContain('agentvillage-install: slash_access_failed="parse_error"');
  expect(run.stdout).toContain('agentvillage-install: relay_slash_access_failed="parse_error"');
  expect(run.status).toMatchObject({ slash_access_failed: "parse_error", relay_slash_access_failed: "parse_error" });
});

test("relay: install.ts runs the step right after Telegram's and fails the run on it before the receipt", () => {
  const source = readFileSync(join(REPO_ROOT, "install", "install.ts"), "utf8");
  const telegram = source.indexOf("const slashAccessFailed = configureSlashAccess();");
  const relay = source.indexOf("const webSlashAccessFailed = configureRelaySlashAccess();");
  // A relay that fronts LINE chats: the same gate for them, recorded and reported as this step, the web chat's reason first.
  const line = source.indexOf("const lineSlashAccessFailed = configureLineSlashAccess();");
  const both = source.indexOf("const relaySlashAccessFailed = webSlashAccessFailed ?? lineSlashAccessFailed ?? otherSlashAccessFailed;");
  expect(telegram).toBeGreaterThan(0);
  expect(relay).toBeGreaterThan(telegram);
  expect(line).toBeGreaterThan(relay);
  expect(both).toBeGreaterThan(line);
  expect(both).toBeLessThan(source.indexOf("const modelAllowFailed = configureModelAllow();"));
  expect(source).toContain("recordRelaySlashAccessStatus(hermesHome(), relaySlashAccessFailed);");
  expect(source).toContain("recordRelaySlashAccessStatus(hermesHome(), parseFailed);");
  expect(source).toContain("console.log(relaySlashAccessFailedLine(parseFailed));");
  const tail = source.slice(source.indexOf("if (relaySlashAccessFailed) {"));
  expect(tail.indexOf("console.log(relaySlashAccessFailedLine(relaySlashAccessFailed));")).toBeGreaterThan(0);
  expect(tail.indexOf("process.exitCode = 1;")).toBeGreaterThan(0);
  expect(tail.indexOf("process.exitCode = 1;")).toBeLessThan(tail.indexOf("const receipt = codeExecFailed ? null : gateReceiptLine();"));
});

/**
 * The Telegram-unchanged proof. install.ts rewrites config.yaml through `writeConfig` before the slash steps
 * (`setTerminalCwd` and the steps after it), so each fixture is seeded as that writer leaves it. Each runs twice: the
 * Telegram step alone (as before this change), and the Telegram step then the relay step (as install.ts runs them now).
 * Telegram's return value and log lines are the same, the relay step adds its own lines after them, and where it writes,
 * the second file is the first byte for byte with the `platforms.relay` block added and nothing else. A second run of
 * both steps writes nothing.
 */
test("relay: over every fixture config, the only difference the relay step makes is the platforms.relay block", () => {
  const PROOF_FIXTURES: Array<[string, string | null]> = [
    ["no config.yaml", null],
    ["an empty file", ""],
    [
      "a Telegram box as the roll leaves it",
      YAML.stringify({
        model: { default: "google/gemini-3.5-flash", max_tokens: 4096 },
        platforms: {
          telegram: {
            gateway_restart_notification: false,
            extra: { drop_pending_on_cold_boot: false, disable_link_previews: true, ...SENTINEL_KEYS, command_menu: { priority: ["village"] } },
          },
        },
        display: { platforms: { telegram: { show_reasoning: false }, relay: { show_reasoning: false, tool_progress: "off" } } },
        streaming: { enabled: false },
      }),
    ],
    [
      "stale Telegram values and a promoted copy",
      YAML.stringify({ platforms: { telegram: { user_allowed_commands: ["model"], extra: { allow_admin_from: ["999"] } }, discord: { enabled: false } } }),
    ],
    [
      "competing Telegram blocks",
      YAML.stringify({
        telegram: { allow_admin_from: [], extra: { group_user_allowed_commands: ["model"] } },
        gateway: { telegram: { extra: { allow_admin_from: [] } }, platforms: { telegram: { user_allowed_commands: ["model"] } } },
      }),
    ],
    ["platforms after other sections", YAML.stringify({ a: 1, platforms: { telegram: {} }, z: { y: [1, 2] } })],
    ["platforms.telegram not a mapping", "platforms:\n  telegram: oops\n"],
    ["platforms not a mapping", "platforms: [telegram]\n"],
    ["a top level that is not a mapping", "- just\n- a list\n"],
    ["a merge key under Telegram", "base: &b {a: 1}\nplatforms:\n  telegram:\n    extra:\n      <<: *b\n"],
    ["a duplicate key", "platforms:\n  telegram: {}\nplatforms:\n  telegram: {allow_admin_from: []}\n"],
  ];
  const seeded = (text: string): string => {
    let doc: unknown;
    try {
      doc = YAML.parse(text);
    } catch {
      return text; // unparsable: the roll stops before any writer runs
    }
    return typeof doc === "object" && doc !== null && !Array.isArray(doc) ? dumpConfig(doc as Record<string, unknown>) : text;
  };
  const bytes = (path: string): string | null => (existsSync(path) ? readFileSync(path, "utf8") : null);
  const RELAY_BLOCK = dumpConfig({ platforms: { relay: { extra: SENTINEL_KEYS } } }).split("\n").slice(1).filter((l) => l !== "");
  const relayWrote: string[] = [];

  for (const [name, fixture] of PROOF_FIXTURES) {
    const seed = fixture === null ? null : seeded(fixture);

    // Before: the Telegram step alone.
    logSpy.mockClear();
    const before = withText(seed);
    const telegramBefore = configureSlashAccess();
    const linesBefore = lines();
    const textBefore = bytes(before);

    // Now: the Telegram step, then the relay step.
    logSpy.mockClear();
    const now = withText(seed);
    const telegramNow = configureSlashAccess();
    const relayNow = configureRelaySlashAccess();
    const linesNow = lines();
    const textNow = bytes(now);

    expect([name, telegramNow]).toEqual([name, telegramBefore]);
    expect([name, linesNow.slice(0, linesBefore.length)]).toEqual([name, linesBefore]);
    const added = linesNow.slice(linesBefore.length);
    expect([name, added.at(-1)]).toEqual([name, relayNow === null ? RELAY_DONE : expect.stringMatching(/; web chat slash access NOT configured \(a web chat can run \/model\)$/)]);
    for (const line of added) expect([name, line]).toEqual([name, expect.stringMatching(/^→ (web chat slash access: |error: )/)]);

    if (relayNow !== null) {
      expect([name, textNow]).toEqual([name, textBefore]);
      continue;
    }
    relayWrote.push(name);
    const all = textNow!.split("\n");
    const top = all.indexOf("platforms:");
    const at = all.indexOf(RELAY_BLOCK[0]!, top);
    expect([name, top >= 0, all.slice(at, at + RELAY_BLOCK.length)]).toEqual([name, true, RELAY_BLOCK]);
    const rest = [...all.slice(0, at), ...all.slice(at + RELAY_BLOCK.length)].join("\n");
    expect([name, rest]).toEqual([name, textBefore ?? ""]);

    // The same in the parsed document: drop platforms.relay and the rest is the Telegram step's, key order included.
    const docNow = YAML.parse(textNow!) as { platforms: Record<string, unknown> };
    expect(docNow.platforms.relay).toEqual({ extra: SENTINEL_KEYS });
    delete docNow.platforms.relay;
    expect([name, JSON.stringify(docNow)]).toEqual([name, JSON.stringify(YAML.parse(textBefore ?? "") ?? { platforms: {} })]);

    // A second run of both steps writes nothing.
    expect([name, configureSlashAccess(), configureRelaySlashAccess()]).toEqual([name, telegramBefore, null]);
    expect([name, bytes(now)]).toEqual([name, textNow]);
  }
  const unwritable = ["platforms not a mapping", "a top level that is not a mapping", "a merge key under Telegram", "a duplicate key"];
  expect(relayWrote).toEqual(PROOF_FIXTURES.map(([n]) => n).filter((n) => !unwritable.includes(n)));
});

test.skipIf(!existsSync(join(HERMES_REF, "gateway/slash_access.py")))(
  "relay: Hermes reads these four keys per scope from the platform's extra, and files an unknown frame platform under relay",
  () => {
    const access = readFileSync(join(HERMES_REF, "gateway/slash_access.py"), "utf8");
    for (const key of SLASH_ACCESS_KEYS) expect(access).toContain(`"${key}"`);
    expect(access).toContain("platforms.get(source.platform)");
    const wire = readFileSync(join(HERMES_REF, "gateway/relay/ws_transport.py"), "utf8");
    expect(wire).toContain('platform_enum = Platform(src.get("platform", "relay"))');
    expect(wire).toContain("platform_enum = Platform.RELAY");
    const config = readFileSync(join(HERMES_REF, "gateway/config.py"), "utf8");
    expect(config).toContain('RELAY = "relay"');
    expect(config).toContain("enabled: bool = False"); // PlatformConfig: a block with no `enabled` key starts nothing
  },
);
