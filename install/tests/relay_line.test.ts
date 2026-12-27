/**
 * LINE through the relay connector. The control plane derives `GATEWAY_RELAY_PLATFORMS=web,line` for a box in a
 * community with LINE on, and `web` (as before) otherwise. Hermes v2026.9.24 files a relayed LINE chat under its own
 * `line` platform (gateway/config.py `Platform._missing_`: `line` is a bundled plugin platform's name), not under the
 * generic `relay` the web chat falls back to, so it reads slash access from `platforms.line.extra`
 * (gateway/slash_access.py `policy_for_source`) and display keys from `display.platforms.line` (gateway/run.py
 * `_platform_config_key`). With the relay fronting `line`, those two blocks are written; without it, nothing is
 * written and nothing is printed: the file and the log are what they were before LINE. The web chat stays the home
 * channel, and no step writes anything that could start Hermes's own LINE adapter (`enabled`, or a credential).
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import YAML from "yaml";

import {
  configureLineSlashAccess,
  configureRelayHomeChannel,
  configureRelaySlashAccess,
  LINE_SLASH_LEFT_OUT,
  relayFrontsLine,
  RELAY_WEB_CHAT_ID,
  RESIDENT_SLASH_COMMANDS,
  SLASH_NO_ADMIN,
} from "../config";
import {
  configureLineDisplay,
  configureRelayDisplay,
  DISPLAY_DEFAULTS_ENV,
  LINE_DISPLAY_DEFAULTS,
  RELAY_DISPLAY_DEFAULTS,
} from "../display_defaults";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const ORIGINAL = { HERMES_HOME: process.env.HERMES_HOME, [DISPLAY_DEFAULTS_ENV]: process.env[DISPLAY_DEFAULTS_ENV] };
let logSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  delete process.env[DISPLAY_DEFAULTS_ENV];
  logSpy = spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  logSpy.mockRestore();
  for (const [key, value] of Object.entries(ORIGINAL)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function box(text: string | null): string {
  const home = mkdtempSync(join(tmpdir(), "agentvillage-relay-line-"));
  process.env.HERMES_HOME = home;
  const path = join(home, "config.yaml");
  if (text !== null) writeFileSync(path, text);
  return path;
}
const read = (path: string) => YAML.parse(readFileSync(path, "utf8")) as Record<string, any>;
const lines = (): string[] => logSpy.mock.calls.map((c: unknown[]) => String(c[0]));

const URL = "wss://cp.example/relay";
const ON: NodeJS.ProcessEnv[] = [
  { GATEWAY_RELAY_URL: URL, GATEWAY_RELAY_PLATFORMS: "web,line" },
  { GATEWAY_RELAY_URL: URL, GATEWAY_RELAY_PLATFORMS: " line , web " },
  { GATEWAY_RELAY_URL: URL, GATEWAY_RELAY_PLATFORMS: "web,discord,line," },
];
/** Off: no relay, web only (as the control plane writes with LINE off), other platforms, and near misses. */
const OFF: NodeJS.ProcessEnv[] = [
  {},
  { GATEWAY_RELAY_URL: URL },
  { GATEWAY_RELAY_URL: URL, GATEWAY_RELAY_PLATFORMS: "" },
  { GATEWAY_RELAY_URL: URL, GATEWAY_RELAY_PLATFORMS: "web" },
  { GATEWAY_RELAY_URL: URL, GATEWAY_RELAY_PLATFORMS: "web,discord" },
  { GATEWAY_RELAY_URL: URL, GATEWAY_RELAY_PLATFORMS: "web,LINE" },
  { GATEWAY_RELAY_URL: URL, GATEWAY_RELAY_PLATFORMS: "web line" },
  { GATEWAY_RELAY_URL: URL, GATEWAY_RELAY_PLATFORMS: "web,lines" },
  { GATEWAY_RELAY_URL: URL, GATEWAY_RELAY_PLATFORMS: "web;line" },
  // A relay list with no relay: Hermes starts no relay, so nothing reaches a `line` chat.
  { GATEWAY_RELAY_PLATFORMS: "web,line" },
  { GATEWAY_RELAY_URL: "  ", GATEWAY_RELAY_PLATFORMS: "web,line" },
];
/** A box as the release before LINE leaves it: the web chat's gate, home and display, and a Telegram block. */
const BEFORE = [
  "platforms:",
  "  telegram:",
  "    extra:",
  "      drop_pending_on_cold_boot: false",
  "display:",
  "  platforms:",
  "    relay:",
  "      streaming: true",
  "model:",
  "  default: a/b",
  "",
].join("\n");

