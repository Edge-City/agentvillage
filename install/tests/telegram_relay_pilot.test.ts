/**
 * The Telegram relay pilot, the box's half (install/telegram_relay_pilot.ts, docs/telegram-relay-pilot.md):
 *   - the switch (TELEGRAM_BOT_API_BASE): read as AV_SLEEP_MODE is, one accepted form, every other value refused;
 *   - off is byte-equal to today: the install's Telegram steps over the same homes, with the switch unset, empty, and
 *     switched on then off again, leave every file as the steps without the pilot leave it;
 *   - on: the relay address in config.yaml, exact; the real-form token swept from .env, nothing else touched;
 *   - the standalone sends patch (hermes_runtime_patches.ts) on a byte-for-byte excerpt of Hermes v2026.9.24 (and on the
 *     pinned checkout when CI has it), and its Python port (box-image/patch_telegram_sends.py), byte-equal on every case;
 *   - the switch's name where the box keeps it apart: the nap rules (re-minted on wake), the selfie script, the host pin.
 * The behaviour of the patched sender and of the selfie script against a stand-in Bot API is in
 * box-image/tests/test_telegram_sends_patch.py and skills/agent-plaza/scripts/tests/test_agent_plaza_selfie_relay.py.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import YAML from "yaml";

import { disableTelegramLinkPreviews, keepTelegramBacklogOnColdBoot, sleepModeOn } from "../config";
import {
  PATCHED_SENDS,
  SENDS_ANCHOR,
  SENDS_PATCH_MARKER,
  patchHermesTelegramSends,
  patchTelegramSendsSource,
  telegramSendsPatchLine,
  type TelegramSendsPatchStatus,
} from "../hermes_runtime_patches";
import { CP_REMINTABLE } from "../nap-state-paths";
import { envBytesWithoutRemintable, envEntriesToMerge } from "../restore-state";
import {
  BASE_FILE_URL_KEY,
  BASE_URL_KEY,
  RELAY_PILOT_HOSTS,
  RELAY_PILOT_PATH,
  TELEGRAM_BOTFATHER_FORM,
  TELEGRAM_BOT_API_BASE_ENV,
  TELEGRAM_BOT_TOKEN_ENV,
  applyTelegramRelayPilot,
  pilotBaseFrom,
  pilotUrls,
  relayPilotSwitch,
} from "../telegram_relay_pilot";

const REPO = join(import.meta.dir, "..", "..");
const HOST = RELAY_PILOT_HOSTS[0]!;
const BASE = `https://${HOST}${RELAY_PILOT_PATH}`;
// Made-up tokens, built here: a real-form one (BotFather's `<id>:<secret>`) and a relay-form one (no colon).
const REAL = `1234567890:${"A".repeat(4)}${"b".repeat(31)}`;
const REAL_2 = `987654321:${"Z_-9".repeat(9)}`;
const RELAY = `relay-made-up-${"q1W2".repeat(8)}`;

const SAVED = { home: process.env.HERMES_HOME, base: process.env[TELEGRAM_BOT_API_BASE_ENV], token: process.env[TELEGRAM_BOT_TOKEN_ENV], sleep: process.env.AV_SLEEP_MODE };
const scratch: string[] = [];
let logSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  logSpy = spyOn(console, "log").mockImplementation(() => {});
  delete process.env[TELEGRAM_BOT_API_BASE_ENV];
  delete process.env[TELEGRAM_BOT_TOKEN_ENV];
  delete process.env.AV_SLEEP_MODE;
});

afterEach(() => {
  logSpy.mockRestore();
  for (const [name, value] of [["HERMES_HOME", SAVED.home], [TELEGRAM_BOT_API_BASE_ENV, SAVED.base], [TELEGRAM_BOT_TOKEN_ENV, SAVED.token], ["AV_SLEEP_MODE", SAVED.sleep]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  while (scratch.length) rmSync(scratch.pop()!, { recursive: true, force: true });
});

function newHome(prefix = "av-relay-pilot-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

function logged(): string {
  return logSpy.mock.calls.map((c) => String(c[0])).join("\n");
}

/** Every file under `dir`, path -> bytes (as base64), and each file's mode. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else out[relative(dir, p)] = `${(st.mode & 0o7777).toString(8)}:${readFileSync(p).toString("base64")}`;
    }
  };
  walk(dir);
  return out;
}

// ---- homes the steps run over -------------------------------------------------------------------------------------

/** config.yaml texts (null: no file) and .env texts (null: no file): every pair is a home. */
const CONFIGS: Record<string, string | null> = {
  "none": null,
  "empty": "",
  "fresh hermes": "model:\n  default: x\nplatforms:\n  telegram:\n    enabled: true\n",
  "installed today": YAML.stringify({ model: { default: "x" }, platforms: { telegram: { enabled: true, extra: { drop_pending_on_cold_boot: false, disable_link_previews: true, command_menu: { priority: ["village"] } } } } }),
  "hand-set address": YAML.stringify({ platforms: { telegram: { extra: { base_url: "https://bot-api.example/bot", disable_link_previews: true } } } }),
  "not a mapping": "platforms:\n  telegram: just-a-word\n",
  "merge key": "base: &b\n  x: 1\nplatforms:\n  telegram:\n    extra:\n      <<: *b\n",
};
const ENVS: Record<string, string | null> = {
  "none": null,
  "real token": `OPENROUTER_API_KEY=sk-made-up\nTELEGRAM_BOT_TOKEN=${REAL}\nTELEGRAM_HOME_CHANNEL=12345\n`,
  "relay token": `TELEGRAM_BOT_TOKEN=${RELAY}\n# a comment\n`,
};

