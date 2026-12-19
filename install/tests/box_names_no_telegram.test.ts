/**
 * A box staged without Telegram (box_place.ts): the installer is given `--no-telegram` and the box holds no bot token
 * (noTelegramStaging, through box-community.ts telegramOffered). Then the staged record-intention skill and, with the
 * approval gate, the approval skill leave out each place that gives the approvals bot's Telegram link or names the
 * approval bot on Telegram (NO_TELEGRAM_PHRASES): words removed, none added (the Index skill's files, whose words are
 * also said of the app instead: box_no_telegram_index_skill.test.ts). Without the flag, or with a token, every staged
 * file is the shipped file byte for byte. Gold Stars' skill is not touched: the mini-app manifest pins its bytes.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { afterEach, expect, test } from "bun:test";

import {
  type BoxNames, copyPlaced, NO_NAMES, NO_TELEGRAM_FLAG, NO_TELEGRAM_IGNORED_LINE, NO_TELEGRAM_PHRASES, noTelegramStaging, placePhrases,
  STAGED_PHRASES, stagedPhrasesFor,
} from "../box_place";
import { copyRendered } from "../app_url";
import { copyPluginTree } from "../plugin_copy";

const REPO = join(import.meta.dir, "..", "..");
const NO_TELEGRAM: BoxNames = { community: null, agent: null, noTelegram: true };
const LINK = "`Open approvals chat: https://t.me/AgentVillageApprovalsBot`";
const RECORD = "skills/record-intention/SKILL.md";
const APPROVAL = "skills/approval/SKILL.md";
const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

const shipped = (key: string): string => readFileSync(join(REPO, key), "utf8");
const count = (text: string, part: string): number => text.split(part).length - 1;
const INDEX = Object.keys(NO_TELEGRAM_PHRASES).filter((key) => key.startsWith("skills/index-network/"));
const entries = () => Object.entries(NO_TELEGRAM_PHRASES).filter(([key]) => !INDEX.includes(key));

/** `short` is `long` with characters left out and none added or reordered. */
function isDeletionOf(short: string, long: string): boolean {
  let i = 0;
  for (const c of long) if (i < short.length && short[i] === c) i++;
  return i === short.length && short.length < long.length;
}

// ---- The table ----------------------------------------------------------------------------------------------------

test("each phrase occurs exactly once in its shipped file, starts on its line, and is only ever shortened", () => {
  expect(entries().map(([key]) => key).sort()).toEqual([APPROVAL, RECORD]);
  let phrases = 0;
  for (const [key, list] of entries()) {
    const text = shipped(key);
    for (const p of list) {
      phrases++;
      expect({ key, line: p.line, count: count(text, p.today) }).toEqual({ key, line: p.line, count: 1 });
      const at = text.indexOf(p.today);
      expect({ key, phrase: p.today, line: text.slice(0, at).split("\n").length }).toEqual({ key, phrase: p.today, line: p.line });
      const placed = p.placed("Harbor Commons", "Kai");
      expect({ key, line: p.line, uses: p.uses, deletion: isDeletionOf(placed, p.today) }).toEqual({ key, line: p.line, uses: "no-telegram", deletion: true });
      expect(placed).toBe(p.placed("Agent Village", "Edge"));
    }
  }
  expect(phrases).toBe(9);
  // Not in either table: Gold Stars (its bytes are the mini-app manifest's pin, which the mini-app install checks).
  expect(Object.keys(STAGED_PHRASES)).not.toContain("skills/gold-stars/SKILL.md");
  expect(Object.keys(NO_TELEGRAM_PHRASES)).not.toContain("skills/gold-stars/SKILL.md");
  const manifest = JSON.parse(shipped("mini-apps/gold-stars/manifest.json")) as { skills: { path: string; sha256: string }[] };
  const pin = manifest.skills.find((s) => s.path === "skills/gold-stars/SKILL.md")!.sha256;
  expect(createHash("sha256").update(readFileSync(join(REPO, "skills/gold-stars/SKILL.md"))).digest("hex")).toBe(pin);
});

test("the lookup joins the two tables: these files have no name phrases, SOUL.md has no Telegram phrase", () => {
  expect(stagedPhrasesFor(join(REPO, RECORD))).toBe(NO_TELEGRAM_PHRASES[RECORD]);
  expect(stagedPhrasesFor(join(REPO, APPROVAL))).toBe(NO_TELEGRAM_PHRASES[APPROVAL]);
  expect(stagedPhrasesFor(join(REPO, "workspace", "SOUL.md"))).toBe(STAGED_PHRASES["workspace/SOUL.md"]);
  expect(stagedPhrasesFor(join(REPO, "skills", "gold-stars", "SKILL.md"))).toBeUndefined();
});

