/**
 * Which of the shared skills a box given a community of its own does without (box_place.ts ownCommunity), and the words
 * its standing instructions leave out with them. A shared skill is a front for a service: with no key, address or
 * switch for that service on this box the skill cannot work, and a resident would be offered a schedule, a directory
 * or proposals their community does not have.
 *
 * Decided at each install from what the box already holds (skillsNotHere), nothing new to set:
 *
 * - `edgeos`: the community has no EdgeOS features (box-community.ts communityFeaturesOff: `AV_COMMUNITY_FEATURES_OFF=1`
 *   and no EdgeOS key). A missing key alone is not that: the key may still be on its way.
 * - `rolodex`, `gold-stars`, `skylight`: the same, since all three stand on EdgeOS's directory, unless the Gold Stars
 *   mini-app is installed here (`mini-apps.json`), whose tool reads all three.
 * - `simocracy`, `agent-commons`: no `EDGE_AGENT_CONTROL_PLANE_URL` or no `ADMIN_TOKEN`, without which their one script
 *   makes no request.
 * - `agent-plaza`: none of the settings or files its script takes a selfie or a villager from (its switch turned off is
 *   none).
 * - `record-intention`: installed with `--skip-index` and the tool's switch (`AV_RECORD_INTENTION`) not on.
 *
 * A setting that arrives later brings its skill back at the next install. What cannot be read counts as there. No
 * community name, or the default's own: nothing is asked and nothing is left out.
 *
 * The answer is recorded in `av-events/install-status.json` as `skills_left_out` (install_status.ts), which the welcome
 * and `/village` read, so what the agent is given and what it says come from one decision.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { communityFeaturesOff } from "../skills/agent-profile/scripts/box-community";
import { setting } from "../skills/edgeos/scripts/events";
import type { StagedPhrase } from "./box_place";

type Env = Record<string, string | undefined>;

/** The skills this file can leave out, in the order they are recorded. */
export const SERVICE_SKILLS = [
  "edgeos", "rolodex", "gold-stars", "skylight", "agent-plaza", "agent-commons", "simocracy", "record-intention",
] as const;
export type ServiceSkill = (typeof SERVICE_SKILLS)[number];

/**
 * Of those, the ones whose scripts other parts of the overlay import or run whatever the agent is shown (the welcome,
 * the brief, the name gate, av-events): only the SKILL.md, the file Hermes lists a skill by, is left out.
 */
export const ENTRY_ONLY_SKILLS: readonly ServiceSkill[] = ["edgeos"];

/** Where the Plaza script finds a villager or a selfie (skills/agent-plaza/scripts/agent_plaza_selfie.py), in `$HERMES_HOME`. */
export const PLAZA_FILES = [
  "ops/agentvillage/state/turing-falls.json",
  ".config/turing-falls/credentials.json",
  "memory/turing-falls-state.json",
  "ops/agentvillage/state/agent-plaza-selfie-packet.json",
] as const;

