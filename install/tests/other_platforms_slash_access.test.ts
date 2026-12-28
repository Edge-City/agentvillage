/**
 * A chat on a platform the installer does not serve is offered only /help and /whoami, in private and in a group.
 *
 * Hermes v2026.9.24 looks up a chat's command lists by the chat's own platform (gateway/slash_access.py
 * `policy_for_source`), so the installer writes them for every platform Hermes knows. A relay
 * frame that names a platform Hermes does not know is filed under `relay`, which has its lists
 * (gateway/relay/ws_transport.py `_event_from_wire`).
 */
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import YAML from "yaml";

import * as config from "../config";

/** Hermes at the pin: the checkout CI makes (.github/workflows/test.yml), else the local reference. */
const HERMES = process.env.AV_HERMES_JOBAPI_TEST_DIR || "/Users/carter/dev/hermes-agent-ref-v2026.9.24";
const REPO_ROOT = join(import.meta.dir, "..", "..");
const SERVED = ["telegram", "relay", "line"];
const STRICTEST = {
  allow_admin_from: ["av-approval:no-admin"],
  group_allow_admin_from: ["av-approval:no-admin"],
  user_allowed_commands: ["help", "whoami"],
  group_user_allowed_commands: ["help", "whoami"],
};
/** The block a fresh box gets: the lists alone, and for WhatsApp, which any setting would start, `enabled: false`. */
const freshBlock = (name: string) => (name === "whatsapp" ? { enabled: false, extra: STRICTEST } : { extra: STRICTEST });
const LINE_ON = { GATEWAY_RELAY_URL: "wss://cp.example/relay", GATEWAY_RELAY_PLATFORMS: "web,line" };
const HOME = process.env.HERMES_HOME;
let logSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  logSpy = spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  logSpy.mockRestore();
  if (HOME === undefined) delete process.env.HERMES_HOME;
  else process.env.HERMES_HOME = HOME;
});

function box(text: string | null): string {
  const home = mkdtempSync(join(tmpdir(), "agentvillage-other-platforms-"));
  process.env.HERMES_HOME = home;
  const path = join(home, "config.yaml");
  if (text !== null) writeFileSync(path, text);
  return path;
}

const read = (path: string) => YAML.parse(readFileSync(path, "utf8")) as Record<string, any>;
const lines = (): string[] => logSpy.mock.calls.map((c: unknown[]) => String(c[0]));

/** Every platform name Hermes has: its `Platform` enum, and the folders of its bundled platform plugins. */
function hermesPlatforms(): string[] {
  const source = readFileSync(join(HERMES, "gateway/config.py"), "utf8");
  const body = source.slice(source.indexOf("class Platform(Enum):"), source.indexOf("def _missing_(cls, value):"));
  const builtIn = [...body.matchAll(/^    [A-Z_]+ = "([a-z0-9_]+)"/gm)].map((m) => m[1]!);
  const folder = join(HERMES, "plugins/platforms");
  const plugins = readdirSync(folder).filter((name) =>
    existsSync(join(folder, name, "__init__.py")) && ["plugin.yaml", "plugin.yml"].some((f) => existsSync(join(folder, name, f))));
  expect(builtIn).toContain("telegram"); // the enum was found and read
  expect(plugins).toContain("line");
  return [...new Set([...builtIn, ...plugins])].sort();
}

/** install.ts end to end over `text`, as the control plane runs it. */
function install(text: string | null, extraEnv: Record<string, string> = {}) {
  const home = mkdtempSync(join(tmpdir(), "agentvillage-other-platforms-install-"));
  const fakeHermes = join(home, "fake-hermes");
  writeFileSync(fakeHermes, "#!/bin/sh\nexit 127\n");
  chmodSync(fakeHermes, 0o755);
  if (text !== null) writeFileSync(join(home, "config.yaml"), text);
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, HERMES_HOME: home, HERMES_BIN: fakeHermes, ...extraEnv };
  for (const key of ["AV_APPROVAL_ENABLED", "AV_RECALL_ENABLED"]) delete env[key];
  const run = Bun.spawnSync({
    cmd: ["bun", join(REPO_ROOT, "install", "install.ts"), "--no-restart", "--skip-crons", "--skip-index"],
    cwd: REPO_ROOT, env, stdout: "pipe", stderr: "pipe",
  });
  return { code: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString(), home, doc: read(join(home, "config.yaml")) };
}

test.skipIf(!existsSync(join(HERMES, "gateway/config.py")))(
  "an install gives every platform Hermes knows and the installer does not serve the strictest lists",
  () => {
    const run = install(null);
    expect(run.code).toBe(0);
    const others = hermesPlatforms().filter((name) => !SERVED.includes(name));
    expect(others).toHaveLength(31);
    for (const name of others) expect([name, run.doc.platforms[name]]).toEqual([name, freshBlock(name)]);
    expect(run.doc.platforms.line).toEqual({ extra: STRICTEST }); // no LINE chat on this box
  },
);

