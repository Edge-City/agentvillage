/**
 * Where a box lives, for the staged workspace AGENTS.md: the community's name (`--community-name`), the agent's
 * default name (`--agent-name`), and whether the community has no EdgeOS features (`AV_COMMUNITY_FEATURES_OFF=1` with
 * no EdgeOS key: no Mosaic line). The welcome gate's script reads the same three from the box
 * (skills/agent-profile/scripts/box-community.ts); the installer records the names for it in
 * `av-events/install-status.json` (install_status.ts recordBoxNamesStatus).
 *
 * A community name other than the default's (ownCommunity) also stages the template workspace/community/context.md in
 * place of the default community's context, and not that community's own skill (ownCommunityPhrases,
 * install/paths.ts DEFAULT_COMMUNITY_SKILLS). On such a box the platform is called by its own name too, "Convene"
 * (box-community.ts platformName), where a skill or a job prompt means the platform and not the community
 * (PLATFORM_PHRASES). The default community's boxes keep every shipped word.
 *
 * Each flag is optional and independent. Absent: today's words. The supported form is one argument,
 * `--community-name=<value>` (the split form `--community-name <value>` is read too, as every flag of this installer
 * is). A value the check refuses (box-community.ts nameProblem: a value starting with `-` among them, in either form)
 * stops the install before anything is staged.
 */
import { chmodSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { type AppUrl, copyRendered, renderAppUrlText } from "./app_url";
import { readFlag } from "./args";
import { type LeftOut, leftOutPhrases } from "./community_skills";
import {
  DEFAULT_AGENT_NAME, DEFAULT_COMMUNITY_NAME, type NameProblem, nameProblem, OWN_COMMUNITY_PLATFORM_NAME, platformWords, telegramOffered, trimName,
} from "../skills/agent-profile/scripts/box-community";
import { JAPANESE_LABELS, japaneseLabelLine, labelLine } from "../skills/index-network/scripts/message-labels";

export const COMMUNITY_NAME_FLAG = "--community-name";
export const AGENT_NAME_FLAG = "--agent-name";

export interface BoxNames {
  /** The community's name when the flag was given, else null (today's "Agent Village"). */
  community: string | null;
  /** The agent's default name when the flag was given, else null (today's "Edge"). */
  agent: string | null;
  /**
   * Staging only: true when the install was told the box offers no Telegram (NO_TELEGRAM_FLAG) and the box holds no
   * bot token (noTelegramStaging). Absent or false: today's words.
   */
  noTelegram?: boolean;
  /**
   * Staging only: the Index network of a box's own community (skills/index-network/scripts/index-mcp.ts indexNetwork),
   * for the Index skill's words. Absent: the box was not told it.
   */
  indexNetwork?: string;
  /**
   * Staging only: the shared skills a box's own community does without (community_skills.ts skillsNotHere, and the Index
   * skill with `--skip-index`), whose words the standing instructions leave out. Absent: none.
   */
  leftOut?: readonly LeftOut[];
}

export class BoxNameInvalid extends Error {
  constructor(readonly field: "community_name" | "agent_name", readonly problem: NameProblem) {
    super(`${field} is not a name a box may be given (${problem}): 1 to 60 characters, a letter or number first, then `
      + "letters, marks, numbers, single spaces and - ' ’ . · &");
  }
}

/** The names on the command line, checked; throws BoxNameInvalid on a refused value (the value is never printed). */
export function boxNamesFromArgs(): BoxNames {
  const read = (flag: string, field: "community_name" | "agent_name"): string | null => {
    const raw = readFlag(flag);
    if (raw === undefined) return null;
    const name = trimName(raw);
    const problem = nameProblem(name);
    if (problem) throw new BoxNameInvalid(field, problem);
    return name;
  };
  return { community: read(COMMUNITY_NAME_FLAG, "community_name"), agent: read(AGENT_NAME_FLAG, "agent_name") };
}

export const boxNameInvalidLine = (e: BoxNameInvalid): string => `agentvillage-install: ${e.field}_invalid=${e.problem}`;

/**
 * Whether the box was given a community of its own: `--community-name` with a name other than the default's
 * (DEFAULT_COMMUNITY_NAME, the community today's words describe). Only then does a box leave out the default
 * community's context and skill (ownCommunityPhrases, install/paths.ts DEFAULT_COMMUNITY_SKILLS). No name, or the
 * default's own: as before.
 */
export function ownCommunity(community: string | null): boolean {
  return community !== null && community !== DEFAULT_COMMUNITY_NAME;
}

/**
 * `--no-telegram`: the box offers no Telegram, so the staged files leave out the words that send the resident to the
 * approvals bot on Telegram or promise a Telegram chat (NO_TELEGRAM_PHRASES). Decided at install and recorded as `no_telegram` in the
 * status file, which the welcome reads (box-community.ts stagedWithoutTelegram); the plugins' run-time read (av-events
 * `_core.telegram_offered`) looks at the bot token itself and does not read it.
 */
export const NO_TELEGRAM_FLAG = "--no-telegram";

/** Why `--no-telegram` did not take effect: the box holds a bot token, so it offers Telegram after all. */
export const NO_TELEGRAM_IGNORED_LINE = "agentvillage-install: no_telegram_ignored=token_present";

/**
 * Whether this install stages the no-Telegram words: only when BOTH say the box has no Telegram, the flag
 * (NO_TELEGRAM_FLAG, which the operator gives) and the box itself (no `TELEGRAM_BOT_TOKEN`, through the run-time
 * reads' TypeScript twin, box-community.ts telegramOffered, at this moment). Without the flag: false, nothing read.
 * With the flag and a token: false, with one line (NO_TELEGRAM_IGNORED_LINE; the value is never read out or printed).
 * Any doubt is today's words.
 */
export function noTelegramStaging(
  home: string, argv: readonly string[] = process.argv, env: Record<string, string | undefined> = process.env,
  log: (line: string) => void = console.log,
): boolean {
  if (!argv.includes(NO_TELEGRAM_FLAG)) return false;
  if (telegramOffered(home, env)) {
    log(NO_TELEGRAM_IGNORED_LINE);
    return false;
  }
  return true;
}

/**
 * Each place the staged AGENTS.md names the community or gives the agent's default name, as one exact phrase of the
 * shipped file (box_place.test.ts holds each to exactly one occurrence). Not here, on purpose: the context tags
 * header `[Context tags, kept in the Agent Village app]` (a literal the control plane writes into USER.md and the
 * plugins match), `Edge — knowledge sync` (a job's name), "an Edge moment" and "Edge City" as the event (not the
 * agent; the app the resident uses is AGENTS_APP_PHRASES below).
 */
export const AGENTS_PHRASES: ReadonlyArray<(c: string, a: string) => string> = [
  (c, a) => `You are **${a}** (or the name gate's name for you), personal agent to one resident of **${c}**, the only community in scope`,
  (c) => `the Research participation panel on the ${c} landing page`,
  (_c, a) => `the nickname the resident gave you, or ${a}. It replaces ${a} only where you introduce yourself or sign`,
  (_c, a) => `If the script prints nothing or fails, you are ${a}; say nothing about it.`,
  (_c, a) => `your name from the name gate for ${a} in "I'm ${a}, your personal agent"`,
  (c) => `Welcome to ${c} ☀️`,
  (c, a) => `I'm ${a}, your personal agent in ${c}. It's a pleasure to meet you.`,
  (c) => `- **Mosaic** — ${c}'s page to build your profile`,
];

/**
 * A place the staged AGENTS.md names the app the resident uses as "the Edge City app": for a box given a community
 * name it is that community's app. Replaced only then (today's words do not come from the default names). The same
 * three words in the name gate's quoted example of a product name ("Edge City India", "the Edge City app") stay (a box
 * given a community of its own leaves that example out, ownCommunityPhrases).
 */
export const AGENTS_APP_PHRASES: ReadonlyArray<Phrase & { uses: "community" }> = [
  {
    today: "their about-me lines from the Edge City app, read by the name gate above.", uses: "community",
    placed: (c) => `their about-me lines from the ${c} app, read by the name gate above.`,
  },
];

/** The start of the Mosaic line, left out whole for a community with no EdgeOS features. */
export const AGENTS_MOSAIC_LINE = "- **Mosaic** — ";

/**
 * `text` (the workspace AGENTS.md) for this box: each AGENTS_PHRASES phrase with the box's names, for a community of
 * its own the template's context in place of the default community's (ownCommunityPhrases), and, when the
 * community has no EdgeOS features, without the Mosaic line. With no names and the features on: `text` unchanged.
 */
export function placeAgentsMd(text: string, names: BoxNames, featuresOff: boolean): string {
  let out = placePhrases(text, [
    ...(ownCommunity(names.community) ? leftOutPhrases()[AGENTS_KEY]! : []),
    ...AGENTS_PHRASES.map((phrase) => ({ today: phrase(DEFAULT_COMMUNITY_NAME, DEFAULT_AGENT_NAME), placed: phrase })),
    ...AGENTS_APP_PHRASES,
    ...(ownCommunity(names.community) ? ownCommunityPhrases()[AGENTS_KEY]! : []),
  ], names);
  if (featuresOff) out = out.split("\n").filter((line) => !line.startsWith(AGENTS_MOSAIC_LINE)).join("\n");
  return out;
}

/** One phrase a staged file names: its shipped text (`today`) and the same words with the box's names (`placed`). */
export interface Phrase {
  today: string;
  placed: (community: string, agent: string, indexNetwork?: string) => string;
}

/** A phrase of a staged file other than AGENTS.md, anchored to the line it starts on in the shipped file. */
export interface StagedPhrase extends Phrase {
  /** The 1-based line of the shipped file the phrase starts on (box_names_staged.test.ts holds it there). */
  line: number;
  /**
   * `placed` is a rephrase that does not give `today` back for today's names (an article or a possessive that would
   * not fit an arbitrary name, or a line break that moves): the phrase is replaced only when the install was given the
   * name it uses. "no-telegram": replaced only on a box staged without Telegram (BoxNames.noTelegram), whatever its
   * names: `today` with words left out, or said of the app instead. "own-community": replaced only on a box given a community of its own
   * (ownCommunity), never for the default's own name. "left-out": replaced only on such a box that does without every
   * skill in `out` and has every one in `here` (BoxNames.leftOut, community_skills.ts).
   */
  uses?: PhraseUse;
  out?: readonly LeftOut[];
  here?: readonly LeftOut[];
}

/** When a phrase is replaced (StagedPhrase.uses). */
export type PhraseUse = "community" | "agent" | "no-telegram" | "own-community" | "left-out";

/** Nothing to place: no names given and Telegram not staged out. Every file is then copied as before. */
const nothingToPlace = (names: BoxNames): boolean => names.community === null && names.agent === null && names.noTelegram !== true;

/**
 * `text` with each phrase's `today` replaced by `placed` for the box's names, in one pass, so a name written in is never
 * read again as another phrase. A name the install was not given is today's ("Agent Village", "Edge"); a rephrased
 * phrase (`uses`) is left as shipped unless its name was given; a "no-telegram" phrase only on a box staged without
 * Telegram; an "own-community" phrase only on a box given a community of its own; a "left-out" phrase only on such a
 * box without the skills it speaks of. Of two phrases that start at the same place the first listed wins. With no names and Telegram not
 * staged out: `text` unchanged.
 */
export function placePhrases(text: string, phrases: ReadonlyArray<Phrase & Pick<StagedPhrase, "uses" | "out" | "here">>, names: BoxNames): string {
  if (nothingToPlace(names)) return text;
  const named = names.community !== null || names.agent !== null;
  const community = names.community ?? DEFAULT_COMMUNITY_NAME;
  const agent = names.agent ?? DEFAULT_AGENT_NAME;
  const without = new Set<LeftOut>(ownCommunity(names.community) ? names.leftOut : []);
  const live = phrases.filter((p) => p.uses === "left-out"
    ? !!p.out?.length && p.out.every((name) => without.has(name)) && !p.here?.some((name) => without.has(name))
    : p.uses === "no-telegram"
    ? names.noTelegram === true
    : p.uses === "own-community"
      ? ownCommunity(names.community)
      : named && (p.uses === undefined || names[p.uses] !== null));
  if (live.length === 0) return text;
  const today = live.map((p) => p.today);
  const any = new RegExp(today.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
  return text.replace(any, (hit) => live[today.indexOf(hit)]!.placed(community, agent, names.indexNetwork));
}

/**
 * Every other staged file that names the community or gives the agent's default name where the agent reads or says it,
 * keyed by its path in this checkout, each place one exact phrase on its line. Not here, on purpose: a literal another
 * module matches byte for byte (the context tags header), a mini-app skill (one text for every box, its bytes pinned by
 * the app's manifest), "Edge" as Edge City or as the overlay's own name, the platform's own name (PLATFORM_PHRASES: the
 * job prompts, the Index and EdgeOS skills, "AgentVillage Hermes installs"), and the research programme.
 */
export const STAGED_PHRASES: Readonly<Record<string, ReadonlyArray<StagedPhrase>>> = {
  "workspace/SOUL.md": [
    { line: 3, today: "You — Edge — are a private agent.", placed: (_c, a) => `You — ${a} — are a private agent.` },
    {
      line: 11, today: "To them, you are Edge, their personal agent in *Agent Village*.",
      placed: (c, a) => `To them, you are ${a}, their personal agent in *${c}*.`,
    },
    {
      line: 50, today: "dreaming is an Agent Village practice, not a claim", uses: "community",
      placed: (c) => `dreaming is a practice in ${c}, not a claim`,
    },
  ],
  "skills/agent-profile/SKILL.md": [
    // "The Edge City app" here is the app the resident uses: a named community's own, so only when that name was given.
    {
      line: 3, today: "what they wrote about themselves in the Edge City app.", uses: "community",
      placed: (c) => `what they wrote about themselves in the ${c} app.`,
    },
    {
      line: 11, today: "In the Edge City app the resident can give you a nickname", uses: "community",
      placed: (c) => `In the ${c} app the resident can give you a nickname`,
    },
    {
      line: 38, today: "say they can do it in the Edge City app,", uses: "community",
      placed: (c) => `say they can do it in the ${c} app,`,
    },
    { line: 29, today: "could not be read, you are Edge. The name", placed: (_c, a) => `could not be read, you are ${a}. The name` },
    { line: 45, today: "Carry on as Edge with what you already know.", placed: (_c, a) => `Carry on as ${a} with what you already know.` },
  ],
  "skills/rolodex/SKILL.md": [
    {
      line: 10, today: "The Rolodex is Agent Village's directory of people in the village.", uses: "community",
      placed: (c) => `The Rolodex is the ${c} directory of people in the village.`,
    },
    { line: 136, today: "the person's existing Agent Village account", placed: (c) => `the person's existing ${c} account` },
  ],
  "skills/skylight/SKILL.md": [
    { line: 3, today: "Explain and open Skylight from Agent Village for characters", placed: (c) => `Explain and open Skylight from ${c} for characters` },
    { line: 10, today: "Skylight is the visual world connected to Agent Village:", placed: (c) => `Skylight is the visual world connected to ${c}:` },
    {
      line: 11, today: "Open it through Agent\nVillage so the existing sign-in", uses: "community",
      placed: (c) => `Open it through ${c}\nso the existing sign-in`,
    },
  ],
  "skills/edge-india/SKILL.md": [
    {
      line: 23, today: "because Agent\nVillage already has the live skills.", uses: "community",
      placed: (c) => `because ${c}\nalready has the live skills.`,
    },
    {
      line: 35, today: "(Agent Village's page to build your profile", uses: "community",
      placed: (c) => `(the page in the ${c} app to build your profile`,
    },
  ],
  "skills/simocracy/SKILL.md": [
    { line: 49, today: "their AgentVillage persona", uses: "community", placed: (c) => `their ${c} persona` },
  ],
};

/** The approvals bot's link as the staged skills give it (the av-events and av-display constants hold the same URL). */
const APPROVALS_LINK = "`Open approvals chat: https://t.me/AgentVillageApprovalsBot`";

/**
 * On a box staged without Telegram (BoxNames.noTelegram: `--no-telegram` and no bot token), each place a staged file
 * tells the agent to give the approvals bot's Telegram link, or names the approval bot on Telegram as where the
 * resident approves, left out: one exact phrase on its line of the shipped file, `placed` being `today` with words
 * removed and none added (box_names_no_telegram.test.ts holds both).
 *
 * The Index skill's files also say where to approve instead: the app. The control plane gives `--no-telegram` only to
 * boxes whose residents answer approvals in the app, and nothing on the box says which channel a resident writes from,
 * so the words are true of every such channel. They leave out what an accept opens as well: a Telegram chat is not
 * there, and nothing the box holds says what is. The job prompts write no community name in, so each text has one
 * digest (post-village-runnable-pins.json). box_no_telegram_index_skill.test.ts holds them.
 *
 * Not here, on purpose: gold-stars/SKILL.md, whose bytes the mini-app manifest pins (mini-apps/gold-stars/manifest.json
 * sha256) and the mini-app install checks; and mini-app skills the box never stages from here (forkicks).
 */
export const NO_TELEGRAM_PHRASES: Readonly<Record<string, ReadonlyArray<StagedPhrase & { uses: "no-telegram" }>>> = {
  "skills/record-intention/SKILL.md": [
    {
      line: 127, uses: "no-telegram", placed: () => "",
      today: "## Approval chat navigation\n\nWhenever your reply says an intention is waiting on the resident's approval\n"
        + `card (including a still-pending confirm), append a separate line:\n${APPROVALS_LINK}\n\n`,
    },
  ],
  // Staged only with the approval gate (install_approval.ts, AV_APPROVAL_ENABLED=1).
  "skills/approval/SKILL.md": [
    { line: 21, uses: "no-telegram", today: "tap in their\napproval bot on Telegram.", placed: () => "tap." },
    {
      line: 51, uses: "no-telegram", placed: () => "",
      today: `Whenever you tell the resident a call is waiting for their tap, include:\n${APPROVALS_LINK}\n\n`,
    },
    { line: 66, uses: "no-telegram", today: `  Include: ${APPROVALS_LINK}\n`, placed: () => "" },
    {
      line: 84, uses: "no-telegram", placed: () => "arrive by themselves.",
      today: `arrive in their approval bot by themselves. The static bot chat link is\n  allowed: ${APPROVALS_LINK}`,
    },
    // "The same approval" is the wait for the resident's tap the sections above describe.
    { line: 90, uses: "no-telegram", today: "these go through the same\napproval bot;", placed: () => "these go through the same\napproval;" },
    {
      line: 94, uses: "no-telegram", placed: () => "The tool asks them; it is shared only when they approve it.",
      today: "The tool asks them in\n  their approval bot; it is shared only when they approve it there.",
    },
    { line: 99, uses: "no-telegram", today: "cast only when they approve it there.", placed: () => "cast only when they approve it." },
    {
      line: 101, uses: "no-telegram", placed: () => "",
      today: `When telling the resident either action awaits their approval, include:\n${APPROVALS_LINK}\n\n`,
    },
  ],
  "skills/index-network/tools.md": [
    { line: 23, uses: "no-telegram", today: "path or a Telegram link yourself", placed: () => "path or a chat link yourself" },
    {
      line: 25, uses: "no-telegram", placed: () => "where one tap accepts the introduction: say so in one sentence",
      today: "where one tap accepts the introduction and lets you message them: say so in one sentence",
    },
    {
      line: 36, uses: "no-telegram", placed: () => "Accept (`accept_opportunity`",
      today: "Your own accept shares the resident's Telegram too: once both sides have accepted, each of them can open a "
        + "Telegram chat with the other. So accept (`accept_opportunity`",
    },
    {
      line: 36, uses: "no-telegram", placed: () => "and in that reply say only what the tool's result says happened.",
      today: "and say in that reply that once the other person accepts too, a Telegram chat opens between them.",
    },
    {
      line: 69, uses: "no-telegram", placed: (c) => `say in that message that they can answer it in the ${c} app.\n`,
      today: `append a separate line to that waiting message:\n${APPROVALS_LINK}\n`,
    },
    {
      line: 86, uses: "no-telegram", placed: () => "",
      today: "## Telegram handle\n\nIf they explicitly give a Telegram username, strip a leading `@` and call `update_my_profile` "
        + "with `socials` set to one entry, `label` `telegram` and `value` the bare handle. Do not infer the handle from a "
        + "display name, email, or chat id.\n\n",
    },
    {
      line: 122, uses: "no-telegram", placed: () => "",
      today: "The static approvals-chat line below is the exception to the standalone-link rule.\n",
    },
    {
      line: 125, uses: "no-telegram", placed: () => "where one tap accepts the introduction: say so in plain words",
      today: "where one tap accepts the introduction and lets you message that person: say so in plain words",
    },
    {
      line: 128, uses: "no-telegram",
      today: `message, include the static navigation line\n  ${APPROVALS_LINK}; it is not a\n  grant- or request-specific approval link.`,
      placed: (c) => `message, give no link: say in words that they can answer it in the ${c} app.`,
    },
    {
      line: 148, uses: "no-telegram", placed: () => "",
      today: "- **Telegram:** Markdown on; `https://t.me/{handle}?text={uri-encoded-message}` pre-fills drafts.\n",
    },
  ],
  // The same sentence four times: each phrase ends in the card below it. Its start, which names the platform, is
  // PLATFORM_PHRASES' on a box with a community of its own.
  "skills/index-network/exemplars.md": ([[26, "Maya"], [50, "Priya"], [66, "Ashish"], [84, "Adam"]] as const)
    .map(([line, name]) => ({
      line, uses: "no-telegram" as const, placed: () => `.\n> - [${name}]`, today: ` and lets you message them.\n> - [${name}]`,
    })),
  "skills/index-network/prompts/ask-questions.md": [
    {
      line: 11, uses: "no-telegram", placed: () => "where one tap accepts the introduction: say so",
      today: "where one tap accepts the introduction and lets you message them: say so",
    },
  ],
  "skills/index-network/prompts/brief.md": [
    { line: 14, uses: "no-telegram", today: "so they stay apart in Telegram.", placed: () => "so they stay apart." },
    {
      line: 21, uses: "no-telegram", placed: () => "After that count line, say in a few words that they can answer in the app.",
      today: `After that count line, include: ${APPROVALS_LINK}`,
    },
    { line: 36, uses: "no-telegram", today: "under these Telegram Markdown headings", placed: () => "under these Markdown headings" },
  ],
  "skills/index-network/prompts/negotiation-summary.md": [
    {
      line: 22, uses: "no-telegram", placed: () => "where one tap accepts the introduction: never present it",
      today: "where one tap accepts the introduction and lets you message that person: never present it",
    },
  ],
  "skills/index-network/prompts/opportunity-drop.md": [
    {
      line: 13, uses: "no-telegram", placed: () => "where one tap accepts the introduction: say so",
      today: "where one tap accepts the introduction and lets you message them: say so",
    },
  ],
};

/** This checkout's root: STAGED_PHRASES, NO_TELEGRAM_PHRASES and ownCommunityPhrases keys are paths under it. */
const CHECKOUT = join(dirname(fileURLToPath(import.meta.url)), "..");

const AGENTS_KEY = "workspace/AGENTS.md";

/**
 * The words a box given a community of its own is staged with in place of the default community's context, one
 * template in the repo so they can be read and replaced in one place: `{{COMMUNITY}}` is the community's name, and
 * each part starts at its marker line. The template is read only for such a box; a box given no community name never
 * reads it.
 */
export const COMMUNITY_CONTEXT_TEMPLATE = join(CHECKOUT, "workspace", "community", "context.md");
export const COMMUNITY_SLOT = "{{COMMUNITY}}";
export const COMMUNITY_CONTEXT_MARKERS = {
  agents: "<!-- AGENTS.md: the body of \"## Community context\" -->",
  soul: "<!-- SOUL.md: after \"their personal agent in *<community>*.\" -->",
} as const;

/** The template's two parts with `community` written in; throws when the template is not the two marked parts. */
export function communityContextWords(
  community: string, template: string = readFileSync(COMMUNITY_CONTEXT_TEMPLATE, "utf8"),
): { agents: string; soul: string } {
  const at = (marker: string): number => {
    const first = template.indexOf(`\n${marker}\n`);
    if (first < 0 || template.indexOf(`\n${marker}\n`, first + 1) >= 0) throw new Error(`community context template: ${marker} must occur once`);
    return first;
  };
  const agentsAt = at(COMMUNITY_CONTEXT_MARKERS.agents);
  const soulAt = at(COMMUNITY_CONTEXT_MARKERS.soul);
  if (soulAt < agentsAt) throw new Error("community context template: the AGENTS.md part comes first");
  const agents = template.slice(agentsAt + COMMUNITY_CONTEXT_MARKERS.agents.length + 2, soulAt).trim();
  const soul = template.slice(soulAt + COMMUNITY_CONTEXT_MARKERS.soul.length + 2).trim();
  for (const [part, text] of [["AGENTS.md", agents], ["SOUL.md", soul]] as const) {
    if (!text.includes(COMMUNITY_SLOT)) throw new Error(`community context template: the ${part} part names no ${COMMUNITY_SLOT}`);
    if (text.includes("<!--") || text.replaceAll(COMMUNITY_SLOT, "").includes("{{")) {
      throw new Error(`community context template: the ${part} part holds a comment or another slot`);
    }
  }
  if (soul.includes("\n")) throw new Error("community context template: the SOUL.md part is one line");
  const fill = (text: string): string => text.split(COMMUNITY_SLOT).join(community);
  return { agents: fill(agents), soul: fill(soul) };
}

/** The body of the shipped AGENTS.md's "## Community context" section: the default community's context. */
function defaultCommunityContext(): string {
  const text = readFileSync(join(CHECKOUT, AGENTS_KEY), "utf8");
  const head = "\n## Community context\n\n";
  const start = text.indexOf(head);
  const end = text.indexOf("\n\n## ", start + head.length);
  if (start < 0 || end < 0) throw new Error("workspace/AGENTS.md has no Community context section");
  return text.slice(start + head.length, end);
}

let ownPhrases: Readonly<Record<string, ReadonlyArray<StagedPhrase & { uses: "own-community" }>>> | undefined;

type OwnCommunityPhrase = StagedPhrase & { uses: "own-community" };

/** The Index skill's files as keys of ownCommunityPhrases. */
const INDEX_SKILL = "skills/index-network";

/** The paragraph each Index job prompt opens with: the default community's event and its end. Left out. */
const PROMPT_EVENT: OwnCommunityPhrase = {
  line: 3, uses: "own-community", placed: () => "",
  today: "Edge City India ran October 11 to November 1, 2026 and has ended. Treat its guides and plans as historical; never "
    + "imply current India availability or that the resident is still there.\n\n",
};

/** The rule on what an intent is, at `line` of an Index skill file: without the default community's event. */
const intentRule = (line: number): OwnCommunityPhrase => ({
  line, uses: "own-community", placed: () => "wants now. Never carry plans forward",
  today: "wants now, after Edge City India ended on November 1, 2026. Never carry plans from India or any earlier village forward",
});

/**
 * The end of that rule's paragraph, then whose an intent is and how `create_intent` names that community's own network
 * (Index's `networkIds`; a create without it is shared in every network the person is in). av-events refuses a call that
 * does not name it, and every call while the box has not been told it (plugins/av-events/_index_network.py).
 */
const intentNetwork = (line: number): OwnCommunityPhrase => ({
  line, uses: "own-community", today: "Do not automatically change existing intents.",
  placed: (c, _a, id) => `Do not automatically change existing intents.\n\nAn intent belongs to the community it was made in: ${c}. ${id
    ? `Every time you call \`create_intent\`, pass \`networkIds=["${id}"]\`, the Index network of ${c}, and no other id: without it, `
      + "or with another, the call is refused. `record_intention` names that network by itself."
    : `This box has not been told the Index network of ${c}, so no new intent can be published yet: do not call \`create_intent\`, `
      + "and never pass another community's network. `record_intention` still records the want here."}`,
});

/**
 * One line for each job prompt that writes to the resident, in front of "# What to write" (at `line` of the prompt):
 * the message's language. The trigger gives the job `language` only for a resident whose language is Japanese
 * (skills/index-network/scripts/proactive.ts languageFor), so for every other one it says to do nothing. Only a
 * community of its own sets a language for its members; the default community's prompts stay as shipped.
 */
export const PROMPT_LANGUAGE_LINE = "When the Script Output's `language` is `ja`, write the whole message in plain, polite Japanese (です・ます): "
  + "put every heading, label and sentence these instructions give in English into Japanese, and the words of any date, time or weather too. "
  + "Names, titles, links, `match.headline` and `you.intent` stay exactly as given, and the last line is the one given for `ja` under \"# Last line\". "
  + "When there is no `language`, skip this line.";
const promptLanguage = (line: number): OwnCommunityPhrase => ({
  line, uses: "own-community", today: "# What to write\n", placed: () => `${PROMPT_LANGUAGE_LINE}\n\n# What to write\n`,
});

/**
 * The last line of such a prompt (at `line`): the Japanese one in front of it, for when the trigger gives `language`.
 * The English one stays the file's last line. What reads the line takes both: message-labels.ts.
 */
const promptLastLine = (line: number, label: keyof typeof JAPANESE_LABELS): OwnCommunityPhrase => ({
  line, uses: "own-community", today: labelLine(label),
  placed: () => "When the Script Output's `language` is `ja`, the line is this one instead, exactly as written:\n\n"
    + `${japaneseLabelLine(JAPANESE_LABELS[label])}\n\nWhen there is no \`language\`, it is this one:\n\n${labelLine(label)}`,
});

/** On the two fixed English texts AGENTS.md has the agent send itself: the resident's language. */
const IN_JAPANESE = "in Japanese if the name gate gives their language as `ja`";

/** One line of a shipped file that names the platform, as a box with a community of its own is staged with it. */
const platformPhrase = (line: number, today: string): OwnCommunityPhrase => ({
  line, uses: "own-community", today, placed: () => platformWords(today, OWN_COMMUNITY_PLATFORM_NAME),
});
const PROMPT_AGENT = "the user's agent in Agent Village";

/**
 * Keyed by file: each place a job prompt or a skill the box stages names the platform (not the community) with the
 * fixed words "Agent Village", as one exact phrase of the shipped file. On a box given a community of its own the
 * platform is "Convene" there (box-community.ts platformName), written as a fixed word and never as a variable, so each
 * prompt keeps one digest for every such box. Part of ownCommunityPhrases.
 *
 * Not here, on purpose: the context tags header (`tools.md`, a literal the app writes and the plugins match), the
 * approvals bot's address, the approval policy template, and the mini-app skills, whose bytes their manifests pin.
 */
export const PLATFORM_PHRASES: Readonly<Record<string, ReadonlyArray<OwnCommunityPhrase>>> = {
  "skills/agent-plaza/prompts/selfie.md": [platformPhrase(1, PROMPT_AGENT)],
  [`${INDEX_SKILL}/prompts/ask-questions.md`]: [platformPhrase(1, PROMPT_AGENT), platformPhrase(11, "Opening it opens Agent Village,")],
  [`${INDEX_SKILL}/prompts/brief.md`]: [
    platformPhrase(1, PROMPT_AGENT),
    platformPhrase(11, "the Connections line and the Agent Village line stay"),
    platformPhrase(22, "One line: `Agent Village: ` followed by"),
    platformPhrase(41, "the greeting, the `Agent Village: ` line,"),
  ],
  [`${INDEX_SKILL}/prompts/memory-signals.md`]: [platformPhrase(1, PROMPT_AGENT)],
  [`${INDEX_SKILL}/prompts/negotiation-summary.md`]: [platformPhrase(1, PROMPT_AGENT), platformPhrase(22, "Opening it opens Agent Village,")],
  [`${INDEX_SKILL}/prompts/opportunity-drop.md`]: [platformPhrase(1, PROMPT_AGENT), platformPhrase(13, "Opening that link opens Agent Village,")],
  [`${INDEX_SKILL}/prompts/pending-alert.md`]: [platformPhrase(1, PROMPT_AGENT)],
  [`${INDEX_SKILL}/exemplars.md`]: [
    platformPhrase(3, "Canonical user-facing renderings for Agent Village's people-finding flows."),
    platformPhrase(9, "gives the Agent Village front page once, on one `Agent Village:` line"),
    // The sentence and the last line repeat, so each phrase starts at the words before them that do not.
    platformPhrase(25, "**3 conversations await you**\n> Tapping a link opens Agent Village,"),
    platformPhrase(32, "Know anyone, make intro\n>\n> Agent Village: "),
    platformPhrase(47, "fits this user.}\n>\n> **1 conversation awaits you**\n> Tapping the link opens Agent Village,"),
    platformPhrase(51, "[message Priya]({acceptUrl}).\n>\n> Agent Village: "),
    platformPhrase(63, "need to know today:\n>\n> **1 conversation awaits you**\n> Tapping the link opens Agent Village,"),
    platformPhrase(69, "Current event availability is not confirmed.\n>\n> Agent Village: "),
    platformPhrase(83, "**2 conversations await you**\n> Tapping a link opens Agent Village,"),
  ],
  [`${INDEX_SKILL}/tools.md`]: [
    platformPhrase(25, "Opening a message link opens Agent Village,"),
    platformPhrase(125, "Opening it opens Agent Village,"),
  ],
  "skills/edgeos/SKILL.md": [
    platformPhrase(3, "Edge City profile through the Agent Village control plane (the app reads"),
    platformPhrase(9, "scripts send it to the Agent Village control plane only)"),
    platformPhrase(11, "required_for: directory, own profile (the Agent Village control plane)"),
    platformPhrase(37, "Each sends your key to the Agent Village control plane,"),
    platformPhrase(38, "Edge City sign-in in the Agent Village app has lapsed. Say: \"I can't reach your Edge City details right now "
      + "because your sign-in to the Agent Village app has lapsed."),
    platformPhrase(49, "the directory script (§9) send it to the Agent Village control plane,"),
    platformPhrase(184, "## 8. Your own profile (`portal:profile:read`; through the Agent Village control plane;"),
    platformPhrase(186, "own profile comes through the Agent Village control plane, which has the Agent Village app read it"),
    platformPhrase(201, "**Exit 4** means the person's sign-in to the Agent Village app has lapsed: follow §0 (ask"),
    platformPhrase(203, "## 9. Attendee directory (`portal:directory:read`; through the Agent Village control plane)"),
    platformPhrase(205, "The directory comes through the Agent Village control plane, which has the Agent Village app read it"),
    platformPhrase(219, "**Exit 4** means the person's sign-in to the Agent Village app has lapsed: follow §0. "),
  ],
  "skills/agent-plaza/SKILL.md": [
    platformPhrase(3, "follow-up guidance for AgentVillage Hermes installs."),
    platformPhrase(13, "Default AgentVillage installs do not start"),
  ],
  "skills/recall/SKILL.md": [platformPhrase(3, "over your own memory for AgentVillage Hermes installs.")],
  "skills/record-intention/SKILL.md": [platformPhrase(3, "for intentions in AgentVillage Hermes installs.")],
  "skills/token-usage-audit/SKILL.md": [
    platformPhrase(3, "token usage audit for AgentVillage Hermes installs."),
    platformPhrase(22, "the AgentVillage installer creates one Hermes cron:"),
  ],
};

/**
 * Keyed by file: on a box given a community of its own (ownCommunity), each place a staged standing instruction, the
 * Index skill or one of its job prompts describes the default community (its event in India, its dates, its god agent
 * ODIN, its `edge-india` skill, which such a box does not stage) as one exact phrase of the shipped file: the context
 * itself replaced by the template's words (communityContextWords), the rest left out (`placed` is `today` with words
 * removed and none added) or said of the box's own community. Such a community's members may have a language set, so
 * the fixed words the agent sends by itself, and the job prompts, also say when to use it (IN_JAPANESE,
 * PROMPT_LANGUAGE_LINE, promptLastLine). The platform's own name comes with them (PLATFORM_PHRASES). Built on first use, so a box given no community name reads neither the
 * template nor anything else here. box_community_context.test.ts, box_community_words.test.ts, box_community_index_skill.test.ts and
 * box_community_language.test.ts hold each phrase.
 */
export function ownCommunityPhrases(): Readonly<Record<string, ReadonlyArray<StagedPhrase & { uses: "own-community" }>>> {
  ownPhrases ??= withPlatform({
    [AGENTS_KEY]: [
      { line: 34, uses: "own-community", today: defaultCommunityContext(), placed: (c) => communityContextWords(c).agents },
      {
        line: 15, uses: "own-community", placed: () => "",
        today: "**ODIN:** questions about the village constitution, its rules or what ODIN thinks, or \"ask ODIN\": call "
          + "`ask_odin` (if it is not in your tool list, find it with `tool_search` (\"ask_odin\")); relay ODIN's reply exactly "
          + "as the tool says.\n\n",
      },
      // The research choice: where it is made, without naming a page another community may not have.
      {
        line: 26, uses: "own-community", placed: (c) => `Changes happen only in the ${c} app, never in chat.`,
        today: "Changes happen only on the Research participation panel on the Agent Village landing page, never in chat.",
      },
      { line: 50, uses: "own-community", today: " (\"Edge City India\", \"the Edge City app\")", placed: () => "" },
      {
        line: 56, uses: "own-community", today: "follows, say once `Index wanted", placed: () => `follows, say once, ${IN_JAPANESE}, \`Index wanted`,
      },
      {
        line: 58, uses: "own-community", today: "send the welcome below verbatim (no tool call), except",
        placed: () => `send the welcome below verbatim (no tool call), ${IN_JAPANESE}, except`,
      },
      { line: 81, uses: "own-community", today: ", then the website copy in `edge-india`", placed: () => "" },
      {
        line: 82, uses: "own-community", placed: () => "",
        today: "; ODIN (`ask_odin`) also searches the whole village and can name people, so ask it when yours finds nothing",
      },
      {
        line: 85, uses: "own-community", placed: () => "",
        today: "- **`edge-india`** (`skills/edge-india/SKILL.md`, skill name `edge-india-2026`) — that local copy "
          + "(`knowledge/edge-india/`, start at `index.md`), checked by the `Edge — knowledge sync` job, searched and read "
          + "with the skill's `refs.ts`: historical India guidance, not current availability. A recent sync does not make "
          + "its event dates current.\n",
      },
    ],
    "workspace/SOUL.md": [
      {
        line: 11, uses: "own-community", placed: (c) => communityContextWords(c).soul,
        today: "Edge City India ran October 11 to November 1, 2026 and has ended; speak of it as history, never current availability.",
      },
      {
        line: 43, uses: "own-community", placed: () => "wants now. Never carry plans forward",
        today: "wants now, after the event. Never carry India or earlier-village plans forward",
      },
      { line: 56, uses: "own-community", today: "open the Edge City pages", placed: (c) => `open the ${c} pages` },
    ],
    [`${INDEX_SKILL}/SKILL.md`]: [
      { line: 3, uses: "own-community", today: "Edge City India's Index Network bundle.", placed: (c) => `The Index Network bundle for ${c}.` },
      { line: 11, uses: "own-community", today: "# Index Network — Edge City India", placed: (c) => `# Index Network — ${c}` },
      intentRule(13),
      intentNetwork(13),
      {
        line: 15, uses: "own-community", placed: (c) => `The bundle for surfacing opportunities in ${c} through Index Network.`,
        today: "Edge's bundle for surfacing opportunities through Edge City India's Index Network integration.",
      },
      { line: 15, uses: "own-community", today: "the Edge-flavored procedural knowledge", placed: () => "the procedural knowledge" },
      {
        line: 34, uses: "own-community", placed: (c) => `This skill adds only the framing for ${c} on top`,
        today: "This skill adds only Edge City India-specific framing on top",
      },
    ],
    [`${INDEX_SKILL}/tools.md`]: [
      { line: 42, uses: "own-community", today: "edit it in the Edge City app", placed: (c) => `edit it in the ${c} app` },
      intentRule(60),
      intentNetwork(60),
      // The job's own zone is the community's (community.ts communityTimeZone).
      { line: 111, uses: "own-community", today: "08:00 village time (IST)", placed: () => "08:00 village time" },
      // Both languages always: a message sent before the resident changed theirs is still answered.
      {
        line: 113, uses: "own-community", today: "Each label maps to its job:",
        placed: () => `On a message in Japanese the line is \`${japaneseLabelLine("<Label>")}\`, with the label's Japanese name: `
          + `${Object.entries(JAPANESE_LABELS).map(([label, name]) => `${name} = ${label}`).join("; ")}; the pause script takes either name. `
          + "Each label maps to its job:",
      },
      { line: 115, uses: "own-community", today: "unless the Edge City team turned it on", placed: (c) => `unless the ${c} team turned it on` },
      { line: 115, uses: "own-community", today: "say the Edge City team decides", placed: (c) => `say the ${c} team decides` },
      { line: 115, uses: "own-community", today: "switched off by the Edge City team", placed: (c) => `switched off by the ${c} team` },
      { line: 115, uses: "own-community", today: "in settings the Edge City team manages", placed: (c) => `in settings the ${c} team manages` },
      { line: 115, uses: "own-community", today: "the Edge City team needs to look", placed: (c) => `the ${c} team needs to look` },
      // The sharing label is the box's community record's, which village-memory writes in the block's own note.
      {
        line: 155, uses: "own-community", placed: () => "share only lines tagged with the sharing label its note names.**",
        today: "share only lines tagged Edge City India 2026.**",
      },
      {
        line: 155, uses: "own-community",
        today: "a line tagged `(...; Edge City India 2026)`, `(Edge City India 2026)` or `Summary (Edge City India 2026):` may go "
          + "to Index, the village, a zzz.bot room, ODIN or another agent",
        placed: () => "a line tagged `(...; <that label>)`, `(<that label>)` or `Summary (<that label>):` may go "
          + "to Index, the village, a zzz.bot room or another agent",
      },
    ],
    [`${INDEX_SKILL}/exemplars.md`]: [
      {
        line: 3, uses: "own-community", placed: () => "",
        today: "Edge City India ran October 11 to November 1, 2026 and has ended. Never copy its dates, location, schedule or "
          + "plans into a current reply. ",
      },
      { line: 7, uses: "own-community", today: "08:00 village time, IST", placed: () => "08:00 village time" },
    ],
    // The job prompts. Their words for another community carry no name, so each has one digest for every such box
    // (post-village-runnable-pins.json ownCommunityPromptSha256, install/post_village_runnable_pins.ts).
    [`${INDEX_SKILL}/prompts/ask-questions.md`]: [PROMPT_EVENT, promptLanguage(9), promptLastLine(33, "Evening questions")],
    [`${INDEX_SKILL}/prompts/brief.md`]: [
      PROMPT_EVENT,
      promptLanguage(9),
      promptLastLine(47, "Daily digest"),
      {
        line: 14, uses: "own-community", placed: () => "never imply there is a current schedule to obtain",
        today: "never imply the ended India village has a current schedule to obtain",
      },
      {
        line: 27, uses: "own-community", placed: () => "and never fill a gap with a guess",
        today: "and never fill a gap with Edge Esmeralda (the previous popup) or Healdsburg",
      },
    ],
    [`${INDEX_SKILL}/prompts/memory-signals.md`]: [PROMPT_EVENT, intentRule(5)],
    [`${INDEX_SKILL}/prompts/negotiation-summary.md`]: [PROMPT_EVENT, promptLanguage(9), promptLastLine(46, "Conversation update")],
    [`${INDEX_SKILL}/prompts/opportunity-drop.md`]: [PROMPT_EVENT, promptLanguage(9), promptLastLine(33, "Extra introduction drops")],
    [`${INDEX_SKILL}/prompts/pending-alert.md`]: [PROMPT_EVENT, promptLanguage(9), promptLastLine(33, "Pending opportunity")],
  });
  return ownPhrases;
}

type OwnCommunityTable = Readonly<Record<string, ReadonlyArray<OwnCommunityPhrase>>>;

/** `table` with PLATFORM_PHRASES after each file's own rows, and the files only they are about. */
function withPlatform(table: OwnCommunityTable): OwnCommunityTable {
  const files = [...new Set([...Object.keys(table), ...Object.keys(PLATFORM_PHRASES)])];
  return Object.fromEntries(files.map((file) => [file, [...(table[file] ?? []), ...(PLATFORM_PHRASES[file] ?? [])]]));
}

/**
 * The phrases of the file at `source` (an absolute path in this checkout), or undefined when it has none. With
 * `own` (a box given a community of its own, ownCommunity), the file's leftOutPhrases and ownCommunityPhrases too.
 */
export function stagedPhrasesFor(source: string, own = false): ReadonlyArray<StagedPhrase> | undefined {
  const key = relative(CHECKOUT, source);
  const lists = [own && key !== AGENTS_KEY ? leftOutPhrases()[key] : undefined, STAGED_PHRASES[key], NO_TELEGRAM_PHRASES[key], own && key !== AGENTS_KEY ? ownCommunityPhrases()[key] : undefined]
    .filter((list): list is ReadonlyArray<StagedPhrase> => list !== undefined);
  if (lists.length <= 1) return lists[0];
  return lists.flat();
}

/**
 * Stage `source` at `target`: the app address render (`copyRendered`), then, when the install was given a name (or
 * stages a box without Telegram) and the file has phrases for it (stagedPhrasesFor), its phrases with the box's names (after the
 * render, as AGENTS.md, so a name is staged exactly as given). No names and Telegram not staged out, or a file with
 * none of its live phrases: `copyRendered` exactly as before.
 */
export function copyPlaced(source: string, target: string, app: AppUrl | null, names: BoxNames): void {
  const phrases = nothingToPlace(names) ? undefined : stagedPhrasesFor(source, ownCommunity(names.community));
  if (phrases === undefined) {
    copyRendered(source, target, app);
    return;
  }
  const text = renderAppUrlText(readFileSync(source, "utf8"), app);
  const out = placePhrases(text, phrases, names);
  if (out === text) {
    copyRendered(source, target, app);
    return;
  }
  writeFileSync(target, out);
  chmodSync(target, statSync(source).mode & 0o7777);
}

/** No names: an install without `--community-name` or `--agent-name`. */
export const NO_NAMES: BoxNames = Object.freeze({ community: null, agent: null });
