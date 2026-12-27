import { allowPostVillageFixture } from "./post-village-fixtures";
/**
 * AV_INDEX_NETWORK_ID, the Index network a box's new intents are created in: the direct create (index-mcp.ts
 * createIntentDirect) and the welcome that makes it. Index shares an intent in every network its owner belongs to when
 * a create names none, so a box given a community of its own names that community's network or creates nothing. A box
 * of the default community sends what it sent before, byte for byte. The plugin's own create and the agent's direct
 * tool calls: plugins/av-events/tests/test_index_network.py.
 *
 *   bun test skills/index-network/scripts/tests/index-network-id.test.ts
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { useCommunityFileForTests } from "../community";
import { type IndexMcpTarget, createIntentDirect, indexNetwork } from "../index-mcp";
import { DRY_RUN_FLAG, RESEED_FLAG, SELECTED_HEADING, WELCOME_SEED_FILE, main, welcomeRun } from "../welcome";
import { FAKE_API_KEY, FAKE_MCP_URL, createdReply, indexMcpFake } from "./index-mcp-fake";

const REPO = join(import.meta.dir, "..", "..", "..", "..");
const NETWORK = "3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
const OTHER = "7b8c9d0e-1f2a-4b3c-9d4e-5f6a7b8c9d0e";
const LINES = ["Looking for people building agent memory", "Hiring a founding engineer who loves Rust"];
const MALFORMED = ["harbor", NETWORK.slice(1), `${NETWORK}0`, `${NETWORK},${OTHER}`, `["${NETWORK}"]`, NETWORK.replaceAll("-", "")];
const VARS = ["INDEX_API_KEY", "INDEX_MCP_URL", "INDEX_API_URL", "HERMES_HOME", "AV_WELCOME_SEED_MODE", "AV_SEED_TRAILER_V2", "AV_WELCOME_SEED_TAG",
  "AV_CONNECTIONS_URL", "AV_INDEX_NETWORK_ID", "AV_COMMUNITY_TIMEZONE", "AV_COMMUNITY_ID"];
const saved: Record<string, string | undefined> = {};
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "av-index-network-"));
  allowPostVillageFixture(home, "welcome_seed");
  for (const key of VARS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.HERMES_HOME = home;
  process.env.INDEX_API_KEY = FAKE_API_KEY;
  process.env.INDEX_MCP_URL = FAKE_MCP_URL;
  process.env.AV_SEED_TRAILER_V2 = "1";
  writeFileSync(join(home, "USER.md"), ["# Participant profile", "", SELECTED_HEADING, ...LINES.map((l) => `- [meet] ${l}`), ""].join("\n"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  for (const key of VARS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

/** The box as an install with `--community-name=<name>` records it. */
function community(name: string): void {
  mkdirSync(join(home, "av-events"), { recursive: true });
  writeFileSync(join(home, "av-events", "install-status.json"), JSON.stringify({ version: 1, community_name: name }));
}
const own = () => community("Harbor Commons");

