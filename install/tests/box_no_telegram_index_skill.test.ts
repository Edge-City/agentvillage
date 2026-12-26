/**
 * The Index skill on a box staged without Telegram (`--no-telegram` and no bot token, box_place.ts
 * NO_TELEGRAM_PHRASES): its text and job prompts give no Telegram link, name no Telegram bot, and do not say that
 * accepting an introduction opens a Telegram chat. Where they speak of approving they name the app, with the box's
 * community where a file may hold a name. The jobs made from those prompts still pass the shipped-shape check
 * (post-village-runnable.ts). With Telegram, every file is what it was: the shipped file, or the box's own community's.
 */
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, test } from "bun:test";

import { indexRunnableShapeVerified } from "../../skills/index-network/scripts/post-village-runnable";
import { postVillageKeyForJob } from "../../skills/index-network/scripts/post-village-policy";
import { type BoxNames, NO_TELEGRAM_PHRASES, ownCommunity, ownCommunityPhrases, placePhrases, stagedPhrasesFor } from "../box_place";
import { DIGEST_CRON_SPECS, ensureCronScriptInstalled, expectedCronScriptArg, readCronPromptBody, templateCronSpec } from "../install_index";
import { runnablePins } from "../post_village_runnable_pins";
import { INDEX_SKILL_ENTRY_FILES } from "../skip_index";

const REPO = join(import.meta.dir, "..", "..");
const SKILL = join("skills", "index-network");
const COMMUNITY = "Harbor Commons";
const VARS = ["INDEX_API_KEY", "INDEX_MCP_URL", "AV_CONNECTIONS_URL", "HERMES_HOME", "AV_APP_URL", "EDGEOS_API_KEY",
  "AV_COMMUNITY_FEATURES_OFF", "AV_COMMUNITY_NAME", "AV_AGENT_NAME", "AV_APPROVAL_ENABLED", "AV_RECALL_ENABLED",
  "AV_PROFILE", "AV_MORALMOD_ARM", "AV_SLEEP_MODE", "TELEGRAM_BOT_API_BASE", "AV_ELICIT_ENABLED", "TELEGRAM_BOT_TOKEN",
  "AV_COMMUNITY_TIMEZONE", "HERMES_TIMEZONE"];
const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function installed(flags: string[], { skipIndex = false, dotenv = "" } = {}): string {
  const home = mkdtempSync(join(tmpdir(), "box-no-telegram-index-"));
  temps.push(home);
  const fakeHermes = join(home, "fake-hermes");
  writeFileSync(fakeHermes, "#!/bin/sh\nexit 127\n");
  chmodSync(fakeHermes, 0o755);
  if (dotenv) writeFileSync(join(home, ".env"), dotenv);
  const env: Record<string, string | undefined> = { ...process.env };
  for (const key of VARS) delete env[key];
  const run = Bun.spawnSync({
    cmd: [process.execPath, join(REPO, "install", "install.ts"), "--no-restart", "--skip-crons",
      ...(skipIndex ? ["--skip-index"] : ["--index-api-key", "ix_box_no_telegram_index_test"]), ...flags],
    cwd: REPO, env: { ...env, HOME: home, HERMES_HOME: home, HERMES_BIN: fakeHermes }, stdout: "pipe", stderr: "pipe",
  });
  expect({ code: run.exitCode, stderr: run.stderr.toString() }).toEqual({ code: 0, stderr: run.stderr.toString() });
  return home;
}

const under = (root: string): string[] => (readdirSync(root, { recursive: true, withFileTypes: true }))
  .filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1)).sort();
const shipped = (rel: string): string => readFileSync(join(REPO, SKILL, rel), "utf8");
/** Every Markdown file of the shipped skill: what the agent reads, and the prompts its jobs run. */
const TEXTS = under(join(REPO, SKILL)).filter((rel) => rel.endsWith(".md"));
/** The files with words for a box without Telegram. The other texts name no Telegram as shipped. */
const CHANGED = ["exemplars.md", "prompts/ask-questions.md", "prompts/brief.md", "prompts/negotiation-summary.md",
  "prompts/opportunity-drop.md", "tools.md"];
/** A Telegram link (any of its hosts or its own scheme) or the approvals bot's name, in any file. */
const LINK_OR_BOT = /\b(?:t|telegram)\.me\/|\btg:\/\/|AgentVillageApprovalsBot|approvals? (?:bot|chat)/i;
/** What a text for the agent may not say either: anything of Telegram, or that an accept opens a way to message them. */
const CHANNEL = /telegram|lets you message/i;
const count = (text: string, part: string): number => text.split(part).length - 1;