function makeHome(config: string | null, env: string | null): string {
  const home = newHome();
  if (config !== null) writeFileSync(join(home, "config.yaml"), config);
  if (env !== null) writeFileSync(join(home, ".env"), env, { mode: 0o600 });
  return home;
}

/** The install's Telegram steps as install.ts runs them today, with no pilot. */
function todaysSteps(home: string): void {
  process.env.HERMES_HOME = home;
  keepTelegramBacklogOnColdBoot();
  disableTelegramLinkPreviews();
}

/** The same steps as install.ts runs them now. `patch` stands in for Hermes's sends patch (counted). */
function pilotSteps(home: string, env: NodeJS.ProcessEnv, patch: () => TelegramSendsPatchStatus = () => "applied"): TelegramSendsPatchStatus | null {
  process.env.HERMES_HOME = home;
  const sw = relayPilotSwitch(env, home);
  keepTelegramBacklogOnColdBoot(sleepModeOn() || sw.state === "on");
  disableTelegramLinkPreviews();
  return applyTelegramRelayPilot(sw, patch);
}

// ---- the switch ---------------------------------------------------------------------------------------------------

describe("the switch, TELEGRAM_BOT_API_BASE", () => {
  test("the one accepted value, and the two addresses Hermes is given (PTB appends the token to each)", () => {
    expect(pilotBaseFrom(BASE)).toBe(BASE);
    expect(pilotUrls(BASE)).toEqual({
      [BASE_URL_KEY]: `https://${HOST}/approval-relay/pilot/bot`,
      [BASE_FILE_URL_KEY]: `https://${HOST}/approval-relay/pilot/file/bot`,
    });
    expect(RELAY_PILOT_PATH).toBe("/approval-relay/pilot");
  });

  const refused: Array<[string, string]> = [
    ["http", `http://${HOST}/approval-relay/pilot`],
    ["userinfo", `https://user@${HOST}/approval-relay/pilot`],
    ["userinfo with password", `https://user:pw@${HOST}/approval-relay/pilot`],
    ["extra path", `https://${HOST}/approval-relay/pilot/bot`],
    ["other path", `https://${HOST}/approval-relay`],
    ["trailing slash", `https://${HOST}/approval-relay/pilot/`],
    ["query", `https://${HOST}/approval-relay/pilot?x=1`],
    ["fragment", `https://${HOST}/approval-relay/pilot#x`],
    ["another host suffix", `https://${HOST}.example.net/approval-relay/pilot`],
    ["another host prefix", `https://evil-${HOST}/approval-relay/pilot`],
    ["another host", "https://api.telegram.org/approval-relay/pilot"],
    ["explicit port", `https://${HOST}:443/approval-relay/pilot`],
    ["upper-case scheme", `HTTPS://${HOST}/approval-relay/pilot`],
    ["upper-case path", `https://${HOST}/approval-relay/Pilot`],
    ["encoded path", `https://${HOST}/approval-relay%2Fpilot`],
    ["dot segment", `https://${HOST}/approval-relay/./pilot`],
    ["whitespace only", " "],
    ["leading whitespace", ` ${BASE}`],
    ["trailing whitespace", `${BASE} `],
    ["trailing newline", `${BASE}\n`],
    ["no scheme", `${HOST}/approval-relay/pilot`],
  ];
  for (const [name, value] of refused) {
    test(`refused: ${name}`, () => {
      expect(pilotBaseFrom(value)).toBeNull();
      expect(relayPilotSwitch({ [TELEGRAM_BOT_API_BASE_ENV]: value }, newHome())).toEqual({ state: "invalid" });
    });
  }

  test("unset or empty is off; the environment beats .env, even blank; .env is read when the name is absent", () => {
    const home = newHome();
    expect(relayPilotSwitch({}, home)).toEqual({ state: "off" });
    expect(relayPilotSwitch({ [TELEGRAM_BOT_API_BASE_ENV]: "" }, home)).toEqual({ state: "off" });
    expect(relayPilotSwitch({ [TELEGRAM_BOT_API_BASE_ENV]: BASE }, home)).toEqual({ state: "on", base: BASE });
    writeFileSync(join(home, ".env"), `${TELEGRAM_BOT_API_BASE_ENV}=${BASE}\n`);
    expect(relayPilotSwitch({}, home)).toEqual({ state: "on", base: BASE });
    expect(relayPilotSwitch({ [TELEGRAM_BOT_API_BASE_ENV]: "" }, home)).toEqual({ state: "off" });
    writeFileSync(join(home, ".env"), `${TELEGRAM_BOT_API_BASE_ENV}=\n`);
    expect(relayPilotSwitch({}, home)).toEqual({ state: "off" });
    writeFileSync(join(home, ".env"), `${TELEGRAM_BOT_API_BASE_ENV}=http://${HOST}/approval-relay/pilot\n`);
    expect(relayPilotSwitch({}, home)).toEqual({ state: "invalid" });
  });

  test("the host pin is the av-events tools' own (plugins/av-events/_pray.py CP_HOSTS)", () => {
    const pray = readFileSync(join(REPO, "plugins", "av-events", "_pray.py"), "utf8");
    const m = /^CP_HOSTS = frozenset\(\{([^}]*)\}\)$/m.exec(pray);
    expect(m).not.toBeNull();
    const hosts = [...m![1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]).sort();
    expect([...RELAY_PILOT_HOSTS].sort()).toEqual(hosts);
  });
});