/** A fake Index whose creates land, and the raw body of each create. */
function index() {
  const rows: Array<{ id: string; summary: string; status: string }> = [];
  const bodies: string[] = [];
  const fake = indexMcpFake({
    tools: { list_intents: () => `Your signals:\n\n${JSON.stringify({ success: true, intents: rows, pagination: { limit: 20, offset: 0, count: rows.length } })}` },
    create: (body, n) => {
      const id = `dddddddd-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
      rows.push({ id, summary: String(body.description), status: "active" });
      return createdReply(id);
    },
  });
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).endsWith("/api/intents")) bodies.push(String(init?.body));
    return fake.fetch(url, init);
  }) as typeof globalThis.fetch;
  return { fetch, bodies };
}
const target = (fetch: typeof globalThis.fetch): IndexMcpTarget => ({ apiKey: FAKE_API_KEY, mcpUrl: FAKE_MCP_URL, fetch, timeoutMs: 200 });
async function welcome(i: ReturnType<typeof index>, argv: string[]): Promise<Record<string, unknown>> {
  const err: string[] = [];
  await main(["--home", home, ...argv], { stdout: () => {}, stderr: (s) => err.push(s) }, (a) => welcomeRun(a, { fetch: i.fetch, timeoutMs: 200 }));
  return JSON.parse(err.join("").trim()) as Record<string, unknown>;
}
const files = () => (readdirSync(join(home), { recursive: true }) as string[]).filter((f) => /welcome-(seed|reseed)/.test(f));

describe("indexNetwork: the box's setting", () => {
  test("a UUID is the id, lower-cased; a community of its own without one, or any box with a malformed one, is refused", () => {
    expect(indexNetwork(home)).toEqual({ id: null, code: null });
    community("Agent Village");
    expect(indexNetwork(home)).toEqual({ id: null, code: null });
    own();
    for (const blank of [undefined, "", "   "]) {
      if (blank === undefined) delete process.env.AV_INDEX_NETWORK_ID;
      else process.env.AV_INDEX_NETWORK_ID = blank;
      expect(indexNetwork(home)).toEqual({ id: null, code: "index_network_unset" });
    }
    for (const bad of MALFORMED) {
      process.env.AV_INDEX_NETWORK_ID = bad;
      own();
      expect({ bad, got: indexNetwork(home) }).toEqual({ bad, got: { id: null, code: "index_network_invalid" } });
      community("Agent Village");
      expect({ bad, got: indexNetwork(home) }).toEqual({ bad, got: { id: null, code: "index_network_invalid" } });
    }
    process.env.AV_INDEX_NETWORK_ID = ` ${NETWORK.toUpperCase()} `;
    expect(indexNetwork(home)).toEqual({ id: NETWORK, code: null });
    delete process.env.AV_INDEX_NETWORK_ID;
    writeFileSync(join(home, ".env"), `AV_INDEX_NETWORK_ID=${NETWORK}\n`);
    expect(indexNetwork(home)).toEqual({ id: NETWORK, code: null });
  });
});

describe("a box told its community by another sign than its name", () => {
  const record = (text: string) => () => {
    writeFileSync(join(home, "community.json"), text, { mode: 0o644 });
    useCommunityFileForTests(join(home, "community.json"), process.getuid!());
  };
  const SIGNS: Array<[string, () => void]> = [
    ["zone", () => void (process.env.AV_COMMUNITY_TIMEZONE = "Asia/Tokyo")],
    ["zone in .env", () => writeFileSync(join(home, ".env"), "AV_COMMUNITY_TIMEZONE=Asia/Tokyo\n")],
    ["a zone it does not know", () => void (process.env.AV_COMMUNITY_TIMEZONE = "Tokyo")],
    ["id", () => void (process.env.AV_COMMUNITY_ID = "harbor")],
    ["id in .env", () => writeFileSync(join(home, ".env"), "AV_COMMUNITY_ID=harbor\n")],
    ["id exported in .env", () => writeFileSync(join(home, ".env"), 'export  AV_COMMUNITY_ID="harbor"\n')],
    ["id set and then blanked in .env", () => writeFileSync(join(home, ".env"), "AV_COMMUNITY_ID=harbor\r\nAV_COMMUNITY_ID=\r\n")],
    ["id with a comment in .env", () => writeFileSync(join(home, ".env"), "AV_COMMUNITY_ID=harbor # ours\n")],
    ["image record", record(JSON.stringify({ version: 1, audience_id: "agentvillage/harbor", share_label: "Harbor" }))],
    ["an image record it cannot use", record("{")],
  ];
  afterEach(() => useCommunityFileForTests());
  for (const [name, set] of SIGNS)
    for (const recorded of [false, true]) // a later install without the name records the default's, or none
      test(`${name}${recorded ? ", and the default's name recorded" : ""}: refused, and the installer's own answer does not undo it`, async () => {
        if (recorded) community("Agent Village");
        expect(indexNetwork(home)).toEqual({ id: null, code: null });
        set();
        const i = index();
        for (const own of [undefined, false, true]) expect(indexNetwork(home, own)).toEqual({ id: null, code: "index_network_unset" });
        expect(await createIntentDirect(target(i.fetch), LINES[0]!)).toMatchObject({ ok: false, badNetwork: "index_network_unset" });
        expect(await welcome(i, ["--draft"])).toMatchObject({ intents_seeded: 0, seed_codes: ["index_network_unset"] });
        expect(i.bodies).toEqual([]);
        process.env.AV_INDEX_NETWORK_ID = NETWORK;
        expect(await createIntentDirect(target(i.fetch), LINES[0]!)).toMatchObject({ ok: true });
        expect(i.bodies.map((b) => JSON.parse(b).networkIds)).toEqual([[NETWORK]]);
      });
  test("an .env that is there and cannot be read is not the default community's", async () => {
    const i = index();
    const env = join(home, ".env");
    for (const make of [() => mkdirSync(env), () => writeFileSync(env, Buffer.from([0xff, 0xfe, 0x41, 0x3d]))]) {
      rmSync(env, { recursive: true, force: true });
      expect(indexNetwork(home)).toEqual({ id: null, code: null });
      make();
      expect(indexNetwork(home)).toEqual({ id: null, code: "index_network_community_unknown" });
      expect(await createIntentDirect(target(i.fetch), LINES[0]!)).toMatchObject({ ok: false, badNetwork: "index_network_community_unknown" });
    }
    expect(i.bodies).toEqual([]);
  });
  // As the Python twin reads them (plugins/av-events/tests/test_index_network.py OTHER_LINES, DOUBTFUL_LINES).
  const bytes = (text: string) => writeFileSync(join(home, ".env"), Buffer.from(text, "latin1"));
  test("a line of .env that is not UTF-8 and names another setting is passed over", () => {
    for (const end of ["\n", "\r\n", "\r"])
      for (const line of ["# caf\xe9", "  #AV_COMMUNITY_ID=caf\xe9", "MY_NOTE=caf\xe9", "export MY_NOTE=caf\xe9", "MY_AV_COMMUNITY_ID=caf\xe9", "MY_NOTE=AV_INDEX_NETWORK_ID=caf\xe9"]) {
        bytes(["\xef\xbb\xbfAV_COMMUNITY_TIMEZONE=Asia/Kolkata", line, ""].join(end));
        expect({ line, got: indexNetwork(home) }).toEqual({ line, got: { id: null, code: null } });
        bytes([line, "AV_COMMUNITY_ID=harbor", ""].join(end));
        expect({ line, got: indexNetwork(home) }).toEqual({ line, got: { id: null, code: "index_network_unset" } });
      }
    bytes(`MY_NOTE=caf\xe9\nAV_INDEX_NETWORK_ID=${NETWORK}\n`);
    expect(indexNetwork(home)).toEqual({ id: NETWORK, code: null });
  });
  test("a line that is not UTF-8 and may be the setting asked for is never read as no network", () => {
    const named = ["AV_INDEX_NETWORK_ID", "AV_COMMUNITY_TIMEZONE", "AV_COMMUNITY_ID"].flatMap((name) => [`${name} =caf\xe9`, `export ${name} =caf\xe9`]);
    for (const line of [...named, "AV_INDEX_NETWORK\xe9_ID=x", "\xff\xfeA=1", "caf\xe9"]) {
      bytes(`${line}\nAV_COMMUNITY_TIMEZONE=Asia/Kolkata\n`);
      // The setting's own bad line reads as a value that is no id.
      expect({ line, got: indexNetwork(home) }).toEqual({ line, got: { id: null, code: /INDEX_NETWORK_ID /.test(line) ? "index_network_invalid" : "index_network_community_unknown" } });
      // After a blank id line too: the last line that names the id is the one read, as Hermes loads the file.
      bytes(`AV_INDEX_NETWORK_ID=\n${line}\nAV_COMMUNITY_TIMEZONE=Asia/Kolkata\n`);
      expect({ line, got: indexNetwork(home) }).toEqual({ line, got: { id: null, code: /INDEX_NETWORK_ID /.test(line) ? "index_network_invalid" : "index_network_community_unknown" } });
    }
  });
  test("the default community's own zone and a blank id are no sign", () => {
    writeFileSync(join(home, ".env"), "AV_COMMUNITY_TIMEZONE='Asia/Kolkata' # India\nAV_COMMUNITY_ID= # none\n#AV_COMMUNITY_ID=harbor\nMY_AV_COMMUNITY_ID=harbor\n");
    process.env.AV_COMMUNITY_TIMEZONE = "Asia/Kolkata";
    process.env.AV_COMMUNITY_ID = " ";
    expect(indexNetwork(home)).toEqual({ id: null, code: null });
  });
});

