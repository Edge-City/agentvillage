/**
 * The two readers of the box's names give the same answers: the TypeScript one (box-community.ts `nameProblem`,
 * `recordedNames`) and the Python one the plugins use (plugins/av-events/_box_names.py `name_problem`,
 * `recorded_names`). One vector list, both readers, every answer compared: the names the check takes and refuses (with
 * its reason), and status files whole or broken.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, expect, test } from "bun:test";

import {
  INSTALL_STATUS_FILE, nameProblem, OWN_COMMUNITY_PLATFORM_NAME, platformName, platformWords, recordedNames,
} from "../../skills/agent-profile/scripts/box-community";

const REPO = join(import.meta.dir, "..", "..");
const READER = join(REPO, "plugins", "av-events", "_box_names.py");
const work = mkdtempSync(join(tmpdir(), "box-names-python-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

/** Names: the box_names.test.ts lists, vectors like its parity list, and the edges where the two languages differ. */
const NAMES: unknown[] = [
  "Harbor Commons", "Kai", "海辺の村 みなと", "Ōtautahi", "Café Société", "Saint-Élie", "O'Brien’s Place", "No. 9 Village",
  "Ivy·Hall", "Arts & Letters", "मुंबई", "Ελλάδα", "a", "x".repeat(60), "二〇二七", "Ⅻ Hall", "②",
  "Example Community", "海辺工業大学", "〇〇大学", "ⅣLab", "①班", "O'Neil & Co.",
  "A・B", "-x", "--wipe-user", ".x", " x", "a  b", "a/b", "a`b", "", "x".repeat(61), "海".repeat(61), "𠀀".repeat(60),
  "𠀀".repeat(61), "Harbor*Commons", "Harbor\nCommons", "Harbor\u0000Commons", "Harbor😀Commons", "Harbor Commons",
  " x", "x ", "﻿x", "x﻿", "\u0085x", "x\u001c", " x", "　x", "\tx", "x\n", "   ",
  "'Harbor", "’Harbor", "·Harbor", "&Harbor", "́Harbor", "école", "٣ Palms", "Harbor​Commons",
  "Harbor\ud800", "\udc00x", 7, null, true, ["Kai"], { name: "Kai" },
];

/** Status files: [label, the file's bytes (null: no file)]. */
const FILES: [string, Buffer | null][] = [
  ["missing", null],
  ["both", Buffer.from(JSON.stringify({ version: 1, community_name: "Harbor Commons", agent_name: "Kai" }))],
  ["community only", Buffer.from(JSON.stringify({ community_name: "海辺工業大学" }))],
  ["agent only", Buffer.from(JSON.stringify({ agent_name: "カイ" }))],
  ["none", Buffer.from(JSON.stringify({ version: 1, cron_failed: [] }))],
  ["outer space", Buffer.from(JSON.stringify({ community_name: " Harbor Commons", agent_name: "Kai " }))],
  ["wrong types", Buffer.from(JSON.stringify({ community_name: 7, agent_name: ["Kai"] }))],
  ["refused", Buffer.from(JSON.stringify({ community_name: "a/b", agent_name: "-x" }))],
  ["too long", Buffer.from(JSON.stringify({ community_name: "x".repeat(61), agent_name: "x".repeat(60) }))],
  ["array", Buffer.from(JSON.stringify([{ community_name: "Harbor Commons" }]))],
  ["string", Buffer.from(JSON.stringify("Harbor Commons"))],
  ["null", Buffer.from("null")],
  ["broken", Buffer.from("{\"community_name\": \"Harbor Commons\"")],
  ["empty", Buffer.from("")],
  ["NaN elsewhere", Buffer.from("{\"community_name\": \"Harbor Commons\", \"x\": NaN}")],
  ["Infinity elsewhere", Buffer.from("{\"community_name\": \"Harbor Commons\", \"x\": -Infinity}")],
  ["BOM", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify({ community_name: "Harbor Commons" }))])],
  ["bad UTF-8 elsewhere", Buffer.concat([Buffer.from("{\"x\": \""), Buffer.from([0xff, 0xfe]), Buffer.from("\", \"agent_name\": \"Kai\"}")])],
  ["bad UTF-8 in the name", Buffer.concat([Buffer.from("{\"agent_name\": \"K"), Buffer.from([0xc3]), Buffer.from("i\"}")])],
  ["escaped surrogate pair", Buffer.from("{\"community_name\": \"\\ud840\\udc00 Hall\"}")],
  ["lone surrogate", Buffer.from("{\"community_name\": \"\\ud800 Hall\"}")],
  ["duplicate keys", Buffer.from("{\"community_name\": \"a/b\", \"community_name\": \"Harbor Commons\"}")],
  ["control character", Buffer.from("{\"community_name\": \"Harbor\tCommons\"}")],
  ["trailing comma", Buffer.from("{\"community_name\": \"Harbor Commons\",}")],
  ["big number", Buffer.from("{\"community_name\": \"Harbor Commons\", \"n\": 1e400}")],
];