// ---- off is today's ----------------------------------------------------------------------------------------------

describe("off: every file byte-equal to the install's steps without the pilot", () => {
  for (const [cname, config] of Object.entries(CONFIGS)) {
    for (const [ename, env] of Object.entries(ENVS)) {
      test(`${cname} config, ${ename} .env: unset, empty, and on-then-off`, () => {
        const today = makeHome(config, env);
        todaysSteps(today);
        const want = snapshot(today);

        let patches = 0;
        const counted = () => { patches++; return "applied" as const; };
        const unset = makeHome(config, env);
        expect(pilotSteps(unset, {}, counted)).toBeNull();
        expect(snapshot(unset)).toEqual(want);

        const empty = makeHome(config, env);
        expect(pilotSteps(empty, { [TELEGRAM_BOT_API_BASE_ENV]: "" }, counted)).toBeNull();
        expect(snapshot(empty)).toEqual(want);
        expect(patches).toBe(0);
        expect(logged()).not.toContain("telegram_relay_pilot");

        // On, then off again: config.yaml returns to today's bytes (the sweep's .env removals are not undone: the
        // host writes the token it holds, and a real one is not brought back from anywhere on the box). Two homes
        // cannot return: an address someone set by hand is replaced while the pilot is on (the pilot's must win), and
        // a YAML merge key on the Telegram path is folded into plain keys, as sleep mode folds it.
        const flipped = makeHome(config, env);
        pilotSteps(flipped, { [TELEGRAM_BOT_API_BASE_ENV]: BASE }, counted);
        pilotSteps(flipped, {}, counted);
        const got = snapshot(flipped);
        if (cname === "hand-set address" || cname === "merge key") expect(got["config.yaml"]).not.toEqual(want["config.yaml"]);
        else expect(got["config.yaml"]).toEqual(want["config.yaml"]);
        if (config !== null) expect(readFileSync(join(flipped, "config.yaml"), "utf8")).not.toContain(RELAY_PILOT_PATH);
      });
    }
  }

  test("the off path does not even parse a config.yaml that holds nothing of the pilot (an unreadable one stays as it is)", () => {
    const home = makeHome("platforms: [unterminated\n", null);
    const before = snapshot(home);
    process.env.HERMES_HOME = home;
    expect(applyTelegramRelayPilot({ state: "off" }, () => { throw new Error("patched while off"); })).toBeNull();
    expect(snapshot(home)).toEqual(before);
  });

  test("off: an address someone set by hand that is not the pilot's is left alone", () => {
    // Hand-formatted (a comment, quotes, flow style): any rewrite by the installer's writer would change the bytes.
    const home = makeHome(`# set by hand\nplatforms: {telegram: {extra: {base_url: 'https://${HOST}/approval-relay/pilot/elsewhere/bot'}}}\n`, null);
    const before = snapshot(home);
    process.env.HERMES_HOME = home;
    applyTelegramRelayPilot({ state: "off" });
    expect(snapshot(home)).toEqual(before);
  });

  test("the switch reaches Hermes through no new variable: hermes-env.names does not list it", () => {
    const names = readFileSync(join(REPO, "box-image", "hermes-env.names"), "utf8").split("\n").map((l) => l.trim());
    expect(names).not.toContain(TELEGRAM_BOT_API_BASE_ENV);
    expect(names).toContain(TELEGRAM_BOT_TOKEN_ENV);
  });
});