test.skipIf(!existsSync(join(HERMES, "gateway/config.py")))(
  "the installer's table of platforms is Hermes's own at the pin: a platform a later Hermes adds fails here",
  () => {
    expect([...config.OTHER_PLATFORMS, ...SERVED].sort()).toEqual(hermesPlatforms());
    expect(new Set(config.OTHER_PLATFORMS).size).toBe(config.OTHER_PLATFORMS.length);
  },
);

test("Telegram, the web chat and LINE keep their four keys byte for byte, with every other key of the file", () => {
  const path = box(YAML.stringify({
    model: { default: "x/y" },
    platforms: { telegram: { extra: { disable_link_previews: true } }, relay: { extra: { slack: { unfurl_links: false } } } },
  }));
  config.configureSlashAccess();
  config.configureRelaySlashAccess();
  config.configureLineSlashAccess(LINE_ON);
  const before = readFileSync(path, "utf8");
  expect(config.configureOtherPlatformsSlashAccess(LINE_ON)).toBeNull();
  const doc = read(path);
  for (const name of config.OTHER_PLATFORMS) {
    expect([name, doc.platforms[name]]).toEqual([name, freshBlock(name)]);
    delete doc.platforms[name];
  }
  expect(config.dumpConfig(doc)).toBe(before);
});

test("an update gives a box that holds an earlier release's config the lists of this one", () => {
  const path = box("{}\n");
  config.configureSlashAccess();
  config.configureRelaySlashAccess();
  config.configureLineSlashAccess(LINE_ON);
  const earlier = read(path);
  earlier.platforms.discord = { enabled: false, extra: { allow_admin_from: ["7"], user_allowed_commands: ["model"], keep: 1 } };
  const run = install(YAML.stringify(earlier), LINE_ON);
  expect(run.code).toBe(0);
  for (const name of SERVED) expect([name, run.doc.platforms[name].extra]).toEqual([name, expect.objectContaining(earlier.platforms[name].extra)]);
  expect(run.doc.platforms.discord).toEqual({ enabled: false, extra: { ...STRICTEST, keep: 1 } });
  expect(run.doc.platforms.slack).toEqual({ extra: STRICTEST });
});

test("LINE: on a box with no LINE chat every install takes the four keys out of the blocks Hermes reads over its own", () => {
  const path = box("{}\n");
  expect(config.configureOtherPlatformsSlashAccess({})).toBeNull();
  const first = read(path);
  expect(first.platforms.line).toEqual({ extra: STRICTEST });
  const wider = { allow_admin_from: ["7"], user_allowed_commands: ["model"] };
  writeFileSync(path, YAML.stringify({
    ...first,
    line: { ...wider, keep: 1, extra: { ...wider, keep: 2 } },
    gateway: { line: { ...wider, keep: 3 }, platforms: { line: { extra: { ...wider, keep: 4 } } } },
  }));
  expect(config.configureOtherPlatformsSlashAccess({})).toBeNull();
  const doc = read(path);
  expect(doc.line).toEqual({ keep: 1, extra: { keep: 2 } });
  expect(doc.gateway).toEqual({ line: { keep: 3 }, platforms: { line: { extra: { keep: 4 } } } });
  expect(doc.platforms.line).toEqual({ extra: STRICTEST });
});

test("LINE: on a box with no LINE chat every install writes each of the four keys again, whatever the file holds", () => {
  const path = box("{}\n");
  config.configureOtherPlatformsSlashAccess({});
  for (const key of config.SLASH_ACCESS_KEYS) {
    for (const value of [["model"], [], undefined]) {
      const doc = read(path);
      if (value === undefined) delete doc.platforms.line.extra[key];
      else doc.platforms.line.extra[key] = value;
      writeFileSync(path, YAML.stringify(doc));
      expect(config.configureOtherPlatformsSlashAccess({})).toBeNull();
      expect([key, value, read(path).platforms.line]).toEqual([key, value, { extra: STRICTEST }]);
    }
  }
});

test("LINE: its own lists stand while the relay fronts it, the strictest ones when it no longer does, its own when it does again", () => {
  const path = box("{}\n");
  /** The two steps in install.ts's order; the block LINE has after them. */
  const update = (env: Record<string, string>) => {
    expect([config.configureLineSlashAccess(env), config.configureOtherPlatformsSlashAccess(env)]).toEqual([null, null]);
    return read(path).platforms.line;
  };
  const served = { extra: config.slashAccessKeys(config.LINE_SLASH_LEFT_OUT) };
  expect(served.extra.user_allowed_commands).toContain("new");
  const webOnly = { ...LINE_ON, GATEWAY_RELAY_PLATFORMS: "web" };
  expect(update(LINE_ON)).toEqual(served);
  expect(update(LINE_ON)).toEqual(served);
  expect(update(webOnly)).toEqual({ extra: STRICTEST });
  expect(update(webOnly)).toEqual({ extra: STRICTEST });
  expect(update(LINE_ON)).toEqual(served);
  expect(update({})).toEqual({ extra: STRICTEST });
});