const COVERED = [...DIGEST_CRON_SPECS, templateCronSpec("brief", "0 9 * * *"), templateCronSpec("digest-preview", "0 9 * * *")]
  .filter((spec) => postVillageKeyForJob(spec.name) && spec.promptFile);
function shapes(home: string, edit: (prompt: string) => string = (prompt) => prompt): Record<string, boolean> {
  return Object.fromEntries(COVERED.map((spec) => {
    ensureCronScriptInstalled(spec, home, join(home, "skills"));
    return [spec.name, indexRunnableShapeVerified(home, {
      name: spec.name, script: expectedCronScriptArg(spec), prompt: edit(readCronPromptBody(spec, join(home, "skills")).trimEnd()),
      no_agent: Boolean(spec.noAgent), failure_deliver: spec.failureDeliver,
    })];
  }));
}
const every = (value: boolean): Record<string, boolean> => Object.fromEntries(COVERED.map((spec) => [spec.name, value]));
const placed = (rel: string, names: BoxNames): string => {
  const phrases = stagedPhrasesFor(join(REPO, SKILL, rel), ownCommunity(names.community));
  return phrases ? placePhrases(shipped(rel), phrases, names) : shipped(rel);
};

test("the table: each Index phrase once in its shipped file, on its line, and apart from the own-community ones", () => {
  const keys = Object.keys(NO_TELEGRAM_PHRASES).filter((key) => key.startsWith(`${SKILL}/`)).map((key) => key.slice(SKILL.length + 1));
  expect(keys.sort()).toEqual(CHANGED);
  for (const rel of TEXTS) {
    const text = shipped(rel);
    const span = (p: { today: string; line: number }): { from: number; to: number } => {
      expect({ rel, line: p.line, count: count(text, p.today) }).toEqual({ rel, line: p.line, count: 1 });
      const from = text.indexOf(p.today);
      expect({ rel, today: p.today, line: text.slice(0, from).split("\n").length }).toEqual({ rel, today: p.today, line: p.line });
      return { from, to: from + p.today.length };
    };
    // Both tables are placed in one pass: two phrases that overlapped would leave one of them unplaced.
    const spans = [...(NO_TELEGRAM_PHRASES[`${SKILL}/${rel}`] ?? []), ...(ownCommunityPhrases()[`${SKILL}/${rel}`] ?? [])].map(span)
      .sort((a, b) => a.from - b.from);
    for (let i = 1; i < spans.length; i++) expect({ rel, apart: spans[i]!.from >= spans[i - 1]!.to }).toEqual({ rel, apart: true });
    // As shipped, the changed files say what such a box must not be told, and only those.
    expect({ rel, says: LINK_OR_BOT.test(text) || CHANNEL.test(text) }).toEqual({ rel, says: CHANGED.includes(rel) });
  }
});

for (const [label, flags, app] of [
  ["the default community", [], "Agent Village"],
  ["the default's own name", ["--community-name=Agent Village", "--agent-name=Kai"], "Agent Village"],
  ["another community", [`--community-name=${COMMUNITY}`], COMMUNITY],
] as const) {
  for (const skipIndex of [false, true]) {
    test(`no Telegram, ${label}${skipIndex ? " (--skip-index)" : ""}: no link, no bot, no Telegram chat; the app is named`, () => {
      const home = installed(["--no-telegram", ...flags], { skipIndex });
      for (const rel of under(join(home, SKILL)).filter((f) => !f.includes("/tests/"))) {
        const text = readFileSync(join(home, SKILL, rel), "utf8");
        expect({ rel, link: LINK_OR_BOT.exec(text)?.[0] ?? null }).toEqual({ rel, link: null });
        if (rel.endsWith(".md")) expect({ rel, channel: CHANNEL.exec(text)?.[0] ?? null }).toEqual({ rel, channel: null });
      }
      expect(existsSync(join(home, SKILL, "SKILL.md"))).toBe(!(skipIndex && INDEX_SKILL_ENTRY_FILES.includes("index-network/SKILL.md")));
      const tools = readFileSync(join(home, SKILL, "tools.md"), "utf8");
      expect(tools).toContain("When the tool says the intention is waiting on the resident's approval card,\n"
        + `say in that message that they can answer it in the ${app} app.\n\n- **New signal**`);
      expect(tools).toContain(`- For an approval-card waiting message, give no link: say in words that they can answer it in the ${app} app.\n- Send a signed`);
      expect(readFileSync(join(home, SKILL, "prompts", "brief.md"), "utf8")).toContain(
        "   After that count line, say in a few words that they can answer in the app.\n6. One line:");
      expect(shapes(home)).toEqual(every(true));
      expect(shapes(home, (prompt) => `${prompt} And more.`)).toEqual(every(false));
    }, 120_000);
  }
}