describe("a status file that does not say whose box this is", () => {
  test("there and unreadable or malformed: refused with its own code, unless the box was told its network", async () => {
    const path = join(home, "av-events", "install-status.json");
    const i = index();
    mkdirSync(join(home, "av-events"), { recursive: true });
    for (const raw of ["", "{", "[]", "null", '{"community_name":null}', '{"community_name":""}', '{"community_name":"a<b"}', '{"community_name":7}']) {
      writeFileSync(path, raw);
      expect({ raw, got: indexNetwork(home) }).toEqual({ raw, got: { id: null, code: "index_network_community_unknown" } });
      expect(await createIntentDirect(target(i.fetch), LINES[0]!)).toMatchObject({ ok: false, badNetwork: "index_network_community_unknown" });
      expect(indexNetwork(home, false)).toEqual({ id: null, code: null }); // the installer knows, and writes the file afresh
    }
    expect(i.bodies).toEqual([]);
    process.env.AV_INDEX_NETWORK_ID = NETWORK;
    expect(indexNetwork(home)).toEqual({ id: NETWORK, code: null });
    delete process.env.AV_INDEX_NETWORK_ID;
    rmSync(path);
    expect(indexNetwork(home)).toEqual({ id: null, code: null });
    writeFileSync(path, '{"version":1,"agent_name":7}'); // only the community's name is asked about
    expect(indexNetwork(home)).toEqual({ id: null, code: null });
    rmSync(path);
    mkdirSync(path);
    expect(indexNetwork(home)).toEqual({ id: null, code: "index_network_community_unknown" });
  });
});