test("LINE: a second whole install on a box with no LINE chat leaves it the strictest lists alone", () => {
  const first = install(null);
  expect(first.code).toBe(0);
  first.doc.platforms.line.extra.user_allowed_commands = ["model"];
  const second = install(YAML.stringify({ ...first.doc, line: { allow_admin_from: ["7"] } }));
  expect(second.code).toBe(0);
  expect(second.doc.line).toEqual({});
  expect(second.doc.platforms.line).toEqual({ extra: STRICTEST });
});

test("a hand-set value is overwritten, a block Hermes reads over it loses the four keys, a second run writes nothing", () => {
  const path = box(YAML.stringify({
    discord: { allow_admin_from: [], require_mention: true, extra: { user_allowed_commands: ["model"], keep: 2 } },
    gateway: { slack: { group_allow_admin_from: [] }, platforms: { matrix: { extra: { allow_admin_from: [] } } } },
    platforms: { discord: { user_allowed_commands: ["model"] }, slack: null },
  }));
  expect(config.configureOtherPlatformsSlashAccess({})).toBeNull();
  const doc = read(path);
  expect(doc.discord).toEqual({ require_mention: true, extra: { keep: 2 } });
  expect(doc.gateway).toEqual({ slack: {}, platforms: { matrix: { extra: {} } } });
  expect(doc.platforms.discord).toEqual({ user_allowed_commands: ["help", "whoami"], extra: STRICTEST });
  expect(doc.platforms.slack).toEqual({ extra: STRICTEST });
  expect(lines()).toEqual([
    "→ other platforms' slash access: removed discord.allow_admin_from (Hermes would read it over platforms.discord)",
    "→ other platforms' slash access: removed discord.extra.user_allowed_commands (Hermes would read it over platforms.discord)",
    "→ other platforms' slash access: removed gateway.platforms.matrix.extra.allow_admin_from (Hermes would read it over platforms.matrix)",
    "→ other platforms' slash access: removed gateway.slack.group_allow_admin_from (Hermes would read it over platforms.slack)",
    "→ other platforms' slash access: a chat on any of the 32 platforms this installer does not serve may run /help and /whoami",
  ]);
  const once = readFileSync(path, "utf8");
  writeFileSync(path, `# kept while nothing changes\n${once}`);
  config.configureOtherPlatformsSlashAccess({});
  expect(readFileSync(path, "utf8")).toBe(`# kept while nothing changes\n${once}`);
});

test("WhatsApp stays as it was: off where nobody set it up, and as somebody left it where they did", () => {
  const block = (text: string, dotenv = "", env: Record<string, string> = {}) => {
    const path = box(text);
    if (dotenv) writeFileSync(join(process.env.HERMES_HOME!, ".env"), dotenv);
    config.configureOtherPlatformsSlashAccess(env);
    config.configureOtherPlatformsSlashAccess(env);
    return read(path).platforms.whatsapp;
  };
  for (const text of ["{}\n", "whatsapp: {}\nplatforms:\n  whatsapp:\n    extra: {}\n"]) {
    expect(block(text)).toEqual({ enabled: false, extra: STRICTEST });
    expect(block(text, "WHATSAPP_ENABLED=false\n")).toEqual({ enabled: false, extra: STRICTEST });
    expect(block(text, "WHATSAPP_ENABLED=true\n")).toEqual({ extra: STRICTEST });
    expect(block(text, "", { WHATSAPP_ENABLED: "1" })).toEqual({ extra: STRICTEST });
  }
  expect(block("platforms:\n  whatsapp:\n    enabled: true\n")).toEqual({ enabled: true, extra: STRICTEST });
  expect(block("platforms:\n  whatsapp:\n    extra:\n      port: 3\n")).toEqual({ extra: { port: 3, ...STRICTEST } });
  expect(block("platforms:\n  whatsapp:\n    reply_to_mode: all\n")).toEqual({ enabled: false, reply_to_mode: "all", extra: STRICTEST });
  expect(block("whatsapp:\n  require_mention: true\n")).toEqual({ extra: STRICTEST });
});

test("a file it cannot write safely is left as it is, the reason returned; the install reports it and exits non-zero", () => {
  for (const [text, why] of [
    ["platforms:\n  discord: oops\n", "platforms.discord is not a mapping"],
    ["platforms:\n  slack:\n    extra: [a]\n", "platforms.slack.extra is not a mapping"],
    ["base: &b {a: 1}\nmatrix:\n  <<: *b\n", 'YAML merge key "<<" under matrix'],
    ["- a list\n", "the top level of config.yaml is not a mapping"],
    ["a: [\n", "parse_error"],
  ] as const) {
    const path = box(text);
    logSpy.mockClear();
    expect([text, config.configureOtherPlatformsSlashAccess({})]).toEqual([text, why]);
    expect(readFileSync(path, "utf8")).toBe(text);
    expect(lines()).toEqual([`→ error: ${why}; other platforms' slash access NOT configured`]);
  }
  const run = install("platforms:\n  discord: oops\n");
  expect(run.code).toBe(1);
  expect(run.stdout).toContain('agentvillage-install: relay_slash_access_failed="platforms.discord is not a mapping"');
  expect(run.stdout).toContain("✓ installed"); // the remaining steps ran first
  expect(run.stderr).toContain("error: other platforms' slash access was not configured; see the line above");
});