/** Whether the Gold Stars mini-app is installed here: in the stored projection, or the projection cannot be read. */
function goldStarsInstalled(home: string): boolean {
  let raw: string;
  try {
    raw = readFileSync(join(home, "mini-apps.json"), "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code !== "ENOENT";
  }
  try {
    const apps = (JSON.parse(raw) as { apps?: unknown }).apps;
    return !Array.isArray(apps) || apps.some((app) => (app as { id?: unknown } | null)?.id === "gold-stars");
  } catch {
    return true;
  }
}

/** The shared skills this box does without. Reads presence only: no value is returned, kept or printed. */
export function skillsNotHere(
  box: { home: string; ownCommunity: boolean; skipIndex: boolean }, env: Env = process.env,
): readonly ServiceSkill[] {
  if (!box.ownCommunity) return [];
  const has = (name: string): boolean => setting(name, { ...env, HERMES_HOME: box.home }) !== "";
  const out = new Set<ServiceSkill>();
  if (communityFeaturesOff(box.home, env)) {
    out.add("edgeos");
    if (!goldStarsInstalled(box.home)) for (const name of ["rolodex", "gold-stars", "skylight"] as const) out.add(name);
  }
  if (!has("EDGE_AGENT_CONTROL_PLANE_URL") || !has("ADMIN_TOKEN")) out.add("agent-commons").add("simocracy");
  const plaza = (has("TURING_FALLS_AGENT_ID") && has("TURING_FALLS_CLAIM_TOKEN"))
    || has("AGENT_PLAZA_SELFIE_PACKET_URL") || has("AGENT_PLAZA_SELFIE_PACKET_FILE")
    || !["", "0", "false", "no", "off"].includes(setting("AGENT_PLAZA_SELFIE_ENABLED", { ...env, HERMES_HOME: box.home }).trim().toLowerCase())
    || PLAZA_FILES.some((file) => existsSync(join(box.home, file)));
  if (!plaza) out.add("agent-plaza");
  const intentions = setting("AV_RECORD_INTENTION", { ...env, HERMES_HOME: box.home }).toLowerCase();
  if (box.skipIndex && !["1", "true", "yes", "on"].includes(intentions)) out.add("record-intention");
  return SERVICE_SKILLS.filter((name) => out.has(name));
}

/** `skills_left_out` can also name the Index skill to a phrase below: `--skip-index` (skip_index.ts) leaves that one out. */
export type LeftOut = ServiceSkill | "index-network";

/** A phrase of a staged file replaced only when every skill in `out` is left out and none in `here` is. */
export interface LeftOutPhrase extends StagedPhrase {
  uses: "left-out";
  out: readonly LeftOut[];
  here?: readonly LeftOut[];
}

const CHECKOUT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The shipped text of `file` from `start` to the end of the next `end`, each start found once, and its line. */
function shipped(file: string, start: string, end: string): { line: number; today: string } {
  const text = readFileSync(join(CHECKOUT, file), "utf8");
  const at = text.indexOf(start);
  const stop = at < 0 ? -1 : text.indexOf(end, at + start.length);
  if (stop < 0 || text.indexOf(start, at + 1) >= 0) throw new Error(`${file}: "${start}" is not there exactly once`);
  return { line: text.slice(0, at).split("\n").length, today: text.slice(at, stop + end.length) };
}

let phrases: Readonly<Record<string, readonly LeftOutPhrase[]>> | undefined;

/**
 * Keyed by file: the words a staged standing instruction says of a skill or service this box does without. `placed` is
 * `today` with words left out, never a new promise; where a longer phrase starts at the same place it comes first
 * (box_place.ts placePhrases takes the first that fits). Whole lines and paragraphs are read from the shipped file, so
 * this is built on first use, for a community of its own only.
 */
export function leftOutPhrases(): Readonly<Record<string, readonly LeftOutPhrase[]>> {
  if (phrases) return phrases;
  const AGENTS = "workspace/AGENTS.md";
  const SOUL = "workspace/SOUL.md";
  const p = (line: number, out: readonly LeftOut[], today: string, to: string, here?: readonly LeftOut[]): LeftOutPhrase =>
    ({ line, uses: "left-out", out, today, placed: () => to, ...(here ? { here } : {}) });
  const cut = (file: string, out: readonly LeftOut[], start: string, end: string, to = ""): LeftOutPhrase =>
    ({ ...shipped(file, start, end), uses: "left-out", out, placed: () => to });
  const WORLDS = ["agent-plaza", "agent-commons", "simocracy"] as const;
  const DIRECTORY = ["edgeos", "rolodex"] as const;
  const DO = "navigate community information and directory; support current plans; suggest verified current events and people; "
    + "answer village questions; RSVP with confirmation; surface community decisions";
  const SOURCES = "(the village search tool, the rolodex, Index)";
  phrases = {
    [AGENTS]: [
      p(5, ["edgeos"], "; skills provide community information, directory and governance; historical material does not establish current availability", ""),
      p(7, ["edgeos", "index-network"], `${DO}; coordinate intros via Index`, "support current plans"),
      p(7, ["edgeos"], DO, "support current plans"),
      p(7, ["index-network"], "; coordinate intros via Index", ""),
      cut(AGENTS, ["edgeos"], "**Group chat:** ", "\n\n"),
      p(21, ["agent-plaza", "agent-commons"], "Do not advertise Plaza/Commons or expose", "Do not expose"),
      cut(AGENTS, ["record-intention"], "- Intentions: if `record_intention` is available", "\n"),
      p(27, ["index-network"], " If it is not available, capture signal as the index-network skill says.", ""),
      p(54, ["index-network"], "reads the resident's own intents from Index (on the first welcome, without turning historical signup answers into current intents), ", ""),
      cut(AGENTS, ["index-network"], " Then if `REFUSED_SEEDS` follows", "write no intent text."),
      cut(AGENTS, ["record-intention"], "First-welcome automatic seeding is paused", "\n\n"),
      cut(AGENTS, ["edgeos"], "- **`edgeos`** (", "\n"),
      cut(AGENTS, DIRECTORY, "- **People and the group.** ", "\n",
        "- **People.** About your resident or yourself: read your user profile (`memories/USER.md`, their profile and cards) first. "
        + "`session_search` only searches your own past chats with your resident.\n"),
      // The Rolodex alone (the Gold Stars mini-app is installed): the line less the directory and the group chat.
      p(81, ["edgeos"], "**People and the group.** If `village` or `ask_village` is not in your tool list, find it with `tool_search` (\"rolodex\", \"ask_village\")",
        "**People.** If `village` is not in your tool list, find it with `tool_search` (\"rolodex\")", ["rolodex"]),
      p(81, ["edgeos"], ", the `edgeos` directory (`directory.ts --search`), `ask_village` (what they said in the group)", "", ["rolodex"]),
      p(81, ["edgeos"], "The main village group chat: `ask_village`; `session_search`", "`session_search`", ["rolodex"]),
      cut(AGENTS, ["edgeos", "rolodex", "index-network"], "- **People questions.** ", "\n"),
      p(82, DIRECTORY, SOURCES, "(Index)", ["index-network"]),
      p(82, ["edgeos", "index-network"], SOURCES, "(the rolodex)", ["rolodex"]),
      p(82, ["edgeos"], SOURCES, "(the rolodex, Index)", ["rolodex", "index-network"]),
      p(82, ["index-network"], SOURCES, "(the village search tool, the rolodex)", ["edgeos"]),
      // The rule for a resident's photo holds with or without the Plaza.
      cut(AGENTS, ["agent-plaza"], "- **`agent-plaza`** (", "\n",
        "- **Photos.** A photo is private by default: never identify faces, infer who is in it or attraction/body language, extract recipients, or parse a reply.\n"),
      cut(AGENTS, ["simocracy"], "- **`simocracy`** (", "\n"),
      cut(AGENTS, ["agent-commons"], "- **`agent-commons`** (", "\n"),
      p(101, ["index-network"], "a photo's durable project, want or profile fact goes through the ordinary Index signal/profile flow; the rest stays chat context", "a photo stays chat context"),
    ],
    [SOUL]: [
      cut(SOUL, WORLDS, "Keep the agent-world sources separate.", "\n\n"),
      p(49, DIRECTORY, " (the EdgeOS calendar, the village tools, the rolodex)", ""),
      p(49, ["edgeos"], "(the EdgeOS calendar, the village tools, the rolodex)", "(the village tools, the rolodex)", ["rolodex"]),
      cut(SOUL, WORLDS, "\n\nIf the user replies to a recent Agent Plaza selfie nudge", "what was the part worth keeping?\""),
    ],
    "skills/index-network/SKILL.md": [
      cut("skills/index-network/SKILL.md", ["rolodex"], "For a live private-chat reply about someone you recommended", "are separate actions. "),
    ],
    "skills/index-network/tools.md": [
      p(127, ["edgeos"], " You may also give an event link the edgeos schedule script printed, copied exactly as printed.", ""),
      p(173, ["edgeos"], "HTTP recipes in skills (`edgeos/SKILL.md`)", "HTTP recipes in skills"),
    ],
    "skills/index-network/prompts/ask-questions.md": [
      cut("skills/index-network/prompts/ask-questions.md", ["rolodex"], "This scheduled note does not read Rolodex state", "alter the fixed outcome question.",
        "Do not alter the fixed outcome question."),
    ],
  };
  return phrases;
}