describe("createIntentDirect", () => {
  test("the default community: the same bytes as before the setting existed", async () => {
    const i = index();
    await createIntentDirect(target(i.fetch), LINES[0]!);
    await createIntentDirect(target(i.fetch), LINES[0]!, "ec000000-b128-4220-86be-c9ef8ccf0cdc");
    expect(i.bodies).toEqual([
      `{"description":"${LINES[0]}","sourceType":"agentvillage"}`,
      `{"description":"${LINES[0]}","sourceType":"agentvillage","sourceId":"ec000000-b128-4220-86be-c9ef8ccf0cdc"}`,
    ]);
  });

  test("a community of its own: every create names its network", async () => {
    own();
    process.env.AV_INDEX_NETWORK_ID = NETWORK;
    const i = index();
    expect(await createIntentDirect(target(i.fetch), LINES[0]!)).toMatchObject({ ok: true });
    expect(await createIntentDirect(target(i.fetch), LINES[0]!, "ec000000-b128-4220-86be-c9ef8ccf0cdc")).toMatchObject({ ok: true });
    expect(i.bodies.map((b) => (JSON.parse(b) as { networkIds?: unknown }).networkIds)).toEqual([[NETWORK], [NETWORK]]);
  });

  test("a community of its own with no usable id: nothing is sent, and the answer says why", async () => {
    own();
    const i = index();
    for (const [value, code] of [[undefined, "index_network_unset"], ["", "index_network_unset"], ...MALFORMED.map((m) => [m, "index_network_invalid"])] as Array<[string | undefined, string]>) {
      if (value === undefined) delete process.env.AV_INDEX_NETWORK_ID;
      else process.env.AV_INDEX_NETWORK_ID = value;
      expect(await createIntentDirect(target(i.fetch), LINES[0]!)).toEqual({ ok: false, status: 0, refusal: null, badNetwork: code as "index_network_unset" });
    }
    expect(i.bodies).toEqual([]);
  });

  test("a network the caller has read is used as it is, code or id, and not read again", async () => {
    own();
    process.env.HERMES_HOME = join(home, "elsewhere");
    const i = index();
    expect(await createIntentDirect({ ...target(i.fetch), network: indexNetwork(home) }, LINES[0]!)).toMatchObject({ badNetwork: "index_network_unset" });
    expect(i.bodies).toEqual([]);
    expect(await createIntentDirect({ ...target(i.fetch), network: { id: NETWORK, code: null } }, LINES[0]!)).toMatchObject({ ok: true });
    expect(i.bodies.map((b) => JSON.parse(b).networkIds)).toEqual([[NETWORK]]);
  });
});

