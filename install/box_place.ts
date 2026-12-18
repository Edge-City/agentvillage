/**
 * Where a box lives, for the staged workspace AGENTS.md: the community's name (`--community-name`), the agent's
 * default name (`--agent-name`), and whether the community has no EdgeOS features (`AV_COMMUNITY_FEATURES_OFF=1` with
 * no EdgeOS key: no Mosaic line). The welcome gate's script reads the same three from the box
 * (skills/agent-profile/scripts/box-community.ts); the installer records the names for it in
 * `av-events/install-status.json` (install_status.ts recordBoxNamesStatus).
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
import { DEFAULT_AGENT_NAME, DEFAULT_COMMUNITY_NAME, type NameProblem, nameProblem, trimName } from "../skills/agent-profile/scripts/box-community";

export const COMMUNITY_NAME_FLAG = "--community-name";
export const AGENT_NAME_FLAG = "--agent-name";

export interface BoxNames {
  /** The community's name when the flag was given, else null (today's "Agent Village"). */
  community: string | null;
  /** The agent's default name when the flag was given, else null (today's "Edge"). */
  agent: string | null;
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
 * three words in the name gate's quoted example of a product name ("Edge City India", "the Edge City app") stay.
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
 * `text` (the workspace AGENTS.md) for this box: each AGENTS_PHRASES phrase with the box's names, and, when the
 * community has no EdgeOS features, without the Mosaic line. With no names and the features on: `text` unchanged.
 */
export function placeAgentsMd(text: string, names: BoxNames, featuresOff: boolean): string {
  let out = placePhrases(text, [
    ...AGENTS_PHRASES.map((phrase) => ({ today: phrase(DEFAULT_COMMUNITY_NAME, DEFAULT_AGENT_NAME), placed: phrase })),
    ...AGENTS_APP_PHRASES,
  ], names);
  if (featuresOff) out = out.split("\n").filter((line) => !line.startsWith(AGENTS_MOSAIC_LINE)).join("\n");
  return out;
}

/** One phrase a staged file names: its shipped text (`today`) and the same words with the box's names (`placed`). */
export interface Phrase {
  today: string;
  placed: (community: string, agent: string) => string;
}

/** A phrase of a staged file other than AGENTS.md, anchored to the line it starts on in the shipped file. */
export interface StagedPhrase extends Phrase {
  /** The 1-based line of the shipped file the phrase starts on (box_names_staged.test.ts holds it there). */
  line: number;
  /**
   * `placed` is a rephrase that does not give `today` back for today's names (an article or a possessive that would
   * not fit an arbitrary name, or a line break that moves): the phrase is replaced only when the install was given the
   * name it uses.
   */
  uses?: "community" | "agent";
}

/**
 * `text` with each phrase's `today` replaced by `placed` for the box's names, in one pass, so a name written in is never
 * read again as another phrase. A name the install was not given is today's ("Agent Village", "Edge"); a rephrased
 * phrase (`uses`) is left as shipped unless its name was given. With no names: `text` unchanged.
 */
export function placePhrases(text: string, phrases: ReadonlyArray<Phrase & { uses?: "community" | "agent" }>, names: BoxNames): string {
  if (names.community === null && names.agent === null) return text;
  const community = names.community ?? DEFAULT_COMMUNITY_NAME;
  const agent = names.agent ?? DEFAULT_AGENT_NAME;
  const live = phrases.filter((p) => p.uses === undefined || names[p.uses] !== null);
  if (live.length === 0) return text;
  const today = live.map((p) => p.today);
  const any = new RegExp(today.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
  return text.replace(any, (hit) => live[today.indexOf(hit)]!.placed(community, agent));
}

/**
 * Every other staged file that names the community or gives the agent's default name where the agent reads or says it,
 * keyed by its path in this checkout, each place one exact phrase on its line. Not here, on purpose: a literal another
 * module matches byte for byte (the context tags header), a byte-pinned file (the Index job prompts,
 * post-village-runnable-pins.json), a file the box never stages or reaches (mini-app skills, the Index exemplars),
 * "Edge" as Edge City or as the overlay's own name, "the Agent Village control plane" and "AgentVillage Hermes
 * installs" where they name the operator to the model only, and the research programme.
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

/** This checkout's root: STAGED_PHRASES keys are paths under it. */
const CHECKOUT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The phrases of the file at `source` (an absolute path in this checkout), or undefined when it has none. */
export function stagedPhrasesFor(source: string): ReadonlyArray<StagedPhrase> | undefined {
  return STAGED_PHRASES[relative(CHECKOUT, source)];
}

/**
 * Stage `source` at `target`: the app address render (`copyRendered`), then, when the install was given a name and the
 * file is in STAGED_PHRASES, its phrases with the box's names (after the render, as AGENTS.md, so a name is staged
 * exactly as given). No names, or a file with none of its phrases: `copyRendered` exactly as before.
 */
export function copyPlaced(source: string, target: string, app: AppUrl | null, names: BoxNames): void {
  const phrases = names.community === null && names.agent === null ? undefined : stagedPhrasesFor(source);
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