// ---- on ----------------------------------------------------------------------------------------------------------

describe("on", () => {
  test("the relay address written exactly, the cold start keeps the backlog, other keys kept, a second run changes nothing", () => {
    const home = makeHome(CONFIGS["installed today"]!, ENVS["relay token"]!);
    let patches = 0;
    expect(pilotSteps(home, { [TELEGRAM_BOT_API_BASE_ENV]: BASE }, () => { patches++; return "applied"; })).toBe("applied");
    const doc = YAML.parse(readFileSync(join(home, "config.yaml"), "utf8"));
    expect(doc.platforms.telegram).toEqual({
      enabled: true,
      extra: {
        drop_pending_on_cold_boot: false,
        disable_link_previews: true,
        command_menu: { priority: ["village"] },
        base_url: `https://${HOST}/approval-relay/pilot/bot`,
        base_file_url: `https://${HOST}/approval-relay/pilot/file/bot`,
      },
    });
    expect(doc.model).toEqual({ default: "x" });
    expect(patches).toBe(1);
    expect(logged()).toContain("agentvillage-install: telegram_relay_pilot=on");
    const once = snapshot(home);
    pilotSteps(home, { [TELEGRAM_BOT_API_BASE_ENV]: BASE });
    expect(snapshot(home)).toEqual(once);
  });

  test("a hand-set drop_pending_on_cold_boot: true is forced false (messages sent while the box restarts are kept)", () => {
    const home = makeHome(YAML.stringify({ platforms: { telegram: { extra: { drop_pending_on_cold_boot: true } } } }), null);
    pilotSteps(home, { [TELEGRAM_BOT_API_BASE_ENV]: BASE });
    expect(YAML.parse(readFileSync(join(home, "config.yaml"), "utf8")).platforms.telegram.extra.drop_pending_on_cold_boot).toBe(false);
  });

  test("a home with no config.yaml gets one holding the address", () => {
    const home = makeHome(null, null);
    pilotSteps(home, { [TELEGRAM_BOT_API_BASE_ENV]: BASE });
    const extra = YAML.parse(readFileSync(join(home, "config.yaml"), "utf8")).platforms.telegram.extra;
    expect(extra[BASE_URL_KEY]).toBe(pilotUrls(BASE)[BASE_URL_KEY]);
    expect(extra[BASE_FILE_URL_KEY]).toBe(pilotUrls(BASE)[BASE_FILE_URL_KEY]);
  });

  test("a config the steps cannot edit safely is left as it is, with a warning", () => {
    const config = CONFIGS["not a mapping"]!;
    const home = makeHome(config, null);
    pilotSteps(home, { [TELEGRAM_BOT_API_BASE_ENV]: BASE });
    expect(readFileSync(join(home, "config.yaml"), "utf8")).toBe(config);
    expect(logged()).toContain("the Telegram relay address was not written");
  });

  test("a YAML merge key on the Telegram path is folded as sleep mode folds it, then the address is written", () => {
    const home = makeHome(CONFIGS["merge key"]!, null);
    pilotSteps(home, { [TELEGRAM_BOT_API_BASE_ENV]: BASE });
    const extra = YAML.parse(readFileSync(join(home, "config.yaml"), "utf8")).platforms.telegram.extra;
    expect(extra).toEqual({ x: 1, drop_pending_on_cold_boot: false, disable_link_previews: true, ...pilotUrls(BASE) });
  });

  test("an address in gateway.telegram, which Hermes reads over platforms.telegram, is named and not edited", () => {
    const home = makeHome(YAML.stringify({ gateway: { telegram: { extra: { base_url: "https://x.example/bot" } } } }), null);
    pilotSteps(home, { [TELEGRAM_BOT_API_BASE_ENV]: BASE });
    const doc = YAML.parse(readFileSync(join(home, "config.yaml"), "utf8"));
    expect(doc.gateway.telegram.extra.base_url).toBe("https://x.example/bot");
    expect(logged()).toContain("gateway.telegram sets base_url");
  });

  test("invalid: one line naming the variable (never the value); config.yaml, .env and Hermes untouched", () => {
    const secretish = `https://${HOST}.example.net/approval-relay/pilot`;
    const home = makeHome(CONFIGS["installed today"]!, ENVS["real token"]!);
    const before = snapshot(home);
    let patches = 0;
    expect(pilotSteps(home, { [TELEGRAM_BOT_API_BASE_ENV]: secretish }, () => { patches++; return "applied"; })).toBeNull();
    expect(snapshot(home)).toEqual(before);
    expect(patches).toBe(0);
    const lines = logged().split("\n").filter((l) => l.includes(TELEGRAM_BOT_API_BASE_ENV));
    expect(lines).toHaveLength(1);
    expect(logged()).not.toContain(secretish);
    expect(logged()).toContain("agentvillage-install: telegram_relay_pilot=invalid");
  });
});