test("no Telegram: an accept still needs the resident's yes, and the agent says only what the tool's result says", () => {
  const tools = placed("tools.md", { community: null, agent: null, noTelegram: true });
  expect(tools).toContain("Agreement between agents is not their approval. Accept (`accept_opportunity`, or `index_update_opportunity` "
    + "with an accept) only on the resident's explicit yes to that person in this conversation, and in that reply say only what the "
    + "tool's result says happened. Without that yes, give the message link instead.");
  expect(tools).toContain("where one tap accepts the introduction: say so in one sentence before the list, never as a look or a preview.");
  expect(tools).toContain("Never build an accept link, an `/o/<id>?action=accept` path or a chat link yourself");
  // The sections either side of one left out meet.
  expect(tools).toContain("otherwise acknowledge briefly and continue. Do not expose contact details, route a public post, or speak as the user "
    + "without explicit consent for that action.\n\n## Pages the user shares\n");
  expect(tools).toContain("- **WhatsApp:** no headers — **bold** or CAPS.\n\n## What the app knows about them\n");
  expect(tools).toContain("or standalone link-label paragraphs.\n\n- Link a person's name");
});

test("with Telegram, each file is the one the box got before: no flag, or the flag on a box that holds a bot token", () => {
  const token = "TELEGRAM_BOT_TOKEN=placeholder-token\n";
  for (const [flags, names] of [
    [[], { community: null, agent: null }],
    [["--community-name=Agent Village"], { community: "Agent Village", agent: null }],
    [[`--community-name=${COMMUNITY}`], { community: COMMUNITY, agent: null }],
  ] as [string[], BoxNames][]) {
    // What the box's community alone makes of each shipped file, with no word of the no-Telegram table.
    const before = (rel: string): string => ownCommunity(names.community)
      ? placePhrases(shipped(rel), ownCommunityPhrases()[`${SKILL}/${rel}`]!, names) : shipped(rel);
    for (const home of [installed(flags), installed(["--no-telegram", ...flags], { dotenv: token })]) {
      for (const rel of TEXTS) {
        expect({ flags, rel, same: readFileSync(join(home, SKILL, rel), "utf8") === before(rel) }).toEqual({ flags, rel, same: true });
      }
      expect(shapes(home)).toEqual(every(true));
    }
  }
}, 180_000);

test("the pins: four reviewed texts of each prompt, one for every such box whatever its community is called", () => {
  const pins = JSON.parse(shipped("scripts/post-village-runnable-pins.json")) as { jobs: Record<string, Record<string, unknown>> };
  expect(pins as unknown).toEqual(JSON.parse(JSON.stringify(runnablePins())));
  const brief = pins.jobs["Edge — daily digest"]!;
  const digests = [brief.promptSha256, brief.ownCommunityPromptSha256, brief.noTelegramPromptSha256, brief.ownCommunityNoTelegramPromptSha256];
  expect(new Set(digests).size).toBe(4);
  for (const digest of digests) expect(digest).toMatch(/^[0-9a-f]{64}$/);
  for (const rel of TEXTS.filter((r) => r.startsWith("prompts/"))) {
    for (const community of ["O'Neil & Co.", "海辺工業大学", "9 Harbor"]) {
      expect(placed(rel, { community, agent: null, noTelegram: true })).toBe(placed(rel, { community: COMMUNITY, agent: null, noTelegram: true }));
    }
  }
});

/**
 * The scripts keep their bytes (the covered ones are pinned). With comments taken out, these are all that still name
 * Telegram, none of it words for a resident on such a box: the welcome leaves its one sentence out by the install's
 * mark, in English (welcome-telegram.test.ts) and in Japanese (welcome-language.test.ts), the rest are word lists, markers of where an item came from and a request header.
 */
test("no script of the skill has another Telegram sentence to print", () => {
  const named: Record<string, number> = {};
  for (const rel of under(join(REPO, SKILL, "scripts")).filter((f) => f.endsWith(".ts") && !f.startsWith("tests/"))) {
    const code = new Bun.Transpiler({ loader: "ts", minifyWhitespace: false }).transformSync(readFileSync(join(REPO, SKILL, "scripts", rel), "utf8"));
    const strings = code.match(/"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`|\/(?:[^/\\\n]|\\.)+\/[a-z]*/g) ?? [];
    const hits = strings.filter((s) => /telegram/i.test(s)).length;
    if (hits) named[rel] = hits;
  }
  expect(Object.keys(named).sort()).toEqual(["context-tags.ts", "index-mcp.ts", "proactive-text.ts", "question-guard.ts", "question-vocab.ts", "welcome-words.ts", "welcome.ts"]);
});