/** The web chat's list less /verbose: in a LINE chat it would turn tool progress back on, a message per tool call. */
const LINE_COMMANDS = RESIDENT_SLASH_COMMANDS.filter((name) => name !== "verbose");
/** What a group is offered: the resident list less the commands that answer from beyond the group's own session. */
const PRIVATE_CHAT_ONLY = ["save", "insights", "memory"];
const GROUP_COMMANDS = RESIDENT_SLASH_COMMANDS.filter((name) => !PRIVATE_CHAT_ONLY.includes(name));
const GATE = {
  allow_admin_from: [SLASH_NO_ADMIN],
  group_allow_admin_from: [SLASH_NO_ADMIN],
  user_allowed_commands: LINE_COMMANDS,
  group_user_allowed_commands: LINE_COMMANDS.filter((name) => GROUP_COMMANDS.includes(name)),
};
const LINE_APPLIED = {
  show_reasoning: false,
  tool_progress: "off",
  interim_assistant_messages: false,
  streaming: false,
  long_running_notifications: false,
  busy_ack_detail: false,
};

test("relayFrontsLine: a relay URL and `line` as one comma-separated name, as Hermes splits the list", () => {
  for (const env of ON) expect([env, relayFrontsLine(env)]).toEqual([env, true]);
  for (const env of OFF) expect([env, relayFrontsLine(env)]).toEqual([env, false]);
});

test("off: neither LINE step writes, creates or prints anything, on a box as before or with no config.yaml", () => {
  for (const env of OFF) {
    const path = box(BEFORE);
    logSpy.mockClear();
    expect(configureLineSlashAccess(env)).toBeNull();
    expect(configureLineDisplay(env)).toEqual([]);
    expect({ env, after: readFileSync(path, "utf8"), log: lines() }).toEqual({ env, after: BEFORE, log: [] });
    const none = box(null);
    configureLineSlashAccess(env);
    configureLineDisplay(env);
    expect(existsSync(none)).toBe(false);
  }
});

test("off: the web chat's own steps give the same file with LINE's steps run beside them as without", () => {
  for (const env of OFF) {
    const alone = box(BEFORE);
    configureRelaySlashAccess();
    configureRelayHomeChannel(env);
    configureRelayDisplay();
    const beside = box(BEFORE);
    configureRelaySlashAccess();
    configureLineSlashAccess(env);
    configureRelayHomeChannel(env);
    configureRelayDisplay();
    configureLineDisplay(env);
    expect({ env, file: readFileSync(beside, "utf8") }).toEqual({ env, file: readFileSync(alone, "utf8") });
  }
});

test("on: platforms.line.extra carries the web chat's slash gate; no enabled key, no credential; other blocks kept", () => {
  for (const env of ON) {
    const path = box(BEFORE);
    logSpy.mockClear();
    expect(configureLineSlashAccess(env)).toBeNull();
    const doc = read(path);
    expect(doc.platforms.line).toEqual({ extra: GATE });
    expect(doc.platforms.telegram).toEqual({ extra: { drop_pending_on_cold_boot: false } });
    expect(doc.display).toEqual({ platforms: { relay: { streaming: true } } });
    expect(lines()).toEqual([`→ LINE chat slash access: a LINE chat may run ${LINE_COMMANDS.length} commands; /model and config commands are admin-only`]);
    // Idempotent: a second run rewrites nothing.
    const once = readFileSync(path, "utf8");
    configureLineSlashAccess(env);
    expect(readFileSync(path, "utf8")).toBe(once);
  }
});