// ---- Placing -------------------------------------------------------------------------------------------------------

test("no names, or names without --no-telegram: both files are their shipped text", () => {
  for (const [key, list] of entries()) {
    expect(placePhrases(shipped(key), list, NO_NAMES)).toBe(shipped(key));
    expect(placePhrases(shipped(key), list, { community: "Harbor Commons", agent: "Kai" })).toBe(shipped(key));
    expect(placePhrases(shipped(key), list, { community: null, agent: null, noTelegram: false })).toBe(shipped(key));
  }
});

test("no Telegram: each phrase cut, nothing else in the file changed, no link left", () => {
  for (const [key, list] of entries()) {
    const before = shipped(key);
    const after = placePhrases(before, list, NO_TELEGRAM);
    let expected = before;
    for (const p of list) expected = expected.replace(p.today, p.placed("", ""));
    expect({ key, after }).toEqual({ key, after: expected });
    expect({ key, links: count(after, "t.me/"), deletion: isDeletionOf(after, before) }).toEqual({ key, links: 0, deletion: true });
  }
  // Names given too: the same cut (no name phrase in these files).
  expect(placePhrases(shipped(RECORD), NO_TELEGRAM_PHRASES[RECORD]!, { community: "Harbor Commons", agent: "Kai", noTelegram: true }))
    .toBe(placePhrases(shipped(RECORD), NO_TELEGRAM_PHRASES[RECORD]!, NO_TELEGRAM));
});

test("the record-intention skill without Telegram: the navigation section is gone and the sections either side meet", () => {
  const after = placePhrases(shipped(RECORD), NO_TELEGRAM_PHRASES[RECORD]!, NO_TELEGRAM);
  expect(after).not.toContain("## Approval chat navigation");
  expect(after).not.toContain(LINK);
  expect(after).toContain("withdraw it and capture their words with `source=message`.\n\n## Ambient intentions are held\n");
});

test("the approval skill without Telegram: the changed paragraphs, exactly", () => {
  const after = placePhrases(shipped(APPROVAL), NO_TELEGRAM_PHRASES[APPROVAL]!, NO_TELEGRAM);
  expect(after).not.toContain("t.me");
  expect(after).not.toContain("Telegram");
  for (const paragraph of [
    "approval log, and reading or changing the resident's credentials. If the\nresident has made a kind of call wait for them, it waits for their tap. If the gate cannot be reached, or cannot be verified\n(`av-approval: gate unverified (...)`), gated calls are blocked.\n",
    "## When a call is waiting for the resident\n\nOn the starting policy no tool call waits. If the resident has made a kind of\n",
    "  short sentence, that their approval request lapsed and that they can ask\n  you again.\n- **Gate unreachable**",
    "- Never send a grant- or request-specific link to approve something. Approvals\n  arrive by themselves.\n\n## Sharing a digest",
    "  village services. Show them the exact words first. The tool asks them; it is shared only when they approve it. When they\n  ask you to stop sharing it, call it with `action=revoke`.\n",
    "  the answer you believe the resident would give with `action=vote`. It is\n  cast only when they approve it. A question takes one answer.\n\nA yes you read in chat is not an approval.",
  ]) expect({ paragraph, there: after.includes(paragraph) }).toEqual({ paragraph, there: true });
  // No approval bot is named anywhere in the file: the sharing section's opening says "the same approval".
  expect(count(after, "approval bot")).toBe(0);
  expect(after).toContain("with `tool_search` and called through `tool_call`), these go through the same\napproval; otherwise ignore this section.");
});

// ---- Copying --------------------------------------------------------------------------------------------------------

function files(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) walk(path);
      else out.push(relative(root, path));
    }
  };
  walk(root);
  return out.sort();
}