// ---- the .env sweep ----------------------------------------------------------------------------------------------

describe("on: every real-form bot token leaves $HERMES_HOME/.env", () => {
  test("every line holding one: any key, quoted or exported, inside a longer value, a comment; every other line kept byte for byte; mode kept; names logged, never values", () => {
    const lines = [
      "# keep this comment",
      "OPENROUTER_API_KEY=sk-made-up",
      `TELEGRAM_BOT_TOKEN=${REAL}`,
      `export TELEGRAM_BOT_TOKEN="${REAL_2}"`,
      `TELEGRAM_BOT_TOKEN='${REAL}' # an old one`,
      `  OTHER_BOT_TOKEN = ${REAL_2}`,
      `TELEGRAM_BOT_TOKEN=${RELAY}`,
      "SHORT=123:abc",
      `PREFIXED=x${REAL}`,
      `SUFFIXED=${REAL} trailing words`,
      `# the old one was ${REAL_2}`,
      "",
      "TELEGRAM_HOME_CHANNEL=12345",
      "",
    ];
    const home = makeHome(null, lines.join("\n"));
    chmodSync(join(home, ".env"), 0o640);
    pilotSteps(home, { [TELEGRAM_BOT_API_BASE_ENV]: BASE });
    const after = readFileSync(join(home, ".env"), "utf8");
    expect(after).toBe([lines[0], lines[1], lines[6], lines[7], lines[11], lines[12], lines[13]].join("\n"));
    expect(after).not.toContain(REAL);
    expect(after).not.toContain(REAL_2);
    expect(statSync(join(home, ".env")).mode & 0o7777).toBe(0o640);
    expect(logged()).toContain("removed 7 .env line(s) holding a bot token of the real form (OTHER_BOT_TOKEN, PREFIXED, SUFFIXED, TELEGRAM_BOT_TOKEN)");
    expect(logged()).not.toContain(REAL);
    expect(logged()).not.toContain(RELAY);
    expect(readdirSync(home).filter((n) => n.includes("av-tmp"))).toEqual([]);
  });

  test("nothing of the real form: the file is not rewritten", () => {
    const home = makeHome(null, ENVS["relay token"]!);
    const before = snapshot(home);
    pilotSteps(home, { [TELEGRAM_BOT_API_BASE_ENV]: BASE });
    expect(snapshot(home)[".env"]).toEqual(before[".env"]);
  });

  test("the real form is BotFather's id:secret only; the relay token's form never matches it", () => {
    expect(TELEGRAM_BOTFATHER_FORM.test(REAL)).toBe(true);
    expect(TELEGRAM_BOTFATHER_FORM.test(RELAY)).toBe(false);
    expect(/^[A-Za-z0-9_-]{24,256}$/.test(RELAY)).toBe(true); // the relay's own form (the control plane's PILOT_TOKEN)
  });

  test("a real-form token in the install's environment is warned about by name, never printed", () => {
    const home = makeHome(null, null);
    process.env.HERMES_HOME = home;
    process.env[TELEGRAM_BOT_TOKEN_ENV] = REAL;
    applyTelegramRelayPilot({ state: "on", base: BASE }, () => "applied");
    expect(logged()).toContain(`${TELEGRAM_BOT_TOKEN_ENV} in this environment is a real bot token`);
    expect(logged()).not.toContain(REAL);
    logSpy.mockClear();
    process.env[TELEGRAM_BOT_TOKEN_ENV] = RELAY;
    applyTelegramRelayPilot({ state: "on", base: BASE }, () => "applied");
    expect(logged()).not.toContain("real bot token");
  });
});