test("on: the gate is the web chat's less the commands that turn progress or streaming back on", () => {
  const path = box("{}\n");
  configureRelaySlashAccess();
  configureLineSlashAccess(ON[0]);
  const doc = read(path);
  const web = doc.platforms.relay.extra;
  const line = doc.platforms.line.extra;
  // The web chat's list is unchanged: every resident command, /verbose included (in a group, those a group is offered).
  expect(web.user_allowed_commands).toEqual([...RESIDENT_SLASH_COMMANDS]);
  expect(web.group_user_allowed_commands).toEqual(GROUP_COMMANDS);
  expect(web.user_allowed_commands).toContain("verbose");
  // LINE's: the same admin lists, and the web chat's commands in order less the left-out ones.
  expect(LINE_SLASH_LEFT_OUT).toEqual(["verbose"]);
  expect(line.allow_admin_from).toEqual(web.allow_admin_from);
  expect(line.group_allow_admin_from).toEqual(web.group_allow_admin_from);
  for (const key of ["user_allowed_commands", "group_user_allowed_commands"]) {
    expect(line[key]).toEqual(web[key].filter((name: string) => !LINE_SLASH_LEFT_OUT.includes(name)));
    expect(line[key]).not.toContain("verbose");
    expect(line[key]).toHaveLength(web[key].length - 1);
  }
});

test("on: no command left in LINE's list writes a display setting (Hermes v2026.9.24 gateway/slash_commands.py)", () => {
  // The gateway's display writers: /verbose (display.platforms.<p>.tool_progress, the per-chat progress mode),
  // /busy (display.busy_input_mode, how a message sent mid-turn is taken) and /footer (display.runtime_footer, a
  // line on the final reply). Only /verbose turns progress, streaming or commentary back on in the chat.
  const turnsProgressOn = ["verbose", "reasoning", "voice", "stream", "streaming"];
  for (const name of turnsProgressOn) expect(LINE_COMMANDS).not.toContain(name);
  expect(LINE_COMMANDS).toEqual(expect.arrayContaining(["busy", "footer"]));
});

test("on: a hand-set value is overwritten and the competing blocks lose the four keys (Hermes reads them over platforms.line)", () => {
  const path = box(YAML.stringify({
    line: { allow_admin_from: ["u1"], extra: { user_allowed_commands: ["model"] }, other: 1 },
    gateway: { line: { group_allow_admin_from: ["u2"] }, platforms: { line: { extra: { allow_admin_from: ["u3"] } } } },
    platforms: { line: { allow_admin_from: ["u4"], extra: { allow_admin_from: ["u5"], keep: "yes" } } },
  }));
  expect(configureLineSlashAccess(ON[0])).toBeNull();
  const doc = read(path);
  expect(doc.line).toEqual({ extra: {}, other: 1 });
  expect(doc.gateway).toEqual({ line: {}, platforms: { line: { extra: {} } } });
  expect(doc.platforms.line).toEqual({ allow_admin_from: [SLASH_NO_ADMIN], extra: { ...GATE, keep: "yes" } });
  expect(lines()).toContain("→ LINE chat slash access: removed line.allow_admin_from (Hermes would read it over platforms.line)");
});

test("on: fails loud, writing nothing, on a file it cannot read safely", () => {
  for (const [text, why] of [
    ["a: [\n", "parse_error"],
    ["- a\n", "the top level of config.yaml is not a mapping"],
    ["base: &b {x: 1}\nplatforms:\n  line:\n    <<: *b\n", 'YAML merge key "<<" under platforms.line'],
    ["platforms:\n  line: on\n", "platforms.line is not a mapping"],
  ] as const) {
    const path = box(text);
    logSpy.mockClear();
    expect(configureLineSlashAccess(ON[0])).toBe(why);
    expect(readFileSync(path, "utf8")).toBe(text);
    expect(lines()).toEqual([`→ error: ${why}; LINE chat slash access NOT configured (a LINE chat can run /model)`]);
  }
});

