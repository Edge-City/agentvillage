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
 * plugins match), `Edge — knowledge sync` (a job's name), "an Edge moment" and every "Edge City" (the event, not the
 * agent).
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

/** The start of the Mosaic line, left out whole for a community with no EdgeOS features. */
export const AGENTS_MOSAIC_LINE = "- **Mosaic** — ";

/**
 * `text` (the workspace AGENTS.md) for this box: each AGENTS_PHRASES phrase with the box's names, and, when the
 * community has no EdgeOS features, without the Mosaic line. With no names and the features on: `text` unchanged.
 */
export function placeAgentsMd(text: string, names: BoxNames, featuresOff: boolean): string {
  const community = names.community ?? DEFAULT_COMMUNITY_NAME;
  const agent = names.agent ?? DEFAULT_AGENT_NAME;
  // One pass over the shipped text, so a name can never be read as another phrase.
  const today = AGENTS_PHRASES.map((phrase) => phrase(DEFAULT_COMMUNITY_NAME, DEFAULT_AGENT_NAME));
  const placed = AGENTS_PHRASES.map((phrase) => phrase(community, agent));
  const any = new RegExp(today.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
  let out = text.replace(any, (hit) => placed[today.indexOf(hit)]);
  if (featuresOff) out = out.split("\n").filter((line) => !line.startsWith(AGENTS_MOSAIC_LINE)).join("\n");
  return out;
}