// ---- the standalone sends patch ----------------------------------------------------------------------------------

const SENDERS_FIXTURE = join(import.meta.dir, "fixtures", "hermes_send_message_senders.v2026.9.24.py.fixture");
const senders = readFileSync(SENDERS_FIXTURE, "utf8");
const PORT = join(REPO, "box-image", "patch_telegram_sends.py");
const PORT_RUNNER = [
  "import importlib.util, json, sys",
  "spec = importlib.util.spec_from_file_location('port', sys.argv[1]); port = importlib.util.module_from_spec(spec)",
  "spec.loader.exec_module(port)",
  "cases = json.load(open(sys.argv[2], encoding='utf-8'))",
  "json.dump({'cases': [list(port.patch_source(text)) for text in cases], 'marker': port.SENDS_PATCH_MARKER,"
    + " 'anchor': port.SENDS_ANCHOR, 'patched': port.PATCHED_SENDS}, open(sys.argv[3], 'w', encoding='utf-8'))",
].join("\n");

function sendsCases(): string[] {
  const patched = patchTelegramSendsSource(senders).source;
  return [
    senders,
    patched,
    senders.replace("def _telegram_bot(token):", "def _telegram_bot(token, proxy=None):"),
    senders.replace("    from telegram import Bot\n", "    from telegram import Bot as _Bot\n"),
    senders.replace(SENDS_ANCHOR, ""),
    senders.replace(SENDS_ANCHOR, SENDS_ANCHOR + "    pass\n\n\n" + SENDS_ANCHOR),
    patched.replace("return bot_class\n    import functools", "return bot_class\n    import functools  # edited"),
    patched + "\n# " + SENDS_PATCH_MARKER + "\n",
    senders + "\n_av_bot_at_gateway_address = None\n",
    senders.replaceAll("\n", "\r\n"),
    "",
  ];
}