test("on: display.platforms.line gets six keys, streaming off; the web chat's block is untouched", () => {
  expect(LINE_DISPLAY_DEFAULTS.map((k) => [k.key, k.value, k.policy])).toEqual(
    Object.entries(LINE_APPLIED).map(([key, value]) => [key, value, "always"]),
  );
  for (const env of ON) {
    const path = box(BEFORE);
    logSpy.mockClear();
    expect(configureLineDisplay(env).sort()).toEqual(Object.keys(LINE_APPLIED).sort());
    const doc = read(path);
    expect(doc.display.platforms).toEqual({ relay: { streaming: true }, line: LINE_APPLIED });
    expect(doc.platforms).toEqual({ telegram: { extra: { drop_pending_on_cold_boot: false } } });
    expect(lines()).toHaveLength(1);
    // Idempotent.
    const once = readFileSync(path, "utf8");
    expect(configureLineDisplay(env)).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe(once);
  }
});

test("on: every LINE display key is held, a hand-set streaming: true or tool_progress: all included", () => {
  const path = box(YAML.stringify({ display: { platforms: { line: { streaming: true, tool_progress: "all", extra_key: 1 } } } }));
  configureLineDisplay(ON[0]);
  expect(read(path).display.platforms.line).toEqual({ ...LINE_APPLIED, extra_key: 1 });
});

test("on: AV_DISPLAY_DEFAULTS off leaves the LINE display untouched; a level that is not a mapping is left with a warning", () => {
  process.env[DISPLAY_DEFAULTS_ENV] = "0";
  let path = box(BEFORE);
  expect(configureLineDisplay(ON[0])).toEqual([]);
  expect(readFileSync(path, "utf8")).toBe(BEFORE);
  delete process.env[DISPLAY_DEFAULTS_ENV];
  for (const text of ["display: [a]\n", "display:\n  platforms:\n    line: on\n", "base: &b {x: 1}\ndisplay:\n  platforms:\n    line:\n      <<: *b\n"]) {
    path = box(text);
    logSpy.mockClear();
    expect(configureLineDisplay(ON[0])).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe(text);
    expect(lines().join("\n")).toContain("left the LINE display settings unset");
  }
});

test("on: the web chat stays the home channel (chat 1, platform relay); nothing names a LINE home", () => {
  for (const env of ON) {
    const path = box("{}\n");
    configureRelayHomeChannel(env);
    configureLineSlashAccess(env);
    configureLineDisplay(env);
    const doc = read(path);
    expect(doc.platforms.relay.home_channel).toEqual({ platform: "relay", chat_id: RELAY_WEB_CHAT_ID, name: "Web chat" });
    expect(doc.platforms.line.home_channel).toBeUndefined();
    expect(JSON.stringify(doc)).not.toMatch(/LINE_HOME_CHANNEL/);
  }
});

test("on: nothing that could start Hermes's own LINE adapter: no enabled key, no channel token or secret, none in Hermes's environment", () => {
  const path = box("{}\n");
  configureLineSlashAccess(ON[0]);
  configureLineDisplay(ON[0]);
  const doc = read(path);
  expect("enabled" in doc.platforms.line).toBe(false);
  expect(JSON.stringify(doc)).not.toMatch(/channel_access_token|channel_secret|LINE_CHANNEL|LINE_PORT/);
  // The native adapter enables only with LINE_CHANNEL_ACCESS_TOKEN and LINE_CHANNEL_SECRET (plugins/platforms/line):
  // the supervisor passes Hermes only the names in this list.
  const names = readFileSync(join(REPO_ROOT, "box-image", "hermes-env.names"), "utf8")
    .split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  expect(names.filter((n) => n.startsWith("LINE"))).toEqual([]);
});