describe("the welcome's first intents", () => {
  test("named with the box's network, on the first welcome and on a --reseed", async () => {
    own();
    process.env.AV_INDEX_NETWORK_ID = NETWORK;
    delete process.env.HERMES_HOME; // the welcome is told its home
    const i = index();
    expect(await welcome(i, ["--draft"])).toMatchObject({ intents_seeded: 2, seed_failed: 0 });
    expect(i.bodies.map((b) => JSON.parse(b))).toEqual(LINES.map((description) => ({ description, sourceType: "agentvillage", networkIds: [NETWORK] })));
  });

  test("no usable id: nothing is created, the trailer carries the code, and the one seed is not spent", async () => {
    own();
    delete process.env.HERMES_HOME;
    for (const [value, code] of [["", "index_network_unset"], ["harbor", "index_network_invalid"]] as const) {
      process.env.AV_INDEX_NETWORK_ID = value;
      const i = index();
      expect(await welcome(i, ["--draft"])).toMatchObject({ intents_seeded: 0, seed_failed: 0, seed_codes: [code] });
      expect(i.bodies).toEqual([]);
      expect(existsSync(join(home, WELCOME_SEED_FILE))).toBe(false);
    }
    // Once the box is told its network, the same seed runs.
    process.env.AV_INDEX_NETWORK_ID = NETWORK;
    const later = index();
    expect(await welcome(later, ["--draft"])).toMatchObject({ intents_seeded: 2 });
    expect(later.bodies).toHaveLength(2);
  });

  test("--reseed and --reseed --dry-run say the code and leave no marker", async () => {
    own();
    mkdirSync(join(home, "memory"), { recursive: true });
    writeFileSync(join(home, WELCOME_SEED_FILE), `${JSON.stringify({ seededAt: "2026-12-01T00:00:00Z", selected: 2, created: 0, failed: 2, done: true })}\n`);
    for (const argv of [[RESEED_FLAG], [RESEED_FLAG, DRY_RUN_FLAG]]) {
      const i = index();
      expect(await welcome(i, argv)).toMatchObject({ intents_seeded: 0, seed_failed: 0, seed_codes: ["index_network_unset"] });
      expect(i.bodies).toEqual([]);
      expect(files()).toEqual([WELCOME_SEED_FILE]);
    }
  });
});

test("the overlay's code makes a create in two places, and both name the network", () => {
  // Every code file that could send one: Index's create path, or a call of its create_intent tool. A new place is red
  // here until it goes through indexNetwork / _index_network.network too.
  const CREATE = /["'`][^"'`\n]*\/api\/intents["'`]|["'`]\/intents["'`]|callIndexTool\([^)]*["'`]create_intent|["'`]name["'`]?\s*:\s*["'`](?:mcp__index__|index_)?create_intent["'`]/;
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (["node_modules", ".git", ".test-deps", "tests", "fixtures", "docs"].includes(name)) continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|tsx|js|cjs|mjs|py|sh)$/.test(name) && CREATE.test(readFileSync(path, "utf8").replace(/^\s*(?:\*|\/\/|#).*$/gm, ""))) hits.push(relative(REPO, path));
    }
  };
  walk(REPO);
  expect(hits.sort()).toEqual(["plugins/av-events/_record_intention.py", "skills/index-network/scripts/index-mcp.ts"]);
  expect(readFileSync(join(REPO, "plugins/av-events/_record_intention.py"), "utf8")).toContain("network_id, code = _index_network.network()");
});