describe("Hermes's standalone Telegram sends patch", () => {
  test("on the v2026.9.24 excerpt: applied, then already-applied; one helper and one line added, nothing else", () => {
    const first = patchTelegramSendsSource(senders);
    expect(first.status).toBe("applied");
    expect(first.source).toBe(senders.replace(SENDS_ANCHOR, PATCHED_SENDS));
    expect(first.source.split(SENDS_PATCH_MARKER)).toHaveLength(2);
    expect(patchTelegramSendsSource(first.source)).toEqual({ source: first.source, status: "already-applied" });
    // The only added text is the helper above the head and the one line after it.
    const [before, after] = senders.split(SENDS_ANCHOR);
    expect(first.source.startsWith(before!)).toBe(true);
    expect(first.source.endsWith(after!)).toBe(true);
  });

  test("words for every other case; nothing written but for applied", () => {
    const cases = sendsCases();
    const words = cases.map((t) => patchTelegramSendsSource(t).status);
    expect(words).toEqual([
      "applied", "already-applied", "anchor-missing", "anchor-missing", "anchor-missing", "anchor-twice",
      "foreign-patch", "foreign-patch", "foreign-patch", "anchor-missing", "anchor-missing",
    ]);
    cases.forEach((text, i) => {
      if (words[i] !== "applied") expect(patchTelegramSendsSource(text).source).toBe(text);
    });
  });

  test("the Python port gives the same bytes and the same word on every case, with the same marker", () => {
    const dir = newHome("tg-sends-port-");
    const cases = sendsCases();
    writeFileSync(join(dir, "in.json"), JSON.stringify(cases));
    const run = Bun.spawnSync(["python3", "-I", "-c", PORT_RUNNER, PORT, join(dir, "in.json"), join(dir, "out.json")], { stdout: "pipe", stderr: "pipe" });
    expect({ code: run.exitCode, stderr: run.stderr.toString() }).toEqual({ code: 0, stderr: "" });
    const out = JSON.parse(readFileSync(join(dir, "out.json"), "utf8"));
    expect(out.marker).toBe(SENDS_PATCH_MARKER);
    expect(out.anchor).toBe(SENDS_ANCHOR);
    expect(out.patched === PATCHED_SENDS).toBe(true);
    cases.forEach((text, i) => {
      const ts = patchTelegramSendsSource(text);
      expect({ i, word: out.cases[i][1] }).toEqual({ i, word: ts.status });
      expect(out.cases[i][0] === ts.source).toBe(true);
    });
  }, 60_000);

  test("the port as the build runs it: applied (exit 0, byte-equal to the TS, compiles), then already-applied (exit 1)", () => {
    const dir = newHome("tg-sends-port-cli-");
    const path = join(dir, "send_message_senders.py");
    writeFileSync(path, senders);
    const first = Bun.spawnSync(["python3", "-I", PORT, path], { stdout: "pipe", stderr: "pipe" });
    expect({ code: first.exitCode, out: first.stdout.toString() }).toEqual({ code: 0, out: "telegram_sends_patch=applied\n" });
    expect(readFileSync(path, "utf8")).toBe(patchTelegramSendsSource(senders).source);
    const second = Bun.spawnSync(["python3", "-I", PORT, path], { stdout: "pipe", stderr: "pipe" });
    expect({ code: second.exitCode, out: second.stdout.toString() }).toEqual({ code: 1, out: "telegram_sends_patch=already-applied\n" });
    const moved = join(dir, "moved.py");
    writeFileSync(moved, sendsCases()[2]!);
    const third = Bun.spawnSync(["python3", "-I", PORT, moved], { stdout: "pipe", stderr: "pipe" });
    expect({ code: third.exitCode, out: third.stdout.toString() }).toEqual({ code: 1, out: "telegram_sends_patch=anchor-missing\n" });
  }, 60_000);

  test("the install step: patches the located file in place (mode kept), says so, and never throws", () => {
    const dir = newHome("tg-sends-step-");
    const path = join(dir, "send_message_senders.py");
    writeFileSync(path, senders);
    chmodSync(path, 0o644);
    expect(patchHermesTelegramSends(() => path)).toBe("applied");
    expect(readFileSync(path, "utf8")).toBe(patchTelegramSendsSource(senders).source);
    expect(statSync(path).mode & 0o7777).toBe(0o644);
    expect(logged()).toContain(telegramSendsPatchLine("applied"));
    expect(patchHermesTelegramSends(() => path)).toBe("already-applied");
    expect(patchHermesTelegramSends(() => join(dir, "missing.py"))).toBe("senders-not-found");
    expect(patchHermesTelegramSends(() => { throw new Error("no python"); })).toBe("write-failed");
    expect(readdirSync(dir).filter((n) => n.includes("av-tmp"))).toEqual([]);
  });

  const ref = process.env.AV_HERMES_JOBAPI_TEST_DIR;
  const real = ref ? join(ref, "tools", "send_message_senders.py") : "";
  test.skipIf(!ref || !existsSync(real))("the excerpt is the pinned Hermes checkout's own text, and the patch applies to the whole file", () => {
    const whole = readFileSync(real, "utf8");
    expect(whole.startsWith(senders)).toBe(true);
    const patched = patchTelegramSendsSource(whole);
    expect(patched.status).toBe("applied");
    const dir = newHome("tg-sends-real-");
    writeFileSync(join(dir, "s.py"), patched.source);
    const compiled = Bun.spawnSync(["python3", "-I", "-c", "import sys; compile(open(sys.argv[1]).read(), sys.argv[1], 'exec')", join(dir, "s.py")], { stdout: "pipe", stderr: "pipe" });
    expect(compiled.exitCode).toBe(0);
  });
});