test("copyPlaced: no Telegram cut only when asked; the file keeps its mode; any other file as before", () => {
  const dir = temp("box-no-telegram-copy-");
  const record = join(REPO, RECORD);
  copyPlaced(record, join(dir, "a.md"), null, NO_NAMES);
  copyPlaced(record, join(dir, "b.md"), null, { community: "Harbor Commons", agent: "Kai" });
  copyRendered(record, join(dir, "c.md"), null);
  for (const f of ["a.md", "b.md", "c.md"]) expect({ f, same: readFileSync(join(dir, f)).equals(readFileSync(record)) }).toEqual({ f, same: true });
  copyPlaced(record, join(dir, "d.md"), null, NO_TELEGRAM);
  expect(readFileSync(join(dir, "d.md"), "utf8")).toBe(placePhrases(shipped(RECORD), NO_TELEGRAM_PHRASES[RECORD]!, NO_TELEGRAM));
  expect(statSync(join(dir, "d.md")).mode & 0o7777).toBe(statSync(record).mode & 0o7777);
  const soul = join(REPO, "workspace", "SOUL.md");
  copyPlaced(soul, join(dir, "e.md"), null, NO_TELEGRAM);
  expect(readFileSync(join(dir, "e.md")).equals(readFileSync(soul))).toBe(true);
});

test("copyPluginTree (the approval skill's staging): no names is today's tree byte for byte; no Telegram changes SKILL.md only", () => {
  const source = join(REPO, "skills", "approval");
  const today = temp("box-no-telegram-tree-a-");
  const plain = temp("box-no-telegram-tree-b-");
  const cut = temp("box-no-telegram-tree-c-");
  copyPluginTree(source, today, null);
  copyPluginTree(source, plain, null, NO_NAMES);
  copyPluginTree(source, cut, null, NO_TELEGRAM);
  expect(files(plain)).toEqual(files(today));
  expect(files(cut)).toEqual(files(today));
  for (const f of files(today)) {
    expect({ f, plain: readFileSync(join(plain, f)).equals(readFileSync(join(source, f))) }).toEqual({ f, plain: true });
    expect({ f, today: readFileSync(join(today, f)).equals(readFileSync(join(source, f))) }).toEqual({ f, today: true });
    const same = readFileSync(join(cut, f)).equals(readFileSync(join(source, f)));
    expect({ f, same }).toEqual({ f, same: f !== "SKILL.md" });
  }
  expect(readFileSync(join(cut, "SKILL.md"), "utf8")).toBe(placePhrases(shipped(APPROVAL), NO_TELEGRAM_PHRASES[APPROVAL]!, NO_TELEGRAM));
});

// ---- The install-time signal ----------------------------------------------------------------------------------------

test("noTelegramStaging: only the flag AND no token; no flag reads nothing; a token wins, with one line", () => {
  const home = temp("box-no-telegram-signal-");
  const lines: string[] = [];
  const log = (line: string) => lines.push(line);
  const argv = (...flags: string[]) => ["bun", "install/install.ts", "--no-restart", ...flags];
  const touched: string[] = [];
  const watching = new Proxy({} as Record<string, string | undefined>, { get: (_t, name) => { touched.push(String(name)); return undefined; } });
  expect(noTelegramStaging(home, argv("--skip-index"), watching, log)).toBe(false);
  expect({ touched, lines }).toEqual({ touched: [], lines: [] });
  expect(noTelegramStaging(home, argv(NO_TELEGRAM_FLAG), {}, log)).toBe(true);
  expect(lines).toEqual([]);
  expect(noTelegramStaging(home, argv(NO_TELEGRAM_FLAG), { TELEGRAM_BOT_TOKEN: "placeholder-token" }, log)).toBe(false);
  writeFileSync(join(home, ".env"), "TELEGRAM_BOT_TOKEN=placeholder-token\n");
  expect(noTelegramStaging(home, argv(NO_TELEGRAM_FLAG), {}, log)).toBe(false);
  expect(lines).toEqual([NO_TELEGRAM_IGNORED_LINE, NO_TELEGRAM_IGNORED_LINE]);
  expect(lines.join("\n")).not.toContain("placeholder-token");
  // A token .env cannot be read as UTF-8: unsure is Telegram.
  writeFileSync(join(home, ".env"), Buffer.from([0xff]));
  expect(noTelegramStaging(home, argv(NO_TELEGRAM_FLAG), {}, log)).toBe(false);
  // Blank: no token.
  writeFileSync(join(home, ".env"), "TELEGRAM_BOT_TOKEN=\n");
  expect(noTelegramStaging(home, argv(NO_TELEGRAM_FLAG), {}, () => {})).toBe(true);
  expect(NO_TELEGRAM_FLAG).toBe("--no-telegram");
});

// ---- Through the installer -----------------------------------------------------------------------------------------

