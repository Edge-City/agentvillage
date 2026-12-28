import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import YAML from "yaml";

import { dumpConfig } from "../config";
import {
  DISPLAY_DEFAULTS_ENV,
  RELAY_DISPLAY_DEFAULTS,
  TELEGRAM_DISPLAY_DEFAULTS,
  configureRelayDisplay,
  configureTelegramDisplay,
} from "../display_defaults";

// DATA-318: residents never see reasoning on Telegram. RC28 (Carter, Oct 9): the tool-progress
// bubble is back (`new`; DATA-409's `off` was history) and /verbose is enabled so each resident can
// switch it; rc29 (DATA-434) keeps a resident's `off`. Telegram-scoped keys, plus two gateway-wide
// keys under `display`: the /verbose gate and (rc44, RESIDENT-UX) `memory_notifications: off`.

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

const APPLIED = {
  show_reasoning: false,
  tool_progress: "new",
  tool_progress_grouping: "accumulate",
  interim_assistant_messages: false,
  streaming: false,
  cleanup_progress: true,
};

/** The keys this step writes at the `display` level: the /verbose gate and the self-improvement notice switch. */
const GATE = { tool_progress_command: true, memory_notifications: "off" };
/** Every key a first run writes, as configureTelegramDisplay returns them. */
const ALL_KEYS = [...Object.keys(APPLIED), ...Object.keys(GATE)].sort();

/** The display block Hermes v2026.9.24 writes, as seen on a production sandbox (trimmed). */
const HERMES_DEFAULT_DISPLAY = {
  compact: false,
  tool_progress: "all",
  cleanup_progress: false,
  interim_assistant_messages: true,
  show_reasoning: true,
  streaming: false,
  tool_progress_grouping: "accumulate",
  platforms: {
    telegram: { streaming: true },
    discord: { streaming: false },
    slack: { streaming: false },
    wecom: { streaming: true },
  },
};

function freshHome(): string {
  const home = mkdtempSync(join(tmpdir(), "agentvillage-display-"));
  process.env.HERMES_HOME = home;
  return join(home, "config.yaml");
}

function withText(text: string): string {
  const path = freshHome();
  writeFileSync(path, text);
  return path;
}

function withDoc(doc: unknown): string {
  return withText(YAML.stringify(doc));
}