// ---- where the box keeps the switch's name apart -----------------------------------------------------------------

describe("the switch's name elsewhere on the box", () => {
  test("a wake re-mints it: an archived value is never merged back and is dropped from env.archived", () => {
    expect(CP_REMINTABLE.env_keys).toContain(TELEGRAM_BOT_API_BASE_ENV);
    expect(CP_REMINTABLE.env_keys).toContain(TELEGRAM_BOT_TOKEN_ENV);
    const archived = `${TELEGRAM_BOT_API_BASE_ENV}=${BASE}\nTELEGRAM_BOT_TOKEN=${RELAY}\nKEEP_ME=1\n`;
    const { entries } = envEntriesToMerge(archived, "");
    expect(entries.map((e) => e.key)).toEqual(["KEEP_ME"]);
    const { bytes } = envBytesWithoutRemintable(Buffer.from(archived));
    expect(bytes.toString("utf8")).toBe("KEEP_ME=1\n");
  });

  test("the selfie script names the same variable and path", () => {
    const script = readFileSync(join(REPO, "skills", "agent-plaza", "scripts", "agent_plaza_selfie.py"), "utf8");
    expect(script).toContain(`TELEGRAM_BOT_API_BASE_ENV = "${TELEGRAM_BOT_API_BASE_ENV}"`);
    expect(script).toContain(`RELAY_PILOT_PATH = "${RELAY_PILOT_PATH}"`);
    // The script cannot import the installer's host list: its copy is held equal here.
    const m = /^RELAY_PILOT_HOSTS = \(([^)]*)\)$/m.exec(script);
    expect(m).not.toBeNull();
    expect([...m![1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]).sort()).toEqual([...RELAY_PILOT_HOSTS].sort());
  });

  test("the pilot switch passed to a step is the one install.ts reads once", () => {
    const install = readFileSync(join(REPO, "install", "install.ts"), "utf8");
    expect(install.split("relayPilotSwitch()")).toHaveLength(2);
    expect(install).toContain('keepTelegramBacklogOnColdBoot(sleepModeOn() || relayPilot.state === "on");');
    expect(install).toContain("applyTelegramRelayPilot(relayPilot)");
  });
});

