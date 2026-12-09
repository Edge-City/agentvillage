/**
 * configureRelayHomeChannel: a box whose relay fronts the web chat gets `platforms.relay.home_channel` (the web chat,
 * chat "1") once, with the restart notices off there; a home set anywhere is never overwritten; a box with no relay,
 * or a relay with no web chat, gets nothing.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, spyOn, test } from "bun:test";
import YAML from "yaml";

import { configureRelayHomeChannel, configureRelaySlashAccess, RELAY_WEB_CHAT_ID, RELAY_WEB_HOME_NAME } from "../config";

const ORIGINAL_HOME = process.env.HERMES_HOME;
const homes: string[] = [];
afterEach(() => {
  if (ORIGINAL_HOME === undefined) delete process.env.HERMES_HOME;
  else process.env.HERMES_HOME = ORIGINAL_HOME;
  while (homes.length) rmSync(homes.pop()!, { recursive: true, force: true });
});

const RELAY = { GATEWAY_RELAY_URL: "wss://cp.example/relay", GATEWAY_RELAY_PLATFORMS: "web" };
const WEB_HOME = { platform: "relay", chat_id: RELAY_WEB_CHAT_ID, name: RELAY_WEB_HOME_NAME };

function box(config: string | Record<string, unknown> | null, dotEnv: string | null = null): string {
  const home = mkdtempSync(join(tmpdir(), "av-relay-home-"));
  homes.push(home);
  process.env.HERMES_HOME = home;
  if (config !== null) writeFileSync(join(home, "config.yaml"), typeof config === "string" ? config : YAML.stringify(config));
  if (dotEnv !== null) writeFileSync(join(home, ".env"), dotEnv);
  return join(home, "config.yaml");
}
const text = (path: string): string => readFileSync(path, "utf8");
const doc = (path: string): Record<string, any> => YAML.parse(text(path)) as Record<string, any>;

function logged(fn: () => void): string {
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    fn();
    return log.mock.calls.map((c) => String(c[0])).join("\n");
  } finally {
    log.mockRestore();
  }
}

test("a web relay with no home: the web chat is written once (chat \"1\" as a string), restart notices off, other keys kept; a re-run writes nothing", () => {
  const path = box({ platforms: { relay: { extra: { user_allowed_commands: ["new"] } }, telegram: { gateway_restart_notification: false } }, model: { default: "a/b" } });
  const out = logged(() => configureRelayHomeChannel(RELAY));
  expect(doc(path)).toEqual({
    platforms: {
      relay: { extra: { user_allowed_commands: ["new"] }, home_channel: WEB_HOME, gateway_restart_notification: false },
      telegram: { gateway_restart_notification: false },
    },
    model: { default: "a/b" },
  });
  // PyYAML reads a bare 1 as an int; Hermes's HomeChannel takes a string, and the connector answers only chat "1".
  expect(text(path)).toContain('chat_id: "1"');
  expect(out).toContain("set platforms.relay.home_channel to the web chat (chat 1) and platforms.relay.gateway_restart_notification: false");
  const first = text(path);
  expect(logged(() => configureRelayHomeChannel(RELAY))).toContain("platforms.relay.home_channel is set; left as is");
  expect(text(path)).toBe(first);
});

test("no config.yaml at all, and web listed beside discord: written", () => {
  const path = box(null);
  logged(() => configureRelayHomeChannel({ ...RELAY, GATEWAY_RELAY_PLATFORMS: "web,discord" }));
  expect(doc(path).platforms.relay).toEqual({ home_channel: WEB_HOME, gateway_restart_notification: false });
});

test("no relay URL (unset or blank), or a relay that fronts no web chat: nothing is written", () => {
  for (const env of [{}, { GATEWAY_RELAY_URL: "  ", GATEWAY_RELAY_PLATFORMS: "web" }, { GATEWAY_RELAY_URL: RELAY.GATEWAY_RELAY_URL }, { ...RELAY, GATEWAY_RELAY_PLATFORMS: "discord" }]) {
    const path = box({ platforms: { relay: { extra: { a: 1 } } } });
    const before = text(path);
    const out = logged(() => configureRelayHomeChannel(env));
    expect({ env, after: text(path) }).toEqual({ env, after: before });
    expect(out).toContain("nothing written");
  }
  // No file is created either.
  const path = box(null);
  logged(() => configureRelayHomeChannel({}));
  expect(existsSync(path)).toBe(false);
});

test("a home set anywhere is never overwritten: RELAY_HOME_CHANNEL in .env, or home_channel in platforms.relay, gateway.platforms.relay or gateway.relay", () => {
  const set = { platform: "relay", chat_id: "1234", name: "Somewhere" };
  const cases: Array<[Record<string, unknown>, string | null, string]> = [
    [{}, "RELAY_HOME_CHANNEL=1234\n", "RELAY_HOME_CHANNEL is set in $HERMES_HOME/.env"],
    [{ platforms: { relay: { home_channel: set } } }, null, "platforms.relay.home_channel is set"],
    [{ gateway: { platforms: { relay: { home_channel: set } } } }, null, "gateway.platforms.relay.home_channel is set"],
    [{ gateway: { relay: { home_channel: set } } }, null, "gateway.relay.home_channel is set"],
    // Set but malformed is still someone's: left for them.
    [{ platforms: { relay: { home_channel: "1234" } } }, null, "platforms.relay.home_channel is set"],
  ];
  for (const [config, dotEnv, line] of cases) {
    const path = box(config, dotEnv);
    const before = text(path);
    const out = logged(() => configureRelayHomeChannel(RELAY));
    expect({ config, after: text(path) }).toEqual({ config, after: before });
    expect(out).toContain(line);
  }
  // A blank .env line is no home.
  const path = box({}, "RELAY_HOME_CHANNEL=\n");
  logged(() => configureRelayHomeChannel(RELAY));
  expect(doc(path).platforms.relay.home_channel).toEqual(WEB_HOME);
});

test("a restart-notice value set by hand (top of the block or under extra) is kept", () => {
  for (const relay of [{ gateway_restart_notification: true }, { extra: { gateway_restart_notification: true } }]) {
    const path = box({ platforms: { relay } });
    const out = logged(() => configureRelayHomeChannel(RELAY));
    expect(doc(path).platforms.relay).toEqual({ ...relay, home_channel: WEB_HOME });
    expect(out).not.toContain("gateway_restart_notification: false");
  }
});

test("a level that is not a mapping or holds a YAML merge key: left alone with a warning", () => {
  for (const [config, line] of [
    ["- a\n", "the top level of config.yaml is not a mapping"],
    ["platforms: [relay]\n", "platforms is not a mapping"],
    ["platforms:\n  relay: on\n", "platforms.relay is not a mapping"],
    ["base: &b {extra: {a: 1}}\nplatforms:\n  relay:\n    <<: *b\n", 'YAML merge key "<<" under platforms.relay'],
  ] as const) {
    const path = box(config);
    const out = logged(() => configureRelayHomeChannel(RELAY));
    expect({ config, after: text(path) }).toEqual({ config, after: config });
    expect(out).toContain(line);
    expect(out).toContain("web chat home channel not written");
  }
});

test("beside the web chat slash gate, in either order and across a second pass: both kept, the file stable", () => {
  const path = box({});
  logged(() => {
    configureRelaySlashAccess();
    configureRelayHomeChannel(RELAY);
  });
  const once = text(path);
  const relay = doc(path).platforms.relay;
  expect(relay.home_channel).toEqual(WEB_HOME);
  expect(relay.gateway_restart_notification).toBe(false);
  expect(relay.extra.allow_admin_from).toEqual(["av-approval:no-admin"]);
  expect(relay.enabled).toBeUndefined();
  logged(() => {
    configureRelaySlashAccess();
    configureRelayHomeChannel(RELAY);
  });
  expect(text(path)).toBe(once);
  // Home first, gate second: the gate keeps the home.
  const other = box({});
  logged(() => {
    configureRelayHomeChannel(RELAY);
    configureRelaySlashAccess();
  });
  expect(doc(other).platforms.relay.home_channel).toEqual(WEB_HOME);
});