function read(path: string): Record<string, unknown> {
  return YAML.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

function displayOf(path: string): Record<string, unknown> {
  return read(path).display as Record<string, unknown>;
}

function telegramOf(path: string): Record<string, unknown> {
  return (displayOf(path).platforms as Record<string, Record<string, unknown>>).telegram!;
}

function logged(): string {
  return logSpy.mock.calls.map((c) => String(c[0])).join("\n");
}

test("no config.yaml: writes the Telegram display block and nothing else", () => {
  const path = freshHome();
  expect(existsSync(path)).toBe(false);

  expect(configureTelegramDisplay().sort()).toEqual(ALL_KEYS);

  expect(read(path)).toEqual({ display: { platforms: { telegram: APPLIED }, ...GATE } });
  expect(Object.keys(read(path).display as object)).toEqual(["platforms", "tool_progress_command", "memory_notifications"]);
});

test("Hermes defaults: Telegram gets the quiet settings; globals, other platforms and other sections untouched", () => {
  const path = withDoc({
    model: { default: "google/gemini-3.5-flash", max_tokens: 4096 },
    display: HERMES_DEFAULT_DISPLAY,
    platforms: { telegram: { gateway_restart_notification: false, extra: { drop_pending_on_cold_boot: false } } },
  });

  configureTelegramDisplay();

  const doc = read(path);
  expect(telegramOf(path)).toEqual(APPLIED);
  const { platforms, ...globals } = doc.display as Record<string, unknown>;
  const { platforms: defaultPlatforms, ...defaultGlobals } = HERMES_DEFAULT_DISPLAY;
  // The CLI / desktop surfaces keep Hermes's defaults; the only global keys written are the /verbose gate and
  // memory_notifications, appended.
  expect(globals).toEqual({ ...defaultGlobals, ...GATE });
  expect(Object.keys(doc.display as object)).toEqual([
    ...Object.keys(HERMES_DEFAULT_DISPLAY),
    "tool_progress_command",
    "memory_notifications",
  ]);
  const { telegram: _t, ...otherPlatforms } = platforms as Record<string, unknown>;
  const { telegram: _d, ...otherDefaultPlatforms } = defaultPlatforms;
  expect(otherPlatforms).toEqual(otherDefaultPlatforms);
  expect(doc.model).toEqual({ default: "google/gemini-3.5-flash", max_tokens: 4096 });
  expect(doc.platforms).toEqual({
    telegram: { gateway_restart_notification: false, extra: { drop_pending_on_cold_boot: false } },
  });
});

test("a block the resident customised: show_reasoning is forced off, every other hand-set value is kept", () => {
  const path = withDoc({
    display: {
      ...HERMES_DEFAULT_DISPLAY,
      platforms: {
        telegram: {
          show_reasoning: true,
          tool_progress: "all",
          tool_progress_grouping: "separate",
          interim_assistant_messages: true,
          streaming: "true", // not the boolean Hermes writes: a hand edit
          cleanup_progress: false,
          reasoning_style: "blockquote",
        },
      },
    },
  });

  expect(configureTelegramDisplay()).toEqual(["show_reasoning", "tool_progress_command", "memory_notifications"]);

  expect(telegramOf(path)).toEqual({
    show_reasoning: false,
    tool_progress: "all",
    tool_progress_grouping: "separate",
    interim_assistant_messages: true,
    streaming: "true",
    cleanup_progress: false,
    reasoning_style: "blockquote",
  });
  expect(logged()).toContain("kept as set by hand: tool_progress, tool_progress_grouping, interim_assistant_messages, streaming, cleanup_progress");
});

test("show_reasoning is forced off whatever spelling turned it on", () => {
  for (const on of [true, "true", "on", "verbose", 1]) {
    const path = withDoc({ display: { show_reasoning: true, platforms: { telegram: { ...APPLIED, show_reasoning: on } } } });

    expect(configureTelegramDisplay()).toEqual(["show_reasoning", "tool_progress_command", "memory_notifications"]);

    expect(telegramOf(path).show_reasoning).toBe(false);
  }
});

test("null values count as unset (Hermes treats null as inherit)", () => {
  const path = withText([
    "display:",
    "  platforms:",
    "    telegram:",
    "      tool_progress: ~",
    "      streaming: null",
    "      cleanup_progress:",
    "",
  ].join("\n"));

  configureTelegramDisplay();

  expect(telegramOf(path)).toEqual(APPLIED);
});

test("a legacy tool_progress_overrides entry for telegram is a hand-set tool_progress and is kept", () => {
  const path = withDoc({ display: { tool_progress_overrides: { telegram: "verbose" } } });

  configureTelegramDisplay();

  const { tool_progress: _tp, ...rest } = APPLIED;
  expect(telegramOf(path)).toEqual(rest);
  expect(displayOf(path).tool_progress_overrides).toEqual({ telegram: "verbose" });
});

// Hermes v2026.9.24 (`gateway/display_config.py`, `_configured_display_value`) reads the legacy map
// only when it is a dict and its entry for the platform is not None; a null entry or a null map
// falls through to `display.tool_progress` (`all` in Hermes's template). So a null legacy value is
// no hand-set choice: `tool_progress` is written, and the legacy key itself is left as it was.
test("a null legacy tool_progress_overrides (or a null entry for telegram) is unset: tool_progress is written", () => {
  const cases: Array<[string, unknown]> = [
    ["display:\n  tool_progress: all\n  tool_progress_overrides:\n    telegram: ~\n", { telegram: null }],
    ["display:\n  tool_progress: all\n  tool_progress_overrides: null\n", null],
  ];
  for (const [text, legacy] of cases) {
    const path = withText(text);

    expect(configureTelegramDisplay().sort()).toEqual(ALL_KEYS);

    expect(telegramOf(path)).toEqual(APPLIED);
    expect(displayOf(path).tool_progress_overrides).toEqual(legacy);
    expect(displayOf(path).tool_progress).toBe("all");
  }
});

test("idempotent: a second run changes nothing and does not rewrite the file (comments survive)", () => {
  const path = freshHome();
  configureTelegramDisplay();
  const once = readFileSync(path, "utf8");

  expect(configureTelegramDisplay()).toEqual([]);
  expect(readFileSync(path, "utf8")).toBe(once);
  expect(logged()).toContain("telegram display settings already in place");

  // A file already in the target state is never rewritten, so its comments and layout stay.
  const commented = [
    "# operator notes",
    "display:",
    "  show_reasoning: true   # CLI keeps reasoning",
    "  platforms:",
    "    telegram:",
    "      show_reasoning: false",
    "      tool_progress: new",
    "      tool_progress_grouping: accumulate",
    "      interim_assistant_messages: false",
    "      streaming: false",
    "      cleanup_progress: true",
    "  tool_progress_command: true   # /verbose on",
    '  memory_notifications: "off"   # no self-improvement notices in chat',
    "",
  ].join("\n");
  const path2 = withText(commented);
  expect(configureTelegramDisplay()).toEqual([]);
  expect(readFileSync(path2, "utf8")).toBe(commented);
});

test("rc29 (DATA-434): tool_progress hermesDefaults is empty, so only absent or null counts as unset", () => {
  expect(TELEGRAM_DISPLAY_DEFAULTS.find((k) => k.key === "tool_progress")).toEqual({
    key: "tool_progress",
    value: "new",
    policy: "unset",
    hermesDefaults: [],
  });
});

test("rc29 (DATA-434): a resident's /verbose off is kept, as the string or the boolean, and the file is not rewritten", () => {
  // As Hermes's writer saves it (double-quoted), as rc28's writer left it (bare), single-quoted,
  // and the boolean an older Hermes save left (rc28 turned those back into `new`).
  for (const [kept, text] of [
    ["off", 'display:\n  tool_progress_command: true\n  platforms:\n    telegram:\n      tool_progress: "off"\n'],
    ["off", "display:\n  tool_progress_command: true\n  platforms:\n    telegram:\n      tool_progress: off\n"],
    ["off", "display:\n  tool_progress_command: true\n  platforms:\n    telegram:\n      tool_progress: 'off'\n"],
    [false, "display:\n  tool_progress_command: true\n  platforms:\n    telegram:\n      tool_progress: false\n"],
  ] as const) {
    logSpy.mockClear();
    const path = withText(text);
    expect([kept, configureTelegramDisplay().includes("tool_progress")]).toEqual([kept, false]);
    expect(telegramOf(path).tool_progress).toBe(kept);
    expect(logged()).toContain("kept as set by hand: tool_progress");
  }
});

test("rc29 (DATA-434): when the step rewrites config.yaml around a resident's off, off is written double-quoted and PyYAML (YAML 1.1) reads the string", () => {
  const path = withText('display:\n  platforms:\n    telegram:\n      tool_progress: "off"\n');
  expect(configureTelegramDisplay().sort()).toEqual(ALL_KEYS.filter((k) => k !== "tool_progress"));
  const text = readFileSync(path, "utf8");
  expect(text).toContain('\n      tool_progress: "off"\n');
  const asHermes = YAML.parse(text, { version: "1.1" }) as { display: { platforms: { telegram: Record<string, unknown> } } };
  expect(asHermes.display.platforms.telegram.tool_progress).toBe("off");
  expect(configureTelegramDisplay()).toEqual([]);
  expect(readFileSync(path, "utf8")).toBe(text);
});

test("RC28: tool_progress absent or null becomes new; the modes a resident can choose are kept", () => {
  for (const unset of [undefined, null]) {
    logSpy.mockClear();
    const path = withDoc({ display: { ...GATE, platforms: { telegram: { ...APPLIED, tool_progress: unset } } } });
    expect(configureTelegramDisplay()).toEqual(["tool_progress"]);
    expect(telegramOf(path)).toEqual(APPLIED);
    expect(logged()).toBe("→ telegram display: tool_progress=new");
  }

  // The modes a resident can cycle to with /verbose, and other hand edits, are kept.
  for (const chosen of ["off", false, "all", "verbose", "log", "New", true]) {
    logSpy.mockClear();
    const kept = withDoc({ display: { ...GATE, platforms: { telegram: { ...APPLIED, tool_progress: chosen } } } });
    const before = readFileSync(kept, "utf8");
    expect(configureTelegramDisplay()).toEqual([]);
    expect(readFileSync(kept, "utf8")).toBe(before);
    expect(logged()).toBe("→ telegram display settings already in place (kept as set by hand: tool_progress)");
  }

  // `new` already there: nothing written.
  logSpy.mockClear();
  const already = withDoc({ display: { ...GATE, platforms: { telegram: APPLIED } } });
  const bytes = readFileSync(already, "utf8");
  expect(configureTelegramDisplay()).toEqual([]);
  expect(readFileSync(already, "utf8")).toBe(bytes);
  expect(logged()).toBe("→ telegram display settings already in place");

  // Absent: written.
  const absent = withDoc({ display: { ...GATE, platforms: { telegram: { show_reasoning: false } } } });
  expect(configureTelegramDisplay().sort()).toEqual(Object.keys(APPLIED).filter((k) => k !== "show_reasoning").sort());
  expect(telegramOf(absent).tool_progress).toBe("new");

  // A legacy per-platform override still counts as hand-set, even over an absent tool_progress.
  const { tool_progress: _absent, ...withoutToolProgress } = APPLIED;
  const legacy = withDoc({ display: { ...GATE, tool_progress_overrides: { telegram: "all" }, platforms: { telegram: withoutToolProgress } } });
  expect(configureTelegramDisplay()).toEqual([]);
  expect(telegramOf(legacy).tool_progress).toBeUndefined();
});

test("RC28: display.tool_progress_command (the /verbose gate) is written when unset and kept otherwise", () => {
  for (const unset of [undefined, null]) {
    logSpy.mockClear();
    const path = withDoc({ display: { ...GATE, show_reasoning: true, tool_progress_command: unset, platforms: { telegram: APPLIED } } });
    expect(configureTelegramDisplay()).toEqual(["tool_progress_command"]);
    expect(displayOf(path)).toEqual({ show_reasoning: true, ...GATE, platforms: { telegram: APPLIED } });
    expect(logged()).toBe("→ telegram display: tool_progress_command=true");
  }
  for (const chosen of [false, "yes"]) {
    logSpy.mockClear();
    const path = withDoc({ display: { ...GATE, tool_progress_command: chosen, platforms: { telegram: APPLIED } } });
    const before = readFileSync(path, "utf8");
    expect(configureTelegramDisplay()).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(logged()).toBe("→ telegram display settings already in place (kept as set by hand: tool_progress_command)");
  }
  // Both levels in one write, one log line.
  logSpy.mockClear();
  const path = withDoc({ display: { platforms: { telegram: { ...APPLIED, tool_progress: null } } } });
  expect(configureTelegramDisplay()).toEqual(["tool_progress", "tool_progress_command", "memory_notifications"]);
  expect(logSpy.mock.calls).toHaveLength(1);
  expect(logged()).toBe("→ telegram display: tool_progress=new, tool_progress_command=true, memory_notifications=off");
});

test("RC28: no value this step writes is a YAML 1.1 boolean word, so PyYAML reads back what was written", () => {
  const path = freshHome();
  configureTelegramDisplay();
  const text = readFileSync(path, "utf8");
  for (const word of ["off", "on", "yes", "no", "y", "n", "Off", "On", "Yes", "No", "OFF", "ON", "YES", "NO", "Y", "N"]) {
    expect([word, new RegExp(`: ${word}$`, "m").test(text)]).toEqual([word, false]);
  }
  const second = configureTelegramDisplay();
  expect(second).toEqual([]);
  expect(readFileSync(path, "utf8")).toBe(text);
});

test("idempotent with hand-set values: a second run leaves them and the file alone", () => {
  const path = withDoc({ display: { platforms: { telegram: { tool_progress: "verbose" } } } });
  configureTelegramDisplay();
  const once = readFileSync(path, "utf8");

  expect(configureTelegramDisplay()).toEqual([]);

  expect(readFileSync(path, "utf8")).toBe(once);
  expect(telegramOf(path).tool_progress).toBe("verbose");
});

test(`${DISPLAY_DEFAULTS_ENV}=0 in the environment leaves config.yaml untouched`, () => {
  const text = YAML.stringify({ display: HERMES_DEFAULT_DISPLAY });
  for (const off of ["0", "false", "No", " OFF "]) {
    process.env[DISPLAY_DEFAULTS_ENV] = off;
    const path = withText(text);

    expect(configureTelegramDisplay()).toEqual([]);

    expect(readFileSync(path, "utf8")).toBe(text);
    // Neither the Telegram keys nor the display-level keys.
    expect(displayOf(path).tool_progress_command).toBeUndefined();
    expect(displayOf(path).memory_notifications).toBeUndefined();
    expect(telegramOf(path).tool_progress).toBeUndefined();
  }
  expect(logged()).toContain(`left untouched (${DISPLAY_DEFAULTS_ENV} is off)`);
});

test(`${DISPLAY_DEFAULTS_ENV}=0 in $HERMES_HOME/.env leaves config.yaml untouched; any other value applies`, () => {
  const text = YAML.stringify({ display: HERMES_DEFAULT_DISPLAY });
  const path = withText(text);
  writeFileSync(join(process.env.HERMES_HOME!, ".env"), `${DISPLAY_DEFAULTS_ENV}=0\n`);

  expect(configureTelegramDisplay()).toEqual([]);
  expect(readFileSync(path, "utf8")).toBe(text);

  writeFileSync(join(process.env.HERMES_HOME!, ".env"), `${DISPLAY_DEFAULTS_ENV}=1\n`);
  configureTelegramDisplay();
  expect(telegramOf(path)).toEqual(APPLIED);

  // The process environment wins over the file, as for the other AV_* flags.
  const path2 = withText(text);
  writeFileSync(join(process.env.HERMES_HOME!, ".env"), `${DISPLAY_DEFAULTS_ENV}=off\n`);
  process.env[DISPLAY_DEFAULTS_ENV] = "1";
  configureTelegramDisplay();
  expect(telegramOf(path2)).toEqual(APPLIED);
});

// chmod cannot deny root, so the case only holds for a non-root user (GitHub's ubuntu runner is one).
test.skipIf(process.getuid?.() === 0)(
  "an unreadable $HERMES_HOME/.env (permission denied) does not stop the roll: the quiet settings are applied with a warning",
  () => {
    const path = withDoc({ display: HERMES_DEFAULT_DISPLAY });
    const dotenv = join(process.env.HERMES_HOME!, ".env");
    writeFileSync(dotenv, `${DISPLAY_DEFAULTS_ENV}=0\n`);
    chmodSync(dotenv, 0o000);
    try {
      expect(() => readFileSync(dotenv, "utf8")).toThrow(/EACCES/); // the precondition holds

      expect(configureTelegramDisplay().sort()).toEqual(ALL_KEYS);

      expect(telegramOf(path)).toEqual(APPLIED);
      expect(logged()).toContain(`could not read ${DISPLAY_DEFAULTS_ENV} from $HERMES_HOME/.env`);
    } finally {
      chmodSync(dotenv, 0o600);
    }
  },
);

test("leaves the file alone with a warning when a level is not a mapping or holds a merge key", () => {
  const cases: Array<[string, string]> = [
    ["- just\n- a list\n", "top level of config.yaml is not a mapping"],
    ["display: quiet\n", "display is not a mapping"],
    ["display:\n  platforms: [telegram]\n", "display.platforms is not a mapping"],
    ["display:\n  platforms:\n    telegram: off\n", "display.platforms.telegram is not a mapping"],
    [
      "base: &tg\n  show_reasoning: true\ndisplay:\n  platforms:\n    telegram:\n      <<: *tg\n",
      'YAML merge key "<<" under display.platforms.telegram',
    ],
  ];
  for (const [text, why] of cases) {
    const path = withText(text);

    expect(configureTelegramDisplay()).toEqual([]);

    expect(readFileSync(path, "utf8")).toBe(text);
    expect(logged()).toContain(why);
  }
});

// rc44 (RESIDENT-UX): Hermes v2026.9.24 posts "Self-improvement review: Skill '...' patched" after a
// reply unless `display.memory_notifications` is `off` (gateway/run_turn_runner.py:1282-1288;
// agent/background_review.py:702-715). Global key: this release reads no per-platform form.
test("rc44: a fresh config gets display.memory_notifications \"off\", double-quoted, which PyYAML (YAML 1.1) reads as the string", () => {
  const path = freshHome();

  expect(configureTelegramDisplay()).toContain("memory_notifications");

  const text = readFileSync(path, "utf8");
  expect(text).toContain('\n  memory_notifications: "off"\n');
  const asHermes = YAML.parse(text, { version: "1.1" }) as { display: Record<string, unknown> };
  expect(asHermes.display.memory_notifications).toBe("off");
  expect(displayOf(path).memory_notifications).toBe("off");
  // Global, not under platforms.telegram (the per-platform form is not read by this release).
  expect(telegramOf(path).memory_notifications).toBeUndefined();
});

test("rc44: memory_notifications is forced off over any hand-set value (policy always, like show_reasoning)", () => {
  for (const chosen of ["on", "verbose", "On", true, false, null]) {
    logSpy.mockClear();
    const path = withDoc({ display: { ...GATE, memory_notifications: chosen, platforms: { telegram: APPLIED } } });

    expect(configureTelegramDisplay()).toEqual(["memory_notifications"]);

    expect(displayOf(path).memory_notifications).toBe("off");
    expect(logged()).toBe("→ telegram display: memory_notifications=off");
  }
  // Hermes's own template value, in place: overwritten where it stands, the other keys untouched.
  const path = withDoc({ display: { ...HERMES_DEFAULT_DISPLAY, memory_notifications: "on" } });
  configureTelegramDisplay();
  const display = displayOf(path);
  expect(display.memory_notifications).toBe("off");
  expect(display.show_reasoning).toBe(true);
  expect(Object.keys(display).indexOf("memory_notifications")).toBe(Object.keys(HERMES_DEFAULT_DISPLAY).length);
});

test("rc44: memory_notifications already off (any quoting) is not rewritten", () => {
  for (const spelling of ['"off"', "'off'", "off"]) {
    const text = `display:\n  tool_progress_command: true\n  memory_notifications: ${spelling}\n  platforms:\n    telegram:\n      show_reasoning: false\n      tool_progress: new\n      tool_progress_grouping: accumulate\n      interim_assistant_messages: false\n      streaming: false\n      cleanup_progress: true\n`;
    const path = withText(text);

    expect(configureTelegramDisplay()).toEqual([]);

    expect(readFileSync(path, "utf8")).toBe(text);
  }
});

test(`rc44: ${DISPLAY_DEFAULTS_ENV}=0 leaves a hand-set memory_notifications as it is`, () => {
  process.env[DISPLAY_DEFAULTS_ENV] = "0";
  const text = YAML.stringify({ display: { ...HERMES_DEFAULT_DISPLAY, memory_notifications: "on" } });
  const path = withText(text);

  expect(configureTelegramDisplay()).toEqual([]);

  expect(readFileSync(path, "utf8")).toBe(text);
  expect(displayOf(path).memory_notifications).toBe("on");
});

// Relay (build spec 14 section 4): the web chat reaches a box as platform `web`, which Hermes v2026.9.24
// files under its generic `relay` platform (gateway/relay/ws_transport.py:174-183) and whose display keys it
// reads at display.platforms.relay (gateway/run.py:2870-2872). The relay step runs on every box, after the
// Telegram step, and touches nothing but that block.

const RELAY_APPLIED = {
  show_reasoning: false,
  tool_progress: "off",
  interim_assistant_messages: false,
  streaming: true,
  long_running_notifications: false,
  busy_ack_detail: false,
};
const RELAY_KEYS = Object.keys(RELAY_APPLIED);
/** The block as the writer lays it out under `display.platforms` (`off` double-quoted for PyYAML). */
const RELAY_LINES = [
  "    relay:",
  "      show_reasoning: false",
  '      tool_progress: "off"',
  "      interim_assistant_messages: false",
  "      streaming: true",
  "      long_running_notifications: false",
  "      busy_ack_detail: false",
];
/** The relay block as the release before the heartbeat keys wrote it: the first four keys. */
const RELAY_APPLIED_BEFORE = {
  show_reasoning: false,
  tool_progress: "off",
  interim_assistant_messages: false,
  streaming: true,
};
/** The two keys that stop Hermes's "⏳ Working — N min" heartbeat and the busy acknowledgement's detail. */
const HEARTBEAT_KEYS = ["long_running_notifications", "busy_ack_detail"];

function relayOf(path: string): Record<string, unknown> | undefined {
  return (displayOf(path).platforms as Record<string, Record<string, unknown>>).relay;
}

test("relay: six keys under display.platforms.relay, in this order, with these policies", () => {
  expect(RELAY_DISPLAY_DEFAULTS).toEqual([
    { key: "show_reasoning", value: false, policy: "always" },
    { key: "tool_progress", value: "off", policy: "always" },
    { key: "interim_assistant_messages", value: false, policy: "always" },
    { key: "streaming", value: true, policy: "unset" },
    { key: "long_running_notifications", value: false, policy: "always" },
    { key: "busy_ack_detail", value: false, policy: "always" },
  ]);
});

test("relay: no config.yaml: writes the relay block and nothing else, in one line; PyYAML (YAML 1.1) reads tool_progress as the string off", () => {
  const path = freshHome();

  expect(configureRelayDisplay()).toEqual(RELAY_KEYS);

  expect(read(path)).toEqual({ display: { platforms: { relay: RELAY_APPLIED } } });
  expect(Object.keys(relayOf(path)!)).toEqual(RELAY_KEYS);
  expect(logSpy.mock.calls).toHaveLength(1);
  expect(logged()).toBe(
    "→ relay display: show_reasoning=false, tool_progress=off, interim_assistant_messages=false, streaming=true, " +
      "long_running_notifications=false, busy_ack_detail=false",
  );
  const text = readFileSync(path, "utf8");
  expect(text).toBe(["display:", "  platforms:", ...RELAY_LINES, ""].join("\n"));
  const asHermes = YAML.parse(text, { version: "1.1" }) as { display: { platforms: { relay: Record<string, unknown> } } };
  expect(asHermes.display.platforms.relay).toEqual(RELAY_APPLIED);
  // The two heartbeat keys are the boolean false (bare in the file), the form Hermes's _norm_bool and
  // _norm_long_running read as off (gateway/display_config.py:149-154); never a string.
  for (const key of HEARTBEAT_KEYS) expect([key, asHermes.display.platforms.relay[key]]).toEqual([key, false]);
});

test("relay: a box the previous release rolled (the four-key block) gets the two heartbeat keys appended in place; nothing else changes", () => {
  // Hermes's template globals (display.long_running_notifications / busy_ack_detail: true) and Telegram's and
  // Discord's own values for the same keys must survive: only display.platforms.relay gains two lines.
  const seed = dumpConfig({
    model: { default: "m" },
    display: {
      ...HERMES_DEFAULT_DISPLAY,
      ...GATE,
      long_running_notifications: true,
      busy_ack_detail: true,
      platforms: {
        telegram: { ...APPLIED, long_running_notifications: true, busy_ack_detail: true },
        discord: { streaming: false, long_running_notifications: true },
        relay: RELAY_APPLIED_BEFORE,
      },
    },
    streaming: { enabled: false },
  });
  const path = withText(seed);

  expect(configureRelayDisplay()).toEqual(HEARTBEAT_KEYS);

  expect(logged()).toBe("→ relay display: long_running_notifications=false, busy_ack_detail=false");
  const lines = readFileSync(path, "utf8").split("\n");
  const at = lines.indexOf(RELAY_LINES[0]!);
  expect(lines.slice(at, at + RELAY_LINES.length)).toEqual(RELAY_LINES);
  const added = at + RELAY_LINES.length - HEARTBEAT_KEYS.length;
  expect([...lines.slice(0, added), ...lines.slice(added + HEARTBEAT_KEYS.length)].join("\n")).toBe(seed);
  const doc = read(path) as { display: Record<string, unknown> & { platforms: Record<string, Record<string, unknown>> } };
  expect(doc.display.long_running_notifications).toBe(true);
  expect(doc.display.busy_ack_detail).toBe(true);
  expect(doc.display.platforms.telegram).toEqual({ ...APPLIED, long_running_notifications: true, busy_ack_detail: true });
  expect(doc.display.platforms.discord).toEqual({ streaming: false, long_running_notifications: true });
  expect(doc.display.platforms.relay).toEqual(RELAY_APPLIED);

  // The Telegram step over the same file still finds nothing to do, and a second relay run writes nothing.
  logSpy.mockClear();
  const once = readFileSync(path, "utf8");
  expect([configureTelegramDisplay(), configureRelayDisplay()]).toEqual([[], []]);
  expect(readFileSync(path, "utf8")).toBe(once);
});

test("relay: on Hermes's display block the relay block lands after the other platforms; globals, the other platforms, top-level streaming and other sections untouched", () => {
  const model = { default: "google/gemini-3.5-flash", max_tokens: 4096 };
  const path = withDoc({ model, display: HERMES_DEFAULT_DISPLAY, streaming: { enabled: false } });

  expect(configureRelayDisplay()).toEqual(RELAY_KEYS);

  const doc = read(path);
  const { platforms, ...globals } = doc.display as Record<string, unknown>;
  const { platforms: defaultPlatforms, ...defaultGlobals } = HERMES_DEFAULT_DISPLAY;
  expect(Object.keys(doc.display as object)).toEqual(Object.keys(HERMES_DEFAULT_DISPLAY));
  expect(globals).toEqual(defaultGlobals);
  expect(Object.keys(platforms as object)).toEqual([...Object.keys(defaultPlatforms), "relay"]);
  const { relay, ...others } = platforms as Record<string, unknown>;
  expect(others).toEqual(defaultPlatforms);
  expect(relay).toEqual(RELAY_APPLIED);
  expect(doc.streaming).toEqual({ enabled: false });
  expect(doc.model).toEqual(model);
  expect(Object.keys(doc)).toEqual(["model", "display", "streaming"]);
});

test("relay: show_reasoning, tool_progress, interim_assistant_messages, long_running_notifications and busy_ack_detail are forced over any hand-set value, a /verbose choice included, in place", () => {
  const cases: Array<[keyof typeof RELAY_APPLIED, unknown]> = [
    ["show_reasoning", true],
    ["show_reasoning", "on"],
    ["tool_progress", "new"],
    ["tool_progress", "all"],
    ["tool_progress", "verbose"],
    ["tool_progress", "log"],
    ["tool_progress", false],
    ["interim_assistant_messages", true],
    ["interim_assistant_messages", "yes"],
    // Hermes reads true, "on" and "yes" as on, and "generic" as a generic "still on it" heartbeat
    // (display_config.py:149-154; run_turn.py:2983-2984, 4186-4189): each is undone.
    ["long_running_notifications", true],
    ["long_running_notifications", "on"],
    ["long_running_notifications", "generic"],
    ["long_running_notifications", "off"],
    ["busy_ack_detail", true],
    ["busy_ack_detail", "yes"],
    ["busy_ack_detail", "false"],
  ];
  for (const [key, chosen] of cases) {
    logSpy.mockClear();
    const path = withDoc({ display: { platforms: { relay: { ...RELAY_APPLIED, [key]: chosen } } } });

    expect([key, chosen, configureRelayDisplay()]).toEqual([key, chosen, [key]]);

    expect(relayOf(path)).toEqual(RELAY_APPLIED);
    expect(Object.keys(relayOf(path)!)).toEqual(RELAY_KEYS);
    expect(logged()).toBe(`→ relay display: ${key}=${RELAY_APPLIED[key]}`);
  }
});

test("relay: a hand-set streaming is kept, false included, and the file is not rewritten; absent or null is written true", () => {
  for (const chosen of [false, "false", "no", 0]) {
    logSpy.mockClear();
    const path = withDoc({ display: { platforms: { relay: { ...RELAY_APPLIED, streaming: chosen } } } });
    const before = readFileSync(path, "utf8");

    expect(configureRelayDisplay()).toEqual([]);

    expect(readFileSync(path, "utf8")).toBe(before);
    expect(relayOf(path)!.streaming).toBe(chosen);
    expect(logged()).toBe("→ relay display settings already in place (kept as set by hand: streaming)");
  }

  for (const unset of ["streaming: ~", "streaming: null", "streaming:"]) {
    logSpy.mockClear();
    const path = withText(
      `display:\n  platforms:\n    relay:\n      show_reasoning: false\n      tool_progress: "off"\n      interim_assistant_messages: false\n` +
        `      long_running_notifications: false\n      busy_ack_detail: false\n      ${unset}\n`,
    );

    expect(configureRelayDisplay()).toEqual(["streaming"]);

    expect(relayOf(path)).toEqual(RELAY_APPLIED);
    expect(logged()).toBe("→ relay display: streaming=true");
  }

  // Kept beside forced keys in one write: existing keys keep their place, new ones are appended.
  logSpy.mockClear();
  const path = withDoc({ display: { platforms: { relay: { show_reasoning: true, streaming: false } } } });
  expect(configureRelayDisplay()).toEqual(["show_reasoning", "tool_progress", "interim_assistant_messages", ...HEARTBEAT_KEYS]);
  expect(relayOf(path)).toEqual({ ...RELAY_APPLIED, streaming: false });
  expect(Object.keys(relayOf(path)!)).toEqual(["show_reasoning", "streaming", "tool_progress", "interim_assistant_messages", ...HEARTBEAT_KEYS]);
  expect(logged()).toBe(
    "→ relay display: show_reasoning=false, tool_progress=off, interim_assistant_messages=false, " +
      "long_running_notifications=false, busy_ack_detail=false (kept as set by hand: streaming)",
  );
});

// Hermes reads display.platforms.<p>.tool_progress before the legacy map (display_config.py:103-109), so the
// written `off` wins over a legacy entry; the legacy map itself is left as it was.
test("relay: tool_progress off is written over a legacy display.tool_progress_overrides entry for relay", () => {
  const path = withDoc({ display: { tool_progress_overrides: { relay: "all", telegram: "verbose" } } });

  expect(configureRelayDisplay()).toEqual(RELAY_KEYS);

  expect(relayOf(path)).toEqual(RELAY_APPLIED);
  expect(displayOf(path).tool_progress_overrides).toEqual({ relay: "all", telegram: "verbose" });
});

test(`relay: ${DISPLAY_DEFAULTS_ENV} off, in the environment or $HERMES_HOME/.env, leaves config.yaml untouched; any other value applies`, () => {
  const text = YAML.stringify({ display: HERMES_DEFAULT_DISPLAY });
  for (const off of ["0", "false", "No", " OFF "]) {
    logSpy.mockClear();
    process.env[DISPLAY_DEFAULTS_ENV] = off;
    const path = withText(text);

    expect(configureRelayDisplay()).toEqual([]);

    expect(readFileSync(path, "utf8")).toBe(text);
    expect(logged()).toBe(`→ relay display: left untouched (${DISPLAY_DEFAULTS_ENV} is off)`);
  }
  // No config.yaml and the switch off: none is created.
  const none = freshHome();
  expect(configureRelayDisplay()).toEqual([]);
  expect(existsSync(none)).toBe(false);

  delete process.env[DISPLAY_DEFAULTS_ENV];
  const path = withText(text);
  writeFileSync(join(process.env.HERMES_HOME!, ".env"), `${DISPLAY_DEFAULTS_ENV}=0\n`);
  expect(configureRelayDisplay()).toEqual([]);
  expect(readFileSync(path, "utf8")).toBe(text);

  writeFileSync(join(process.env.HERMES_HOME!, ".env"), `${DISPLAY_DEFAULTS_ENV}=1\n`);
  expect(configureRelayDisplay()).toEqual(RELAY_KEYS);
  expect(relayOf(path)).toEqual(RELAY_APPLIED);
});

test("relay: leaves the file alone with one warning when a level is not a mapping or holds a merge key", () => {
  const cases: Array<[string, string]> = [
    ["- just\n- a list\n", "the top level of config.yaml is not a mapping"],
    ["display: quiet\n", "display is not a mapping"],
    ["display:\n  platforms: [relay]\n", "display.platforms is not a mapping"],
    ["display:\n  platforms:\n    relay: off\n", "display.platforms.relay is not a mapping"],
    ["display:\n  platforms:\n    relay: [show_reasoning]\n", "display.platforms.relay is not a mapping"],
    ["base: &d\n  show_reasoning: true\ndisplay:\n  <<: *d\n", 'YAML merge key "<<" under display; set it by hand if wanted'],
    ["base: &p\n  telegram: {}\ndisplay:\n  platforms:\n    <<: *p\n", 'YAML merge key "<<" under display.platforms; set it by hand if wanted'],
    [
      "base: &r\n  show_reasoning: true\ndisplay:\n  platforms:\n    relay:\n      <<: *r\n",
      'YAML merge key "<<" under display.platforms.relay; set it by hand if wanted',
    ],
  ];
  for (const [text, why] of cases) {
    logSpy.mockClear();
    const path = withText(text);

    expect([why, configureRelayDisplay()]).toEqual([why, []]);

    expect(readFileSync(path, "utf8")).toBe(text);
    expect(logSpy.mock.calls).toHaveLength(1);
    expect(logged()).toBe(`→ warning: ${why}; left the relay display settings unset`);
  }
});

test("relay: idempotent: a second run writes nothing and does not rewrite the file (comments survive)", () => {
  const path = freshHome();
  configureRelayDisplay();
  const once = readFileSync(path, "utf8");
  logSpy.mockClear();

  expect(configureRelayDisplay()).toEqual([]);

  expect(readFileSync(path, "utf8")).toBe(once);
  expect(logged()).toBe("→ relay display settings already in place");

  // A file already in the target state (streaming kept off by hand) is never rewritten.
  const commented = [
    "# operator notes",
    "display:",
    "  platforms:",
    "    relay:   # the web chat",
    "      show_reasoning: false",
    "      tool_progress: off",
    "      interim_assistant_messages: false",
    "      streaming: false   # no drafts on this box",
    "      long_running_notifications: false",
    "      busy_ack_detail: false",
    "",
  ].join("\n");
  const path2 = withText(commented);
  expect(configureRelayDisplay()).toEqual([]);
  expect(readFileSync(path2, "utf8")).toBe(commented);
});

/**
 * The Telegram-unchanged proof. On a box the display steps run after `setTerminalCwd` (install.ts), which
 * rewrites config.yaml through `writeConfig` on every install, so each fixture is seeded as that writer left
 * it. Each fixture runs twice: the Telegram step alone (as before this change), and the Telegram step then the
 * relay step (as install.ts runs them now). The Telegram step's return value and log lines are the same, the
 * relay step adds one line after them, and the second file is the first byte for byte with the relay block's
 * seven lines added under display.platforms: the Telegram keys and their order, the top-level `streaming`
 * section and every other byte are unchanged. A second run of both steps writes nothing.
 */
test("relay: over every fixture config, the only difference the relay step makes is the display.platforms.relay block", () => {
  const PROOF_FIXTURES: Array<[string, string | null]> = [
    ["no config.yaml", null],
    [
      "Hermes's defaults with other sections",
      YAML.stringify({
        model: { default: "google/gemini-3.5-flash", max_tokens: 4096 },
        display: HERMES_DEFAULT_DISPLAY,
        platforms: { telegram: { gateway_restart_notification: false, extra: { drop_pending_on_cold_boot: false } } },
      }),
    ],
    [
      "a box with Hermes's top-level streaming switch off (the template's value)",
      YAML.stringify({
        _config_version: 46,
        model: { default: "anthropic/claude-haiku-5.5", provider: "openrouter", context_length: 90000, max_tokens: 4096 },
        display: { show_reasoning: true, platforms: { telegram: { show_reasoning: false, tool_progress: false, streaming: false } } },
        cron: { wrap_response: false },
        streaming: { enabled: false },
        context_file_max_chars: 48000,
      }),
    ],
    [
      "a Telegram block the resident customised",
      YAML.stringify({
        display: {
          ...HERMES_DEFAULT_DISPLAY,
          platforms: {
            telegram: {
              show_reasoning: true,
              tool_progress: "all",
              tool_progress_grouping: "separate",
              interim_assistant_messages: true,
              streaming: "true",
              cleanup_progress: false,
              reasoning_style: "blockquote",
            },
          },
        },
      }),
    ],
    ["null Telegram values", "display:\n  platforms:\n    telegram:\n      tool_progress: ~\n      streaming: null\n      cleanup_progress:\n"],
    ["a legacy tool_progress_overrides entry", YAML.stringify({ display: { tool_progress_overrides: { telegram: "verbose" } } })],
    ["a null legacy entry", "display:\n  tool_progress: all\n  tool_progress_overrides:\n    telegram: ~\n"],
    [
      "the Telegram target state",
      YAML.stringify({ display: { show_reasoning: true, platforms: { telegram: APPLIED }, ...GATE } }),
    ],
    ["a resident's /verbose off", 'display:\n  tool_progress_command: true\n  platforms:\n    telegram:\n      tool_progress: "off"\n'],
    ["memory_notifications on", YAML.stringify({ display: { ...HERMES_DEFAULT_DISPLAY, memory_notifications: "on" } })],
    [
      "the template's global heartbeat keys, with Telegram's and Discord's own values for them",
      YAML.stringify({
        display: {
          ...HERMES_DEFAULT_DISPLAY,
          long_running_notifications: true,
          busy_ack_detail: true,
          platforms: {
            telegram: { long_running_notifications: true, busy_ack_detail: true },
            discord: { long_running_notifications: "generic", busy_ack_detail: true },
          },
        },
      }),
    ],
    ["a top level that is not a mapping", "- just\n- a list\n"],
    ["display not a mapping", "display: quiet\n"],
    ["display.platforms not a mapping", "display:\n  platforms: [telegram]\n"],
    ["display.platforms.telegram not a mapping", "display:\n  platforms:\n    telegram: off\n"],
    ["a merge key under Telegram", "base: &tg\n  show_reasoning: true\ndisplay:\n  platforms:\n    telegram:\n      <<: *tg\n"],
  ];
  /** As `setTerminalCwd` leaves the file: through the one writer, when it parses to a mapping. */
  const seeded = (text: string): string => {
    const doc: unknown = YAML.parse(text);
    return typeof doc === "object" && doc !== null && !Array.isArray(doc) ? dumpConfig(doc as Record<string, unknown>) : text;
  };
  const lines = (): string[] => logSpy.mock.calls.map((c: unknown[]) => String(c[0]));
  const bytes = (path: string): string | null => (existsSync(path) ? readFileSync(path, "utf8") : null);
  const relayWrote: string[] = [];

  for (const switchOff of [false, true]) {
    if (switchOff) process.env[DISPLAY_DEFAULTS_ENV] = "0";
    else delete process.env[DISPLAY_DEFAULTS_ENV];
    for (const [name, fixture] of PROOF_FIXTURES) {
      const seed = fixture === null ? null : seeded(fixture);
      const start = (): string => (seed === null ? freshHome() : withText(seed));

      // Before: the Telegram step alone.
      logSpy.mockClear();
      const before = start();
      const telegramBefore = configureTelegramDisplay();
      const linesBefore = lines();
      const textBefore = bytes(before);

      // Now: the Telegram step, then the relay step.
      logSpy.mockClear();
      const now = start();
      const telegramNow = configureTelegramDisplay();
      const relayNow = configureRelayDisplay();
      const linesNow = lines();
      const textNow = bytes(now);

      expect([name, switchOff, telegramNow]).toEqual([name, switchOff, telegramBefore]);
      expect([name, switchOff, linesNow.slice(0, -1)]).toEqual([name, switchOff, linesBefore]);
      expect(linesNow).toHaveLength(linesBefore.length + 1);
      expect([name, linesNow.at(-1)!]).toEqual([
        name,
        expect.stringMatching(/^→ (relay display: |relay display settings already in place|warning: .*; left the relay display settings unset$)/),
      ]);

      if (relayNow.length === 0) {
        // Switched off, or a level the relay step cannot write: the file is what the Telegram step left.
        expect([name, switchOff, textNow]).toEqual([name, switchOff, textBefore]);
        continue;
      }
      expect([name, switchOff, relayNow]).toEqual([name, false, RELAY_KEYS]);
      relayWrote.push(name);
      const all = textNow!.split("\n");
      const at = all.indexOf(RELAY_LINES[0]!);
      expect([name, all.slice(at, at + RELAY_LINES.length)]).toEqual([name, RELAY_LINES]);
      expect([name, all.indexOf(RELAY_LINES[0]!, at + 1)]).toEqual([name, -1]);
      const rest = [...all.slice(0, at), ...all.slice(at + RELAY_LINES.length)].join("\n");
      expect([name, rest as string | null]).toEqual([name, textBefore]);

      // The same in the parsed document: drop the relay block and the rest is the Telegram step's, key order included.
      const docNow = YAML.parse(textNow!) as { display: { platforms: Record<string, unknown> } };
      expect(docNow.display.platforms.relay).toEqual(RELAY_APPLIED);
      delete docNow.display.platforms.relay;
      expect([name, JSON.stringify(docNow)]).toEqual([name, JSON.stringify(YAML.parse(textBefore!))]);

      // A second run of both steps writes nothing.
      logSpy.mockClear();
      expect([name, configureTelegramDisplay(), configureRelayDisplay()]).toEqual([name, [], []]);
      expect([name, bytes(now)]).toEqual([name, textNow]);
    }
  }
  // Every fixture but the three whose display or platforms level cannot be written took the write path.
  const unwritable = ["a top level that is not a mapping", "display not a mapping", "display.platforms not a mapping"];
  expect(relayWrote).toEqual(PROOF_FIXTURES.map(([name]) => name).filter((name) => !unwritable.includes(name)));
});

test("relay: the relay step never writes the top-level streaming section (U-W3: a Discord chat with no per-platform value would follow it)", () => {
  for (const top of [undefined, null, { enabled: false }, { enabled: false, transport: "edit" }]) {
    const doc: Record<string, unknown> = { display: HERMES_DEFAULT_DISPLAY };
    if (top !== undefined) doc.streaming = top;
    const path = withDoc(doc);

    configureTelegramDisplay();
    configureRelayDisplay();

    const after = read(path);
    expect(after.streaming).toEqual(top);
    expect("streaming" in after).toBe(top !== undefined);
  }
  // Nor a display.platforms.discord block: a box without one keeps none.
  const path = withDoc({ model: { default: "m" } });
  configureTelegramDisplay();
  configureRelayDisplay();
  expect(Object.keys(displayOf(path).platforms as object)).toEqual(["telegram", "relay"]);
});

test("install.ts runs the relay step once, on every box, right after the Telegram display step and before the restart", () => {
  const text = readFileSync(join(import.meta.dir, "..", "install.ts"), "utf8");
  const main = text.slice(text.indexOf("function main(): void {"));
  const body = main.slice(0, main.indexOf("\n}\n"));
  expect(body.match(/^.*configureRelayDisplay.*$/gm)).toEqual(["  configureRelayDisplay();"]);
  expect(body).toMatch(/^  configureTelegramDisplay\(\);\n  configureRelayDisplay\(\);$/m);
  expect(main.indexOf("configureRelayDisplay();")).toBeLessThan(main.indexOf("restartGateway();"));
});

test("install.ts runs the LINE display step once, unconditionally, right after the relay step and before the restart", () => {
  // Without display.platforms.line every tool call in a LINE chat is a message of its own; the step itself
  // decides from the process environment whether the relay fronts LINE (off: nothing written).
  const text = readFileSync(join(import.meta.dir, "..", "install.ts"), "utf8");
  const main = text.slice(text.indexOf("function main(): void {"));
  const body = main.slice(0, main.indexOf("\n}\n"));
  expect(body.match(/^.*configureLineDisplay.*$/gm)).toEqual(["  configureLineDisplay();"]);
  expect(body).toMatch(/^  configureRelayDisplay\(\);\n(?:  \/\/ .*\n)*  configureLineDisplay\(\);$/m);
  expect(main.indexOf("configureLineDisplay();")).toBeLessThan(main.indexOf("restartGateway();"));
  expect(text).toMatch(/^import \{[^}]*\bconfigureLineDisplay\b[^}]*\} from "\.\/display_defaults";$/m);
});

test("the README's install steps name the streaming key the Telegram step writes, and no top-level one", () => {
  const path = withDoc({ streaming: { enabled: true, transport: "edit" } });
  expect(configureTelegramDisplay()).toContain("streaming");
  expect(read(path).streaming).toEqual({ enabled: true, transport: "edit" });
  const readme = readFileSync(join(import.meta.dir, "..", "..", "README.md"), "utf8");
  const steps = readme.split("\n").filter((line) => /^\d+\. .*streamed into Telegram/.test(line));
  expect(steps).toEqual([
    "3. Sets `display.platforms.telegram.streaming: false` in Hermes's `config.yaml` so intermediate tool-call text cannot be streamed into Telegram.",
  ]);
});