const VARS = ["INDEX_API_KEY", "INDEX_MCP_URL", "AV_CONNECTIONS_URL", "AV_APP_URL", "EDGEOS_API_KEY", "AV_COMMUNITY_FEATURES_OFF",
  "AV_APPROVAL_ENABLED", "AV_RECALL_ENABLED", "AV_PROFILE", "AV_MORALMOD_ARM", "AV_SLEEP_MODE", "TELEGRAM_BOT_API_BASE", "AV_ELICIT_ENABLED",
  "TELEGRAM_BOT_TOKEN"];

function install(home: string, flags: string[]): { code: number | null; stdout: string } {
  const fakeHermes = join(home, "fake-hermes");
  if (!existsSync(fakeHermes)) {
    mkdirSync(home, { recursive: true });
    writeFileSync(fakeHermes, "#!/bin/sh\nexit 127\n");
    chmodSync(fakeHermes, 0o755);
  }
  const env: Record<string, string | undefined> = { ...process.env };
  for (const key of VARS) delete env[key];
  Object.assign(env, { HOME: home, HERMES_HOME: home, HERMES_BIN: fakeHermes });
  const run = Bun.spawnSync({
    cmd: [process.execPath, join(REPO, "install", "install.ts"), "--no-restart", "--skip-crons", "--skip-index", ...flags],
    cwd: REPO, env, stdout: "pipe", stderr: "pipe",
  });
  return { code: run.exitCode, stdout: run.stdout.toString() };
}

const status = (home: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(home, "av-events", "install-status.json"), "utf8")) as Record<string, unknown>;

/** Every staged file but the ones that name the home or the run (config.yaml, .env, the status file, the fake Hermes). */
function staged(home: string): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  for (const f of files(home)) {
    if (f === "fake-hermes" || f === "config.yaml" || f === ".env" || f.startsWith("av-events/") || f.endsWith(".log")) continue;
    out.set(f, readFileSync(join(home, f)));
  }
  return out;
}

function differing(a: Map<string, Buffer>, b: Map<string, Buffer>): string[] {
  const keys = [...new Set([...a.keys(), ...b.keys()])].sort();
  return keys.filter((k) => !a.get(k) || !b.get(k) || !a.get(k)!.equals(b.get(k)!));
}

test("the installer: no flag is today's tree; --no-telegram and no token changes record-intention and the Index skill only; a token is today's tree", () => {
  const plain = temp("box-no-telegram-plain-");
  const cut = temp("box-no-telegram-cut-");
  const token = temp("box-no-telegram-token-");
  mkdirSync(token, { recursive: true });
  writeFileSync(join(token, ".env"), "TELEGRAM_BOT_TOKEN=placeholder-token\n");
  const a = install(plain, []);
  const b = install(cut, [NO_TELEGRAM_FLAG]);
  const c = install(token, [NO_TELEGRAM_FLAG]);
  expect([a.code, b.code, c.code]).toEqual([0, 0, 0]);
  // No flag: the record-intention skill as shipped, nothing recorded, no line.
  expect(readFileSync(join(plain, RECORD)).equals(readFileSync(join(REPO, RECORD)))).toBe(true);
  expect(status(plain)).not.toHaveProperty("no_telegram");
  expect(a.stdout).not.toContain("no_telegram");
  // The flag and no token: only record-intention and the Index skill differ (the approval skill is not staged without the gate).
  const plainTree = staged(plain);
  const cutTree = staged(cut);
  expect(INDEX.length).toBe(6);
  expect(differing(plainTree, cutTree)).toEqual([...INDEX, RECORD].sort());
  expect(readFileSync(join(cut, RECORD), "utf8")).toBe(placePhrases(shipped(RECORD), NO_TELEGRAM_PHRASES[RECORD]!, NO_TELEGRAM));
  expect(status(cut).no_telegram).toBe(true);
  expect(b.stdout).not.toContain(NO_TELEGRAM_IGNORED_LINE);
  // The flag and a token: today's tree, the line, nothing recorded.
  const tokenTree = staged(token);
  expect(differing(plainTree, tokenTree)).toEqual([]);
  expect(c.stdout).toContain(NO_TELEGRAM_IGNORED_LINE);
  expect(c.stdout).not.toContain("placeholder-token");
  expect(status(token)).not.toHaveProperty("no_telegram");
  // A re-install without the flag puts today's bytes back and drops the mark.
  expect(install(cut, []).code).toBe(0);
  expect(readFileSync(join(cut, RECORD)).equals(readFileSync(join(REPO, RECORD)))).toBe(true);
  expect(status(cut)).not.toHaveProperty("no_telegram");
}, 180_000);