/** Sentences for the platform's words: both spellings, and names that only start like it. */
const TEXTS = [
  "Sign in to Agent Village again.", "# AgentVillage memory signal gate", "the user's agent in Agent Village: Agent Village",
  "https://t.me/AgentVillageApprovalsBot", "an Agent Villager", "agent village", "Agent  Village", "Agent Village's app", "",
];

const RUNNER = `
import importlib.util, json, os, sys
spec = importlib.util.spec_from_file_location("box_names_parity", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
data = json.load(open(sys.argv[2], encoding="utf-8"))
out = {"names": [m.name_problem(n) for n in data["names"]],
       "files": [list(m.recorded_names(h)) for h in data["homes"]],
       "community": [m.community_name(h) for h in data["homes"]],
       "agent": [m.default_agent_name(h) for h in data["homes"]],
       "platform": [m.platform_name(h) for h in data["homes"]],
       "words": [[m.platform_words(t, h) for t in data["texts"]] for h in data["homes"]]}
open(sys.argv[3], "w", encoding="utf-8").write(json.dumps(out, ensure_ascii=True))
`;

test("the Python reader answers every vector as the TypeScript reader does", () => {
  const homes = FILES.map(([label, bytes], i) => {
    const home = join(work, `home-${i}`);
    mkdirSync(join(home, "av-events"), { recursive: true });
    if (bytes !== null) writeFileSync(join(home, INSTALL_STATUS_FILE), bytes);
    return { label, home };
  });
  writeFileSync(join(work, "in.json"), JSON.stringify({ names: NAMES, texts: TEXTS, homes: homes.map((h) => h.home) }));
  const run = Bun.spawnSync(["python3", "-I", "-c", RUNNER, READER, join(work, "in.json"), join(work, "out.json")], { stdout: "pipe", stderr: "pipe" });
  expect({ code: run.exitCode, stderr: run.stderr.toString() }).toEqual({ code: 0, stderr: "" });
  const py = JSON.parse(readFileSync(join(work, "out.json"), "utf8")) as {
    names: (string | null)[]; files: [string | null, string | null][]; community: string[]; agent: string[];
    platform: string[]; words: string[][];
  };
  NAMES.forEach((name, i) => expect({ name, python: py.names[i] }).toEqual({ name, python: nameProblem(name) }));
  homes.forEach(({ label, home }, i) => {
    const ts = recordedNames(home);
    expect({ label, python: py.files[i] }).toEqual({ label, python: [ts.community, ts.agent] });
    expect({ label, python: py.community[i] }).toEqual({ label, python: ts.community ?? "Agent Village" });
    expect({ label, python: py.agent[i] }).toEqual({ label, python: ts.agent ?? "Edge" });
    const platform = ts.community === null ? "Agent Village" : "Convene";
    expect({ label, python: py.platform[i], ts: platformName(home) }).toEqual({ label, python: platform, ts: platform });
    expect({ label, python: py.words[i] }).toEqual({ label, python: TEXTS.map((text) => platformWords(text, platform)) });
  });
  expect(TEXTS.map((text) => platformWords(text, "Agent Village"))).toEqual(TEXTS);
  expect(TEXTS.map((text) => platformWords(text, OWN_COMMUNITY_PLATFORM_NAME))).toEqual([
    "Sign in to Convene again.", "# Convene memory signal gate", "the user's agent in Convene: Convene",
    "https://t.me/AgentVillageApprovalsBot", "an Agent Villager", "agent village", "Agent  Village", "Convene's app", "",
  ]);
  // The vectors exercise both outcomes, not only the defaults.
  expect(py.files.filter(([c, a]) => c !== null || a !== null).length).toBeGreaterThanOrEqual(5);
  expect(py.names.filter((p) => p === null).length).toBeGreaterThanOrEqual(20);
  expect(new Set(py.names.filter((p) => p !== null))).toEqual(new Set(["not_text", "outer_space", "empty", "too_long", "first_character", "character", "double_space"]));
});

test("the Python reader's defaults and file are the TypeScript reader's", () => {
  const text = readFileSync(READER, "utf8");
  expect(text).toContain('DEFAULT_COMMUNITY_NAME = "Agent Village"');
  expect(text).toContain('DEFAULT_AGENT_NAME = "Edge"');
  expect(text).toContain('DEFAULT_PLATFORM_NAME = "Agent Village"');
  expect(text).toContain('OWN_COMMUNITY_PLATFORM_NAME = "Convene"');
  expect(text).toContain('INSTALL_STATUS_FILE = os.path.join("av-events", "install-status.json")');
  expect(text).toContain("NAME_MAX = 60");
  expect(INSTALL_STATUS_FILE).toBe(join("av-events", "install-status.json"));
});
