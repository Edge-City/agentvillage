#!/usr/bin/env bun
/**
 * Build deterministic source context for the daily morning brief.
 *
 * The prepare script writes the final prose, but this module owns the
 * mechanical fetching/ranking pieces: admin announcements, today's EdgeOS
 * highlighted events, interest-fill events, local user-model snippets, and
 * Index MCP people/community cards (direct MCP fetch when configured, with a
 * transcript fallback for tests/recovery).
 *
 * Usage (from $HERMES_HOME):
 *   bun skills/index-network/scripts/build-daily-brief-context.ts \
 *     --opportunities-file memory/digest-opportunities.txt \
 *     --state-file memory/heartbeat-state.json \
 *     --out memory/daily-brief-context.json
 *
 * A `--date` earlier than today's village date is a read-only rerun for
 * delivery state: the delivery log is not pruned.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  type DeliveryLog,
  type PendingListing,
  OPPORTUNITY_DELIVERY_KEY,
  applyCooldown,
  compareForDelivery,
  deliveryClock,
  deliveryLogChanged,
  isBackDated,
  pendingListing,
  pruneDeliveryLog,
  readDeliveryLog,
} from "./delivery-state";
import { DEFAULT_AUDIENCE, DEFAULT_COMMUNITY_TIMEZONE, communityAudience, communityTimeZone } from "./community";
import { callIndexTool, indexMcpUrl, toolJsonArray, toolJsonObject } from "./index-mcp";
import { envOrDotenv } from "./proactive-text";
import { writeStateFile } from "./state-file";
import { DEFAULT_COMMUNITY_NAME, communityName } from "../../agent-profile/scripts/box-community";
import { zoneLabel } from "../../edgeos/scripts/events";

/**
 * Resolve the Index API key.
 *
 * Agent-run code never has `INDEX_API_KEY` in its environment: the av-approval
 * plugin's credential custody strips it from every terminal, cron-script and
 * execute_code child (plugins/av-approval/_custody.py), and Hermes's cron
 * scripts did not reliably carry it before that either. So the persisted
 * $HERMES_HOME/.env, written during tenant provisioning, is the normal source;
 * the environment wins only where something still sets it (a local run).
 */
export function resolveIndexApiKey(): string | undefined {
  const fromEnv = process.env.INDEX_API_KEY?.trim();
  if (fromEnv) return fromEnv;

  const hermesHome = process.env.HERMES_HOME?.trim() || process.cwd();
  const envFile = join(hermesHome, ".env");
  if (!existsSync(envFile)) return undefined;

  try {
    for (const line of readFileSync(envFile, "utf8").split("\n")) {
      const match = line.match(/^\s*(?:export\s+)?INDEX_API_KEY\s*=\s*(.*)$/);
      if (!match?.[1]) continue;
      const value = match[1].trim().replace(/^["']|["']$/g, "");
      if (value) return value;
    }
  } catch {
    // unreadable .env — treat as unavailable
  }
  return undefined;
}

const DEFAULT_EDGEOS_BASE = "https://api.edgeos.world/api/v1";
/** EdgeOS base URL: `$EDGEOS_API_BASE` (local dev points it at a tunnel), else production. */
export function edgeosBase(): string {
  return (process.env.EDGEOS_API_BASE?.trim() || DEFAULT_EDGEOS_BASE).replace(/\/+$/, "");
}
/**
 * The community's zone (AV_COMMUNITY_TIMEZONE; unset: Asia/Kolkata, Edge City India 2026 — Mandrem, Goa).
 * All brief/cron day boundaries and displayed times use this zone.
 */
const VILLAGE_TZ = communityTimeZone();

const EDGE_TAGS = [
  "Consciousness",
  "Health & Longevity",
  "Wellbeing",
  "Bio & Neuro",
  "AI",
  "Governance & Coordination",
  "Hard Tech",
  "Privacy",
  "d/acc",
  "Art & Culture",
  "Decentralized Tech",
  "Creative AI & Technologies",
  "Spatial Computing",
  "New Urbanism",
  "Education",
  "Energy & Climate",
  "Food Systems",
];

/**
 * The words that suggest each tag, matched as whole words (keywordPattern):
 * case-insensitive, no letter or digit directly before or after, an optional
 * plural `s`, and a space inside a keyword standing for any run of spaces,
 * hyphens or underscores. A tag's own name always counts as one of its words.
 *
 * DATA-372: no keyword may be a short word that ordinary prose is full of
 * (the bare `ar` tagged "We are here" as Spatial Computing; `bio` is the
 * profile blurb, `lab` any lab result), and none may be a word this product
 * itself puts into every resident's memory (`agent`, `network` from Index
 * Network, `city` from Edge City, `consent` from research consent), or every
 * tenant gets the same tags. The short ones left (`ai`, `xr`, `vr`, `zk`,
 * `p2p`) are not English words.
 *
 * Whole words lose the derived and compound forms a substring caught, and a
 * resident types an interest in their own words, so those forms are listed
 * outright (healthcare, cybersecurity, musician, ...): DATA-372 S1.
 */
export const TAG_KEYWORDS: Record<string, string[]> = {
  "Health & Longevity": ["health", "healthcare", "healthtech", "longevity", "aging", "wellness", "medicine", "biotech"],
  "Bio & Neuro": [
    "biology",
    "biotechnology",
    "biohacking",
    "neuro",
    "neurotech",
    "neurology",
    "neuroscience",
    "neuroscientist",
    "brain",
    "buck institute",
  ],
  AI: ["ai", "artificial intelligence", "ai agent", "llm", "machine learning", "model", "automation"],
  "Governance & Coordination": ["governance", "coordination", "collective", "decision making", "polis"],
  "Hard Tech": ["hardware", "robotics", "manufacturing", "hard tech", "engineering"],
  Privacy: ["privacy", "security", "cybersecurity", "cryptography", "zero knowledge", "zk"],
  "Decentralized Tech": ["decentralized", "protocol", "crypto", "cryptocurrency", "web3", "p2p"],
  "Creative AI & Technologies": ["creative", "art", "design", "designer", "media", "generative"],
  "Spatial Computing": [
    "spatial",
    "spatial computing",
    "xr",
    "vr",
    "augmented reality",
    "virtual reality",
    "mixed reality",
    "ar headset",
    "ar glasses",
    "metaverse",
  ],
  "New Urbanism": ["urban", "urbanism", "urbanist", "town planning", "city building", "housing", "real estate"],
  Education: ["education", "learning", "school", "children", "kids"],
  "Energy & Climate": ["energy", "climate", "climatetech", "solar", "carbon", "environment"],
  "Food Systems": ["food", "agriculture", "farming", "nutrition", "nutritionist"],
  Consciousness: ["consciousness", "meditation", "mindfulness", "meaning"],
  Wellbeing: ["wellbeing", "fitness", "workout", "sauna", "breathwork"],
  "d/acc": ["d/acc", "defensive acceleration", "biosecurity"],
  "Art & Culture": ["art", "artist", "culture", "music", "musician", "film", "filmmaker", "storytelling"],
};

/**
 * A whole stated interest that names a tag on its own but is too short or too
 * common to be a keyword in prose (DATA-372 S1). Matched only against a whole
 * entry of the profile's interests, after NFKC, lower case and trimming.
 */
export const STATED_ALIASES: Record<string, string> = {
  ar: "Spatial Computing",
  agents: "AI",
  cities: "New Urbanism",
  blockchain: "Decentralized Tech",
  decentralised: "Decentralized Tech",
  decentralized: "Decentralized Tech",
};

function aliasKey(entry: string): string {
  return entry.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

/** Phrases removed before matching: they hold a keyword but say nothing about an interest. */
const NOT_INTEREST_PHRASES = /state[\s_-]+of[\s_-]+the[\s_-]+art/giu;

const keywordPatterns = new Map<string, RegExp>();

/**
 * A keyword as a whole-word pattern (DATA-372). Boundaries are letters and
 * digits in any script: anything else (space, punctuation, `-`, `/`, `_`)
 * separates words, so "AI/ML", "AI-first" and "my_ai_notes" all hold "ai",
 * while "said", "are" and "start" hold no keyword. An `s` may follow
 * ("headsets", "protocols"). A space in a keyword matches any run of spaces,
 * hyphens and underscores ("machine-learning").
 */
export function keywordPattern(keyword: string): RegExp {
  const key = keyword.toLowerCase().trim();
  let pattern = keywordPatterns.get(key);
  if (!pattern) {
    const body = key
      .split(/\s+/)
      .map((part) => part.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&"))
      .join("[\\s_-]+");
    pattern = new RegExp(`(?<![\\p{L}\\p{N}])${body}s?(?![\\p{L}\\p{N}])`, "iu");
    keywordPatterns.set(key, pattern);
  }
  return pattern;
}

/** The keyword occurs in the text as a whole word (keywordPattern). */
export function hasKeyword(text: string, keyword: string): boolean {
  return keywordPattern(keyword).test(text);
}

function tagKeywords(tag: string): string[] {
  return [tag.toLowerCase(), ...(TAG_KEYWORDS[tag] ?? [])];
}

const INTERNAL_VISIBLE_WORD_PATTERN = /\b(?:bias|intents?|signals?|index|opportunit(?:y|ies)|match(?:es|ing)?|networking)\b/i;

export interface DailyBriefWeather {
  forecast: string;
  emoji: string;
  source: "open-meteo" | "unavailable";
}

export interface BriefAnnouncement {
  id?: string;
  body: string;
  priority?: number;
}

export interface BriefEvent {
  id?: string;
  title: string;
  startTime: string;
  endTime?: string | null;
  timeLocal: string;
  venue?: string | null;
  eventUrl?: string | null;
  tags: string[];
  highlighted: boolean;
  reasonHint: string;
}

export interface BriefQuestion {
  id: string;
  title: string;
  prompt: string;
  mode: string;
}

export interface BriefOpportunity {
  name: string;
  mainText?: string;
  status?: string;
  profileUrl?: string;
  acceptUrl?: string;
  /** Deep-link to the A2A negotiation trace that produced this opportunity. */
  negotiationUrl?: string;
  feedCategory?: string;
  opportunityId?: string;
  /** Counterpart user id, when the tool returned one or a `/u/<uuid>` profile URL. */
  userId?: string;
  /** Signal id, when the tool returned one. */
  intentId?: string;
  /**
   * M2b: the resident's OWN intent ids Index says this opportunity was matched
   * on, for the evening outcome ask (outcome-ask.ts `intentionLink`). No
   * parser sets it today: the `list_opportunities` row (verified 2026-10-03 against
   * the recorded Index reply fixture in tests/fixtures) carries no intent reference,
   * and `intentId` above is not used for this because nothing says whose
   * signal it names (a peer's would credit the wrong intention). Set it only
   * from a field Index documents as the viewer's matched intent(s), and not
   * before the data side has settled how it reads a plugin-observed
   * intention link (docs/design/outcome-ask.md §8). Even then it reaches the
   * stage only once outcome-ask.ts STAGE_FORMAT_V2 is on.
   */
  matchedIntentIds?: string[];
  /**
   * INDEX-COMMS A: the resident's OWN intent text for this card, for a
   * message's `you.intent` (proactive.ts matchFacts, cleaned and scanned
   * there). No parser sets it today. TODO(INDEX-COMMS): set it once a
   * verified Index read links a card to the resident's intent: neither the
   * `list_opportunities` row (no intent id) nor the `list_intents` row (no
   * opportunity id) carries the link in the recorded fixture; the control
   * plane joins them with one REST read per intent (`GET
   * /api/intents/:id/opportunities`, CP-191), which is outside the overlay's
   * verified MCP contract. Never guessed from the resident's intent list.
   */
  matchedIntentText?: string;
  /** `https://index.network/u/<userId>`. */
  userUrl?: string;
  /** `https://index.network/o/<opportunityId>`. */
  opportunityUrl?: string;
  /** `https://index.network/i/<intentId>`. */
  intentUrl?: string;
  /** Short label from `list_opportunities`. */
  headline?: string;
  /** App state word, such as "waiting on you". */
  stateLabel?: string;
  confidence?: number;
  /** Cooldown re-show — the user has already seen this card in a previous digest. */
  redelivery?: boolean;
  /**
   * Index's `negotiating: true` on a pending card. Its meaning is an open
   * question with Index; until it is answered the card is treated as not
   * waiting on the resident (see awaitsResident in delivery-state.ts).
   */
  negotiating?: boolean;
  /**
   * DATA-430: the card's deadline, as a canonical ISO instant, only when
   * Index's row carries an ISO date-time `expiresAt` (parseExpiresAt). Index
   * serves no deadline on any route the box uses today (Index main 61b71ac,
   * read 2026-10-09: the opportunities table's nullable `expires_at` is set
   * by nothing and returned by no route), so this is absent in production;
   * the field name is the control plane's assumption from Index's table and
   * web type. Never computed or invented.
   */
  respondBy?: string;
}

export interface BriefUserModel {
  phrases: string[];
  /** Village tags for picking events and notes: from the stated interests when there are any, else from the memory files. */
  interestTags: string[];
  /**
   * DATA-372: the interests the resident stated in their profile
   * (av-profile.json), deduplicated, in their order: the brief's
   * `you.interests`, exactly. When empty, the brief names no interest
   * (interestTags only pick events and notes).
   */
  statedInterests?: string[];
  /**
   * Where interestTags came from: the profile, the Context tags' stated items (when the profile
   * states none; proactive.ts contextInterestsFor), the memory files (event picks and notes only),
   * or nowhere.
   */
  interestSource?: InterestSource;
}

export type InterestSource = "profile" | "context" | "memory" | "none";

export interface DailyBriefContext {
  date: string;
  displayDate: string;
  timezone: string;
  announcements: BriefAnnouncement[];
  rsvpEvents: BriefEvent[];
  highlightedEvents: BriefEvent[];
  interestEvents: BriefEvent[];
  opportunities: BriefOpportunity[];
  connectionOpportunities: BriefOpportunity[];
  communityOpportunities: BriefOpportunity[];
  /**
   * Direct conversations still waiting on the user that are not offered today
   * because they were already shown recently or as often as they will be.
   */
  connectionsStillWaiting: number;
  /**
   * True when today's pending list was read but may have been cut short (a
   * full page), so cards beyond it were not considered. connectionsStillWaiting
   * is then 0: no count, and no claim that nothing new is waiting.
   */
  moreWaitingThanListed: boolean;
  /**
   * How many direct conversations waiting on the user are eligible to be
   * offered today (not already sent today, not in their cooldown, not out of
   * showings): a count only, for the morning brief (DATA-314). A lower bound
   * when moreWaitingThanListed is true; null when today's list could not be read.
   */
  eligibleMatchCount: number | null;
  userModel: BriefUserModel;
  weather?: DailyBriefWeather;
  questions?: BriefQuestion[];
  diagnostics: {
    announcementsSource: "control-plane" | "unavailable";
    calendarSource: "edgeos" | "unavailable";
    rsvpSource: "edgeos" | "unavailable";
    opportunitySource: "mcp" | "file" | "unavailable";
    questionSource?: "mcp" | "unavailable";
    weatherSource?: "open-meteo" | "nws" | "unavailable";
    /** True only when today's discovery run finished. */
    dreamingFresh?: boolean;
    warnings: string[];
    interestTags: string[];
    /** DATA-372: profile (stated interests), context (the Context tags' stated items), memory (extracted from the memory files) or none. */
    interestSource?: InterestSource;
  };
}

const HIGHLIGHTED_EVENT_LIMIT = 6;
const DISCOVERY_EVENT_TARGET = 6;
const RSVP_EVENT_LIMIT = 6;
/** Days a delivered question stays out of the digest before being re-offered. */
export const QUESTION_COOLDOWN_DAYS = 3;
/** Direct conversations included in the morning brief. */
export const MORNING_CONNECTION_LIMIT = 3;
/** Community asks included in the morning brief. */
export const MORNING_COMMUNITY_LIMIT = 3;
const INDEX_WEB = "https://index.network";
const USER_ID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const ENTITY_ID = /^[A-Za-z0-9_-]+$/;
const OPPORTUNITY_STATE: Record<string, string> = {
  pending: "waiting on you",
  negotiating: "agents talking",
  accepted: "connected",
  rejected: "passed",
  expired: "expired",
};

type EdgeEvent = Record<string, unknown> & {
  id?: string;
  title?: string;
  start_time?: string;
  end_time?: string | null;
  tags?: string[];
  highlighted?: boolean;
  venue_title?: string | null;
  custom_location_name?: string | null;
  host_display_name?: string | null;
};

/** The real village day now (deliveryClock), whatever date a run was given. */
export function realVillageDate(): string {
  return villageDate(deliveryClock.now());
}

export function villageDate(now = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: VILLAGE_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const lookup = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${lookup.year}-${lookup.month}-${lookup.day}`;
}

function parseDateParts(date: string): { year: number; month: number; day: number } {
  const match = date.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) throw new Error(`expected YYYY-MM-DD date, got ${date}`);
  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
}

function addDays(date: string, days: number): string {
  const { year, month, day } = parseDateParts(date);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function timeZoneOffsetMs(instant: Date): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: VILLAGE_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(instant);
  const lookup = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const zonedAsUtc = Date.UTC(
    Number(lookup.year),
    Number(lookup.month) - 1,
    Number(lookup.day),
    Number(lookup.hour),
    Number(lookup.minute),
    Number(lookup.second),
  );
  return zonedAsUtc - instant.getTime();
}

function villageLocalTimeToUtc(date: string, hour = 0): Date {
  const { year, month, day } = parseDateParts(date);
  const utcGuess = Date.UTC(year, month - 1, day, hour);
  const firstPass = new Date(utcGuess - timeZoneOffsetMs(new Date(utcGuess)));
  return new Date(utcGuess - timeZoneOffsetMs(firstPass));
}

export function displayDate(date: string): string {
  const d = villageLocalTimeToUtc(date, 12);
  return new Intl.DateTimeFormat("en-US", {
    timeZone: VILLAGE_TZ,
    weekday: "long",
    month: "long",
    day: "numeric",
  }).format(d);
}

export function villageDayBounds(date: string): { startIso: string; endIso: string } {
  const start = villageLocalTimeToUtc(date, 0);
  const end = villageLocalTimeToUtc(addDays(date, 1), 0);
  return { startIso: start.toISOString(), endIso: end.toISOString() };
}

/**
 * An event's start in the community's zone, where the event happens, with that
 * zone's label (`3:00 PM IST`; events.ts zoneLabel): a resident whose box runs
 * on another clock still reads the venue's time, never a converted one.
 */
export function formatVillageTime(iso: string): string {
  const d = new Date(iso);
  const time = new Intl.DateTimeFormat("en-US", {
    timeZone: VILLAGE_TZ,
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(d);
  return `${time} ${zoneLabel(VILLAGE_TZ, d)}`;
}

/**
 * The village tags a text suggests, best first (at most six): each tag scores
 * one per keyword found as a whole word (keywordPattern). The fallback when
 * the resident's profile states no interests (resolveInterests).
 */
export function extractInterestTags(text: string, bonus: ReadonlyMap<string, number> = new Map()): string[] {
  const haystack = text.replace(NOT_INTEREST_PHRASES, " ");
  const scored = EDGE_TAGS.map((tag) => {
    const keywords = new Set(tagKeywords(tag));
    const score = [...keywords].reduce((sum, keyword) => sum + (hasKeyword(haystack, keyword) ? 1 : 0), bonus.get(tag) ?? 0);
    return { tag, score };
  })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.tag.localeCompare(b.tag));
  return scored.map((entry) => entry.tag).slice(0, 6);
}

/**
 * The profile's interests as stated: trimmed, blank ones dropped, the second
 * of two that differ only in case or spacing dropped, in the profile's order.
 */
export function dedupeInterests(interests: readonly unknown[] | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of interests ?? []) {
    if (typeof raw !== "string") continue;
    const interest = raw.trim();
    const key = interest.normalize("NFKC").toLowerCase().replace(/\s+/g, " ");
    if (!interest || seen.has(key)) continue;
    seen.add(key);
    out.push(interest);
  }
  return out;
}

/**
 * DATA-372, profile first. When the resident stated interests in their
 * profile, those are what the brief names, and the village tags (for picking
 * events and notes) come from those words alone; the memory files are not
 * searched for tags. Only when the profile states none are the tags extracted
 * from the memory files, and then they only pick events and notes: the brief
 * names no interest (proactive.ts interestsView, DATA-372 B1). The caller may
 * pass the Context tags' stated items in the profile's place when the profile
 * states none (`statedFrom` "context"); they are then treated exactly as
 * stated interests, and the source says which, with one difference: Context
 * items are sentences that often suggest no village tag, so when they suggest
 * none the tags come from the memory files, as they did before (OV-251 S3).
 * The brief still names only the Context items.
 */
/**
 * The village tags the profile's stated interests suggest, for picking events:
 * the keywords over the stated words, plus one for each whole entry that is an
 * alias (STATED_ALIASES: "AR", "Agents", "Cities", ...).
 */
export function statedInterestTags(stated: readonly string[]): string[] {
  const bonus = new Map<string, number>();
  for (const entry of stated) {
    const tag = STATED_ALIASES[aliasKey(entry)];
    if (tag) bonus.set(tag, (bonus.get(tag) ?? 0) + 1);
  }
  return extractInterestTags(stated.join("\n"), bonus);
}

export function resolveInterests(
  stated: readonly unknown[] | undefined,
  memoryText: string,
  statedFrom: "profile" | "context" = "profile",
): { statedInterests: string[]; interestTags: string[]; interestSource: InterestSource } {
  const statedInterests = dedupeInterests(stated);
  if (statedInterests.length > 0) {
    const statedTags = statedInterestTags(statedInterests);
    const interestTags = statedTags.length === 0 && statedFrom === "context" ? extractInterestTags(memoryText) : statedTags;
    return { statedInterests, interestTags, interestSource: statedFrom };
  }
  const interestTags = extractInterestTags(memoryText);
  return { statedInterests, interestTags, interestSource: interestTags.length > 0 ? "memory" : "none" };
}

function stripMarkdownNoise(line: string): string {
  return line
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/^\s*[-*]\s+/, " ")
    .replace(/[`*_>#]+/g, " ")
    .replace(/\[[^\]]+\]\([^)]+\)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractUserModelPhrases(text: string, interestTags: string[]): string[] {
  const keywords = new Set<string>();
  for (const tag of interestTags) {
    for (const keyword of tagKeywords(tag)) keywords.add(keyword.toLowerCase());
  }
  if (keywords.size === 0) return [];

  const seen = new Set<string>();
  const phrases: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripMarkdownNoise(rawLine);
    if (line.length < 8 || line.length > 180) continue;
    if (/^(date|tags?|notes?|memory|user|today)\s*:/i.test(line)) continue;
    const lower = line.toLowerCase();
    if (INTERNAL_VISIBLE_WORD_PATTERN.test(lower)) continue;
    const scanned = lower.replace(NOT_INTEREST_PHRASES, " ");
    if (![...keywords].some((keyword) => hasKeyword(scanned, keyword))) continue;
    const sentence = line.split(/(?<=[.!?])\s+/)[0]?.trim() ?? line;
    const phrase = sentence.length > 120 ? `${sentence.slice(0, 119).trimEnd()}…` : sentence;
    const key = phrase.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    phrases.push(phrase);
    if (phrases.length >= 3) break;
  }
  return phrases;
}

function eventVenue(event: EdgeEvent): string | null {
  return event.venue_title ?? event.custom_location_name ?? null;
}

/**
 * The portal events base: `AV_PORTAL_URL` from the process environment, else
 * `$HERMES_HOME/.env` (cron scripts may not inherit it), the same read as the
 * trigger's portalBase (B1-fix2 R8). Without a trailing slash; null when unset.
 */
export function portalEventsBase(): string | null {
  const home = process.env.HERMES_HOME?.trim() || process.cwd();
  return envOrDotenv("AV_PORTAL_URL", home).replace(/\/+$/, "") || null;
}

function eventUrl(event: EdgeEvent): string | null {
  const base = portalEventsBase();
  return base && event.id ? `${base}/${event.id}` : null;
}

function eventScore(event: EdgeEvent, interestTags: string[]): number {
  const tags = Array.isArray(event.tags) ? event.tags : [];
  const title = String(event.title ?? "").toLowerCase();
  let score = 0;
  for (const tag of interestTags) {
    if (tags.includes(tag)) score += 3;
    for (const keyword of TAG_KEYWORDS[tag] ?? []) {
      if (hasKeyword(title, keyword)) score += 1;
    }
  }
  return score;
}

function toBriefEvent(event: EdgeEvent, reasonHint: string): BriefEvent | null {
  if (!event.title || !event.start_time) return null;
  return {
    id: event.id,
    title: event.title,
    startTime: event.start_time,
    endTime: event.end_time,
    timeLocal: formatVillageTime(event.start_time),
    venue: eventVenue(event),
    eventUrl: eventUrl(event),
    tags: Array.isArray(event.tags) ? event.tags : [],
    highlighted: event.highlighted === true,
    reasonHint,
  };
}

/** The calendar's entries that name a start that can be read: one that cannot be placed in the day is left out, never the others with it. */
function withReadableStart(events: readonly (EdgeEvent | null)[]): EdgeEvent[] {
  return events.filter((event): event is EdgeEvent => typeof event?.start_time === "string" && !Number.isNaN(Date.parse(event.start_time)));
}

export function selectEvents(events: EdgeEvent[], interestTags: string[]): { highlightedEvents: BriefEvent[]; interestEvents: BriefEvent[] } {
  const byStart = withReadableStart(events).sort((a, b) => String(a.start_time ?? "").localeCompare(String(b.start_time ?? "")));
  const highlightedEvents = byStart
    .filter((event) => event.highlighted === true)
    .map((event) => toBriefEvent(event, "Highlighted by the EdgeOS calendar."))
    .filter((event): event is BriefEvent => Boolean(event))
    .slice(0, HIGHLIGHTED_EVENT_LIMIT);

  const used = new Set(highlightedEvents.map((event) => event.id ?? `${event.title}:${event.startTime}`));
  const scored = byStart
    .filter((event) => !used.has(event.id ?? `${event.title}:${event.start_time}`))
    .map((event) => ({ event, score: eventScore(event, interestTags) }))
    .sort((a, b) => b.score - a.score || String(a.event.start_time ?? "").localeCompare(String(b.event.start_time ?? "")));

  const fillCount = Math.max(0, DISCOVERY_EVENT_TARGET - highlightedEvents.length);
  const interestEvents = scored
    .filter((entry) => highlightedEvents.length === 0 || entry.score > 0)
    .slice(0, fillCount)
    .map((entry) =>
      toBriefEvent(
        entry.event,
        entry.score > 0 ? "Selected because it overlaps with the user's known interests." : "Useful village event today.",
      ),
    )
    .filter((event): event is BriefEvent => Boolean(event));

  return { highlightedEvents, interestEvents };
}

function decodeJsonStringLiteral(raw: string): string | null {
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return null;
  }
}

function extractMessageFieldFromMalformedJson(text: string): string | null {
  const match = text.match(/"message"\s*:\s*"((?:\\.|[^"\\])*)"/s);
  if (!match) return null;
  return decodeJsonStringLiteral(match[1]);
}

function unwrapOpportunityTranscript(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return text;
  try {
    const parsed = JSON.parse(trimmed) as {
      message?: unknown;
      data?: { message?: unknown };
    };
    const message = typeof parsed.data?.message === "string"
      ? parsed.data.message
      : typeof parsed.message === "string"
        ? parsed.message
        : "";
    return message || text;
  } catch {
    return extractMessageFieldFromMalformedJson(trimmed) ?? text;
  }
}

export function parseOpportunityTranscript(text: string): BriefOpportunity[] {
  const transcript = unwrapOpportunityTranscript(text);
  const cards: BriefOpportunity[] = [];
  let current: BriefOpportunity | null = null;

  const flush = () => {
    if (current?.name) cards.push(current);
    current = null;
  };

  for (const rawLine of transcript.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    const header = line.match(/^\d+\.\s+(.+)$/);
    if (header) {
      flush();
      current = { name: header[1].trim() };
      continue;
    }
    if (!current) continue;

    const marker = line.trim().match(/^<!--\s*digest-opportunity:id=([^\s>]+)\s*-->$/);
    if (marker) {
      current.opportunityId = marker[1];
      continue;
    }

    const field = line.trim().match(/^(status|profileUrl|acceptUrl|negotiationUrl|feedCategory|opportunityId|userId|intentId|confidence|redelivery):\s*(.+)$/);
    if (field) {
      const key = field[1] as keyof BriefOpportunity;
      if (key === "confidence") {
        const val = parseFloat(field[2].trim());
        if (!isNaN(val)) current[key] = val;
      } else if (key === "redelivery") {
        current.redelivery = field[2].trim() === "true";
      } else {
        current[key] = field[2].trim();
      }
      continue;
    }

    const body = line.trim();
    if (body && !body.startsWith("Summarize ") && !body.startsWith("For each ")) {
      current.mainText = current.mainText ? `${current.mainText} ${body}` : body;
    }
  }
  flush();
  return cards;
}

export function filterDedupedOpportunities(opportunities: BriefOpportunity[], deliveredIds: Set<string>): BriefOpportunity[] {
  return opportunities.filter((opp) => !opp.opportunityId || !deliveredIds.has(opp.opportunityId));
}

/**
 * Statuses a digest card may carry and still be actionable for the recipient.
 * Live `list_opportunities` cards that are waiting on the user are `pending`.
 * `draft` and `latent` stay so older transcript files still render. Anything
 * else — notably `negotiating` (agents still talking), `stalled`, `expired`,
 * `rejected`, and `accepted` — stays out of the morning brief.
 */
const ACTIONABLE_DIGEST_STATUSES = new Set(["draft", "pending", "latent"]);

/**
 * Drop cards whose status is present and not digest-actionable.
 *
 * Cards with a missing status are kept: the fresh MCP path is already
 * status-filtered server-side, and legacy `--opportunities-file` transcripts
 * may predate the `status:` field — dropping them wholesale would silently
 * empty the brief. The guard exists chiefly for the file-replay path, where a
 * stale snapshot can carry cards that stalled/expired after it was written.
 */
export function filterActionableOpportunities(opportunities: BriefOpportunity[]): BriefOpportunity[] {
  return opportunities.filter(
    (opp) => !opp.status || ACTIONABLE_DIGEST_STATUSES.has(opp.status.trim().toLowerCase()),
  );
}

/**
 * Cards never shown before cards shown on an earlier day (oldest showing
 * first; see compareForDelivery), then fresh cards before cooldown re-shows,
 * then highest confidence. Stable for ties, so live Index cards keep Index's
 * order.
 */
export function selectMorningConnections(opportunities: BriefOpportunity[], log: DeliveryLog = {}): BriefOpportunity[] {
  const byDelivery = compareForDelivery(log);
  return opportunities
    .filter((opp) => opp.feedCategory === "connection")
    .sort((a, b) => {
      const delivery = byDelivery(a, b);
      if (delivery !== 0) return delivery;
      if (Boolean(a.redelivery) !== Boolean(b.redelivery)) return a.redelivery ? 1 : -1;
      return (b.confidence ?? 0) - (a.confidence ?? 0);
    })
    .slice(0, MORNING_CONNECTION_LIMIT);
}

function userIdFromProfile(url?: string): string | undefined {
  if (!url) return undefined;
  try {
    const id = new URL(url).pathname.match(/^\/u\/([0-9a-fA-F-]{36})\/?$/)?.[1];
    return id && USER_ID.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

/** An Index page link of one kind: `/o/` opportunity, `/u/` person, `/i/` signal. */
const INDEX_LINK = /^https:\/\/index\.network\/([oui])\/[A-Za-z0-9_-]+$/;
const ACCEPT_TOKEN = /^[A-Za-z0-9_-]{1,256}$/;

/**
 * A signed Index accept link. Query is reduced to `action`, `viewer`, and `sig`.
 * `surface` is left off; the link plugin adds it.
 */
export function acceptLink(supplied: unknown, opportunityId?: string): string | undefined {
  if (typeof supplied !== "string" || !supplied.startsWith("https://")) return undefined;
  let url: URL;
  try {
    url = new URL(supplied);
  } catch {
    return undefined;
  }
  const host = url.hostname.toLowerCase();
  if (host !== "index.network" && !host.endsWith(".index.network")) return undefined;
  const id = url.pathname.match(/^\/o\/([A-Za-z0-9_-]{1,128})\/?$/)?.[1];
  if (!id || !ENTITY_ID.test(id) || (opportunityId && id !== opportunityId)) return undefined;
  const viewer = url.searchParams.get("viewer") ?? "";
  const sig = url.searchParams.get("sig") ?? "";
  if (url.searchParams.get("action") !== "accept" || !ACCEPT_TOKEN.test(viewer) || !ACCEPT_TOKEN.test(sig)) return undefined;
  return `https://${host}/o/${id}?action=accept&viewer=${encodeURIComponent(viewer)}&sig=${encodeURIComponent(sig)}`;
}

/** A supplied link kept only when it is an Index link of this kind; else rebuilt from a valid id; else none. */
export function indexLink(kind: "o" | "u" | "i", supplied: string | undefined, id: string | undefined): string | undefined {
  if (typeof supplied === "string" && supplied.match(INDEX_LINK)?.[1] === kind) return supplied;
  return id && ENTITY_ID.test(id) ? `${INDEX_WEB}/${kind}/${id}` : undefined;
}

function setOrDrop<K extends keyof BriefOpportunity>(card: BriefOpportunity, key: K, value: BriefOpportunity[K] | undefined): void {
  if (value === undefined) delete card[key];
  else card[key] = value;
}

/**
 * Attach Index web links from ids the tool already returned. Every path that
 * emits a card (brief, drop, evening card, follow-up) goes through here, so
 * this is the one place a link or id from Index is checked: a link that is
 * not an Index page of its kind is rebuilt from a valid id or dropped, and an
 * id that is not a valid id is dropped.
 */
export function attachIndexLinks(opp: BriefOpportunity): BriefOpportunity {
  const next = { ...opp };
  const profileUrl = indexLink("u", opp.profileUrl, undefined);
  const userId = opp.userId && USER_ID.test(opp.userId) ? opp.userId : userIdFromProfile(profileUrl);
  const opportunityId = opp.opportunityId && ENTITY_ID.test(opp.opportunityId) ? opp.opportunityId : undefined;
  const intentId = opp.intentId && ENTITY_ID.test(opp.intentId) ? opp.intentId : undefined;
  setOrDrop(next, "profileUrl", profileUrl);
  setOrDrop(next, "userId", userId);
  setOrDrop(next, "opportunityId", opportunityId);
  setOrDrop(next, "intentId", intentId);
  setOrDrop(next, "userUrl", indexLink("u", opp.userUrl, userId));
  setOrDrop(next, "opportunityUrl", indexLink("o", opp.opportunityUrl, opportunityId));
  setOrDrop(next, "acceptUrl", acceptLink(opp.acceptUrl, opportunityId));
  setOrDrop(next, "intentUrl", indexLink("i", opp.intentUrl, intentId));
  return next;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

const ISO_DATE_TIME = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|([+-])(\d{2}):(\d{2}))$/;

/**
 * DATA-430: a row's `expiresAt` as a canonical ISO instant when it is a
 * string holding an ISO date-time with a zone (`Z` or an offset up to
 * ±14:00) whose calendar date and time are real: the instant, shifted back
 * by its offset, must re-format to the same date, hour, minute and second
 * (N3: `2026-02-30` or `T24:00` would otherwise roll over). Any other
 * shape (absent, null, a number, a date alone, no zone, garbage) is
 * undefined. Tolerant: never throws, never drops the card.
 */
export function parseExpiresAt(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 40) return undefined;
  const match = ISO_DATE_TIME.exec(value);
  if (!match) return undefined;
  const [, date, hh, mm, ss = "00", sign, oh = "00", om = "00"] = match;
  if (Number(oh) * 60 + Number(om) > 14 * 60 || Number(om) > 59) return undefined;
  const at = Date.parse(value);
  if (Number.isNaN(at)) return undefined;
  const offsetMs = (sign === "-" ? -1 : 1) * (Number(oh) * 60 + Number(om)) * 60_000;
  const wall = new Date(at + offsetMs).toISOString();
  return wall.slice(0, 19) === `${date}T${hh}:${mm}:${ss}` ? new Date(at).toISOString() : undefined;
}

function listedCard(row: Record<string, unknown>): BriefOpportunity | null {
  const peer = asRecord(row.peer);
  const name = typeof peer?.name === "string" ? peer.name.trim() : "";
  if (!name) return null;
  const headline = typeof row.headline === "string" ? row.headline.trim() : "";
  const summary = typeof row.summary === "string" ? row.summary.trim() : "";
  const status = typeof row.status === "string" ? row.status.trim() : "";
  const viewerRole = typeof row.viewerRole === "string" ? row.viewerRole : "";
  const userUrl = typeof peer?.url === "string" ? peer.url : undefined;
  const opportunityUrl = typeof row.url === "string" ? row.url : undefined;
  const acceptUrl = acceptLink(row.acceptUrl, typeof row.id === "string" ? row.id : undefined);
  const userId = typeof peer?.userId === "string" ? peer.userId : undefined;
  const opportunityId = typeof row.id === "string" ? row.id : undefined;
  const negotiating = row.negotiating === true;
  const respondBy = parseExpiresAt(row.expiresAt);
  return {
    name,
    headline: headline || undefined,
    mainText: summary || headline || "New match",
    status: status || undefined,
    stateLabel: OPPORTUNITY_STATE[negotiating ? "negotiating" : status.toLowerCase()],
    userUrl,
    opportunityUrl,
    ...(acceptUrl ? { acceptUrl } : {}),
    userId,
    opportunityId,
    profileUrl: userUrl,
    feedCategory: viewerRole === "agent" ? "connector-flow" : "connection",
    ...(negotiating ? { negotiating: true } : {}),
    ...(respondBy ? { respondBy } : {}),
  };
}

/**
 * Read a `list_opportunities` result: a markdown lead, then JSON
 * `{ success, opportunities: [...], pagination }` (an empty array when nothing
 * is waiting). Throws `mcp-tool-error` on `success: false` and `mcp-unparsed`
 * when the object or the array is missing, so a failure is never "no cards".
 */
export function parseListedOpportunities(text: string): BriefOpportunity[] {
  return parseListedOpportunitiesCounted(text).cards;
}

/** Warning code for Index cards dropped because their id is missing or not a valid id. */
export const UNIDENTIFIED_CARD_CODE = "mcp-card-unidentified";

/**
 * parseListedOpportunities, plus how many cards were dropped whole because
 * their opportunity id is missing or not a valid id: such a card could not be
 * deduped or marked, so it never reaches selection on any path. Also returns
 * how many rows the list held and the valid id of every row that is pending
 * (or carries no status), for the delivery log's pruning.
 */
export function parseListedOpportunitiesCounted(text: string): {
  cards: BriefOpportunity[];
  unidentified: number;
  rowCount: number;
  pendingIds: string[];
} {
  const rows = toolJsonArray(text, "opportunities");
  const records = rows
    .map((row) => asRecord(row))
    .filter((row): row is Record<string, unknown> => Boolean(row));
  const cards = records
    .map(listedCard)
    .filter((card): card is BriefOpportunity => Boolean(card));
  const identified = cards.filter((card) => card.opportunityId !== undefined && ENTITY_ID.test(card.opportunityId));
  const pendingIds = records.flatMap((row) => {
    const status = typeof row.status === "string" ? row.status.trim().toLowerCase() : "";
    return typeof row.id === "string" && ENTITY_ID.test(row.id) && (status === "" || status === "pending") ? [row.id] : [];
  });
  return { cards: identified, unidentified: cards.length - identified.length, rowCount: rows.length, pendingIds };
}

export async function readDreamingDate(stateFile: string): Promise<string | undefined> {
  try {
    const parsed = JSON.parse(await Bun.file(stateFile).text()) as { dreaming?: { lastRunDate?: unknown } };
    return typeof parsed.dreaming?.lastRunDate === "string" ? parsed.dreaming.lastRunDate : undefined;
  } catch {
    return undefined;
  }
}

export async function writeDreamingDate(stateFile: string, date: string): Promise<void> {
  let parsed: Record<string, unknown> = {};
  try {
    const raw = JSON.parse(await Bun.file(stateFile).text()) as unknown;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) parsed = raw as Record<string, unknown>;
  } catch {
    // missing state starts as an empty object
  }
  const dreaming = parsed.dreaming && typeof parsed.dreaming === "object" && !Array.isArray(parsed.dreaming)
    ? { ...(parsed.dreaming as Record<string, unknown>) }
    : {};
  dreaming.lastRunDate = date;
  parsed.dreaming = dreaming;
  writeStateFile(stateFile, parsed);
}

async function readIfExists(path: string): Promise<string> {
  try {
    return await Bun.file(path).text();
  } catch {
    return "";
  }
}

async function readDeliveredIds(stateFile: string, date: string): Promise<Set<string>> {
  try {
    const raw = await Bun.file(stateFile).text();
    const parsed = JSON.parse(raw) as { deliveredToday?: { date?: string; ids?: unknown } };
    if (parsed.deliveredToday?.date === date && Array.isArray(parsed.deliveredToday.ids)) {
      return new Set(parsed.deliveredToday.ids.filter((id): id is string => typeof id === "string"));
    }
  } catch {
    // missing/malformed state should not block the brief
  }
  return new Set();
}

/** The delivery log in the state file; a missing or malformed file reads as an empty log. */
async function readDeliveryLogFile(stateFile: string, date: string): Promise<DeliveryLog> {
  try {
    const parsed = asRecord(JSON.parse(await Bun.file(stateFile).text()));
    return parsed ? readDeliveryLog(parsed, date, realVillageDate()) : {};
  } catch {
    return {};
  }
}

/**
 * After a successful read of the pending list, drop log entries the read
 * shows are finished. Writes only when the file already holds a log and the
 * prune changes it; a missing or malformed file is left alone, and nothing
 * else in the file changes. A back-dated run writes nothing.
 */
export async function pruneDeliveryLogFile(stateFile: string, date: string, listing: PendingListing): Promise<void> {
  const realToday = realVillageDate();
  if (isBackDated(date, realToday)) return;
  let state: Record<string, unknown> | null;
  try {
    state = asRecord(JSON.parse(await Bun.file(stateFile).text()));
  } catch {
    return;
  }
  if (!state || state[OPPORTUNITY_DELIVERY_KEY] === undefined) return;
  const pruned = pruneDeliveryLog(readDeliveryLog(state, date, realToday), date, listing);
  if (!deliveryLogChanged(state, pruned)) return;
  state[OPPORTUNITY_DELIVERY_KEY] = pruned;
  writeStateFile(stateFile, state);
}

/** Whole days from `earlier` to `later` (both YYYY-MM-DD); negative when `earlier` is after `later`. */
function daysBetween(earlier: string, later: string): number {
  const a = parseDateParts(earlier);
  const b = parseDateParts(later);
  const ms = Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day);
  return Math.floor(ms / 86_400_000);
}

/**
 * Drop questions delivered within the last QUESTION_COOLDOWN_DAYS days.
 * A question with a future-dated delivery entry (clock skew) is also dropped —
 * never re-spam on ambiguity. Undelivered questions always pass.
 */
export function filterCooldownQuestions(
  questions: BriefQuestion[],
  delivery: Record<string, string>,
  date: string,
): BriefQuestion[] {
  return questions.filter((q) => {
    const deliveredOn = delivery[q.id];
    if (!deliveredOn) return true;
    return daysBetween(deliveredOn, date) >= QUESTION_COOLDOWN_DAYS;
  });
}

/**
 * Whether this box is an Edge City India box: nothing on it names another community. Each of the four names one on
 * some box the others miss: the installer's `--community-name`; the zone (communityTimeZone); `AV_COMMUNITY_ID`, which
 * the control plane writes only for another community; and the box image's community record (communityAudience).
 */
function indiaBox(home: string): boolean {
  return communityName(home) === DEFAULT_COMMUNITY_NAME
    && VILLAGE_TZ === DEFAULT_COMMUNITY_TIMEZONE
    && !envOrDotenv("AV_COMMUNITY_ID", home)
    && communityAudience() === DEFAULT_AUDIENCE;
}

/**
 * The place the brief's weather is for: `AV_COMMUNITY_WEATHER_PLACE`, as `latitude,longitude` in decimal degrees.
 * Unset, Mandrem on an Edge City India box; any other box, and a value that is not a place, throws, so that brief has
 * no weather rather than another place's.
 */
function weatherPlace(): { latitude: number; longitude: number } {
  const home = process.env.HERMES_HOME?.trim() || process.cwd();
  const set = envOrDotenv(WEATHER_PLACE_VAR, home);
  if (!set) {
    if (indiaBox(home)) return MANDREM;
    throw new Error(`${WEATHER_PLACE_VAR} is not set for this community`);
  }
  const [, latitude, longitude] = (/^(-?\d{1,2}(?:\.\d+)?), ?(-?\d{1,3}(?:\.\d+)?)$/.exec(set) ?? []).map(Number);
  if (latitude === undefined || longitude === undefined || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
    throw new Error(`${WEATHER_PLACE_VAR} is not latitude,longitude in decimal degrees`);
  }
  return { latitude, longitude };
}

async function fetchOpenMeteoWeather(date: string): Promise<DailyBriefWeather> {
  const { latitude, longitude } = weatherPlace();
  const params = new URLSearchParams({
    latitude: String(latitude),
    longitude: String(longitude),
    daily: "temperature_2m_max,weather_code",
    temperature_unit: "celsius",
    timezone: VILLAGE_TZ,
    start_date: date,
    end_date: date,
  });
  const res = await fetch(`https://api.open-meteo.com/v1/forecast?${params.toString()}`, { signal: AbortSignal.timeout(sourceLimits.optionalMs) });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  const data = (await res.json()) as {
    daily?: { temperature_2m_max?: number[]; weather_code?: number[] };
  };
  const high = data.daily?.temperature_2m_max?.[0];
  const code = data.daily?.weather_code?.[0];
  if (high == null || code == null) throw new Error("missing daily forecast data");
  const mapping = WEATHER_CODE_MAP[code] ?? { description: "mixed conditions", emoji: "🌤️" };
  return {
    forecast: `Expect ${mapping.description} and a high of ${Math.round(high)}°C`,
    emoji: mapping.emoji,
    source: "open-meteo",
  };
}

async function fetchWeather(date: string, warnings: string[]): Promise<DailyBriefWeather> {
  try {
    return await fetchOpenMeteoWeather(date);
  } catch (err) {
    warnings.push(`open-meteo weather unavailable: ${err instanceof Error ? err.message : String(err)}`);
    return { forecast: "", emoji: "", source: "unavailable" };
  }
}

async function fetchAnnouncements(date: string, warnings: string[]): Promise<{ source: "control-plane" | "unavailable"; announcements: BriefAnnouncement[] }> {
  const base = process.env.EDGE_AGENT_CONTROL_PLANE_URL?.replace(/\/$/, "");
  const token = process.env.ADMIN_TOKEN;
  if (!base || !token) return { source: "unavailable", announcements: [] };
  try {
    const res = await fetch(`${base}/brief/announcements?date=${encodeURIComponent(date)}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(sourceLimits.optionalMs),
    });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    const data = (await res.json()) as { announcements?: Array<{ id?: string; body?: string; priority?: number }> };
    return {
      source: "control-plane",
      announcements: (data.announcements ?? [])
        .filter((item) => typeof item.body === "string" && item.body.trim())
        .map((item) => ({ id: item.id, body: item.body!.trim(), priority: item.priority })),
    };
  } catch (err) {
    warnings.push(`announcements unavailable: ${err instanceof Error ? err.message : String(err)}`);
    return { source: "unavailable", announcements: [] };
  }
}

async function fetchEvents(date: string, interestTags: string[], warnings: string[]): Promise<{ source: "edgeos" | "unavailable"; highlightedEvents: BriefEvent[]; interestEvents: BriefEvent[] }> {
  const token = process.env.EDGEOS_API_KEY;
  const popupId = process.env.AV_POPUP_ID?.trim();
  if (!token || !popupId) return { source: "unavailable", highlightedEvents: [], interestEvents: [] };
  const { startIso, endIso } = villageDayBounds(date);
  const params = new URLSearchParams({
    popup_id: popupId,
    event_status: "published",
    start_after: startIso,
    start_before: endIso,
    limit: "100",
  });
  try {
    const res = await fetch(`${edgeosBase()}/events/portal/events?${params.toString()}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(sourceLimits.optionalMs),
    });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    const data = (await res.json()) as { results?: EdgeEvent[] };
    const { highlightedEvents, interestEvents } = selectEvents(data.results ?? [], interestTags);
    return { source: "edgeos", highlightedEvents, interestEvents };
  } catch (err) {
    warnings.push(`calendar unavailable: ${err instanceof Error ? err.message : String(err)}`);
    return { source: "unavailable", highlightedEvents: [], interestEvents: [] };
  }
}

async function fetchRsvps(date: string, warnings: string[]): Promise<{ source: "edgeos" | "unavailable"; rsvpEvents: BriefEvent[] }> {
  const token = process.env.EDGEOS_API_KEY;
  const popupId = process.env.AV_POPUP_ID?.trim();
  if (!token || !popupId) return { source: "unavailable", rsvpEvents: [] };
  const { startIso, endIso } = villageDayBounds(date);
  const params = new URLSearchParams({
    popup_id: popupId,
    event_status: "published",
    rsvped_only: "true",
    start_after: startIso,
    start_before: endIso,
    limit: "100",
  });
  try {
    const res = await fetch(`${edgeosBase()}/events/portal/events?${params.toString()}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(sourceLimits.optionalMs),
    });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    const data = (await res.json()) as { results?: EdgeEvent[] };
    const rsvpEvents = withReadableStart(data.results ?? [])
      .sort((a, b) => String(a.start_time ?? "").localeCompare(String(b.start_time ?? "")))
      .map((event) => toBriefEvent(event, "You RSVPed to this."))
      .filter((event): event is BriefEvent => Boolean(event))
      .slice(0, RSVP_EVENT_LIMIT);
    return { source: "edgeos", rsvpEvents };
  } catch (err) {
    warnings.push(`rsvps unavailable: ${err instanceof Error ? err.message : String(err)}`);
    return { source: "unavailable", rsvpEvents: [] };
  }
}

/**
 * Each optional source (weather, announcements, the calendar, RSVPs) gets
 * this long; a slow one degrades to "unavailable" and the brief goes out
 * without it (DATA-314).
 */
export const sourceLimits = { optionalMs: 8_000 };

/** Mandrem, Goa, India — Edge City India 2026 location: the weather's place on an Edge City India box (weatherPlace). */
const MANDREM = { latitude: 15.66, longitude: 73.71 };
const WEATHER_PLACE_VAR = "AV_COMMUNITY_WEATHER_PLACE";

/**
 * Map WMO weather codes to human-readable descriptions and emojis.
 * https://www.nodc.noaa.gov/archive/arc0021/0002199/1.1/data/0-data/HTML/WMO-CODE/WMO4677.HTM
 */
const WEATHER_CODE_MAP: Record<number, { description: string; emoji: string }> = {
  0: { description: "sunshine all day", emoji: "☀️" },
  1: { description: "mostly clear skies", emoji: "🌤️" },
  2: { description: "partly cloudy skies", emoji: "⛅" },
  3: { description: "overcast skies", emoji: "☁️" },
  45: { description: "fog", emoji: "🌫️" },
  48: { description: "depositing rime fog", emoji: "🌫️" },
  51: { description: "light drizzle", emoji: "🌧️" },
  53: { description: "moderate drizzle", emoji: "🌧️" },
  55: { description: "dense drizzle", emoji: "🌧️" },
  56: { description: "light freezing drizzle", emoji: "🌧️" },
  57: { description: "dense freezing drizzle", emoji: "🌧️" },
  61: { description: "light rain", emoji: "🌧️" },
  63: { description: "moderate rain", emoji: "🌧️" },
  65: { description: "heavy rain", emoji: "🌧️" },
  66: { description: "light freezing rain", emoji: "🌧️" },
  67: { description: "heavy freezing rain", emoji: "🌧️" },
  71: { description: "light snow", emoji: "❄️" },
  73: { description: "moderate snow", emoji: "❄️" },
  75: { description: "heavy snow", emoji: "❄️" },
  77: { description: "snow grains", emoji: "❄️" },
  80: { description: "rain showers", emoji: "🌦️" },
  81: { description: "moderate rain showers", emoji: "🌦️" },
  82: { description: "violent rain showers", emoji: "🌦️" },
  85: { description: "light snow showers", emoji: "🌨️" },
  86: { description: "heavy snow showers", emoji: "🌨️" },
  95: { description: "thunderstorms", emoji: "⛈️" },
  96: { description: "thunderstorms with light hail", emoji: "⛈️" },
  99: { description: "thunderstorms with heavy hail", emoji: "⛈️" },
};

function argValue(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
}

/**
 * Fetch opportunities by calling Index `list_opportunities` directly.
 * Pending cards are the ones waiting on the user. The tool returns a markdown
 * lead plus JSON cards (`url`, `peer.url`, `headline`, `summary`). Any failure
 * throws (see parseListedOpportunities); an empty array is the only "none".
 */
export async function fetchOpportunitiesFromMcp(opts: {
  apiKey: string;
  mcpUrl: string;
}): Promise<BriefOpportunity[]> {
  return (await listOpportunitiesFromMcp(opts)).cards;
}

/**
 * The page size every path asks Index for when it lists opportunities (the
 * brief, the drops, the evening card and the follow-up). Index accepts 50.
 */
export const PENDING_LIST_LIMIT = 50;

/**
 * fetchOpportunitiesFromMcp, plus the count of cards dropped for a missing or
 * invalid id, and what the read says about the pending list (for pruning the
 * delivery log; see pendingListing).
 */
export async function listOpportunitiesFromMcp(opts: {
  apiKey: string;
  mcpUrl: string;
}): Promise<{ cards: BriefOpportunity[]; unidentified: number; listing: PendingListing }> {
  const text = await callIndexTool(opts, "list_opportunities", { statuses: ["pending"], limit: PENDING_LIST_LIMIT });
  const root = toolJsonObject(text)?.root;
  if (root?.success === false) {
    const errorText = typeof root.error === "string" ? root.error : "";
    const messageText = typeof root.message === "string" ? root.message : "";
    if (/onboarding required|not completed onboarding/i.test(`${errorText}\n${messageText}`)) {
      throw new Error("setup required before people suggestions");
    }
  }
  const { cards, unidentified, rowCount, pendingIds } = parseListedOpportunitiesCounted(text);
  return {
    cards,
    unidentified,
    listing: pendingListing({ pendingIds, rowCount, requestedLimit: PENDING_LIST_LIMIT, pagination: root?.pagination }),
  };
}

export async function buildDailyBriefContext(options: {
  date?: string;
  stateFile?: string;
  opportunitiesFile?: string;
  userFiles?: string[];
  /** DATA-372: the profile's interests (av-profile.json); when not empty, the memory files are not searched for tags. */
  statedInterests?: string[];
  /** Where statedInterests came from: the profile (default), or the Context tags when the profile states none. */
  statedFrom?: "profile" | "context";
} = {}): Promise<DailyBriefContext> {
  const date = options.date ?? villageDate();
  const warnings: string[] = [];
  const userFiles = options.userFiles ?? ["USER.md", "MEMORY.md", `memory/${date}.md`];
  const interestText = (await Promise.all(userFiles.map(readIfExists))).join("\n");
  const { statedInterests, interestTags, interestSource } = resolveInterests(options.statedInterests, interestText, options.statedFrom);
  const userModel: BriefUserModel = {
    phrases: extractUserModelPhrases(interestText, interestTags),
    interestTags,
    statedInterests,
    interestSource,
  };

  // The optional sources run in parallel with the Index read below, each
  // time-boxed (sourceLimits.optionalMs; Index calls 20 s), so the slowest
  // one bounds the build rather than their sum (DATA-314).
  const optionalSources = Promise.all([
    fetchAnnouncements(date, warnings),
    fetchEvents(date, interestTags, warnings),
    fetchRsvps(date, warnings),
    fetchWeather(date, warnings),
  ]);

  let opportunities: BriefOpportunity[] = [];
  let opportunitySource: "mcp" | "file" | "unavailable" = "unavailable";
  let dreamingFresh = false;
  let deliveryLog: DeliveryLog = {};
  let listingComplete = true;

  const apiKey = resolveIndexApiKey();
  const mcpUrl = indexMcpUrl();
  const stateFile = options.stateFile ?? "memory/heartbeat-state.json";

  if (apiKey) {
    try {
      const deliveredIds = await readDeliveredIds(stateFile, date);
      const storedLog = await readDeliveryLogFile(stateFile, date);
      const { cards: fetched, unidentified, listing } = await listOpportunitiesFromMcp({ apiKey, mcpUrl });
      deliveryLog = pruneDeliveryLog(storedLog, date, listing);
      listingComplete = listing.complete;
      if (unidentified > 0) warnings.push(`dropped ${unidentified} opportunity card(s): ${UNIDENTIFIED_CARD_CODE}`);
      const deduped = filterDedupedOpportunities(fetched, deliveredIds);
      opportunities = filterActionableOpportunities(deduped);
      if (opportunities.length < deduped.length) {
        warnings.push(
          `dropped ${deduped.length - opportunities.length} non-actionable opportunity card(s) (status outside draft/pending/latent)`,
        );
      }
      opportunitySource = "mcp";
      dreamingFresh = true;
      if ((await readDreamingDate(stateFile)) !== date && (existsSync(stateFile) || existsSync(dirname(stateFile)))) {
        try {
          await writeDreamingDate(stateFile, date);
        } catch (err) {
          warnings.push(`dreaming state not written: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      try {
        await pruneDeliveryLogFile(stateFile, date, listing);
      } catch (err) {
        warnings.push(`delivery state not pruned: ${err instanceof Error ? err.message : String(err)}`);
      }
    } catch (err) {
      warnings.push(`opportunities MCP unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (options.opportunitiesFile) {
    const transcript = await readIfExists(options.opportunitiesFile);
    if (transcript.trim()) {
      opportunitySource = "file";
      const deliveredIds = await readDeliveredIds(stateFile, date);
      deliveryLog = pruneDeliveryLog(await readDeliveryLogFile(stateFile, date), date, null);
      const deduped = filterDedupedOpportunities(parseOpportunityTranscript(transcript), deliveredIds);
      opportunities = filterActionableOpportunities(deduped);
      if (opportunities.length < deduped.length) {
        warnings.push(
          `dropped ${deduped.length - opportunities.length} non-actionable opportunity card(s) (status outside draft/pending/latent)`,
        );
      }
    }
  }

  const [announcementResult, eventResult, rsvpResult, weather] = await optionalSources;

  const questions: BriefQuestion[] = [];
  const questionSource: "mcp" | "unavailable" = "unavailable";

  // Cards shown on an earlier day wait out the cooldown; see delivery-state.ts.
  // Recorded as shown only by the send, from the cards the staged body names.
  const { eligible, held } = applyCooldown(opportunities, deliveryLog, date);
  const connectionOpportunities = selectMorningConnections(eligible, deliveryLog).map(attachIndexLinks);
  // `eligible` is already in delivery order: never shown first, then the oldest showing.
  const communityOpportunities = eligible
    .filter((opp) => opp.feedCategory === "connector-flow")
    .slice(0, MORNING_COMMUNITY_LIMIT)
    .map(attachIndexLinks);
  // Only a complete read can say how many are still waiting, or that nothing is new.
  const connectionsStillWaiting = listingComplete ? held.filter((opp) => opp.feedCategory === "connection").length : 0;
  const moreWaitingThanListed = !listingComplete;

  return {
    date,
    displayDate: displayDate(date),
    timezone: VILLAGE_TZ,
    announcements: announcementResult.announcements,
    rsvpEvents: rsvpResult.rsvpEvents,
    highlightedEvents: eventResult.highlightedEvents,
    interestEvents: eventResult.interestEvents,
    opportunities: [...connectionOpportunities, ...communityOpportunities],
    connectionOpportunities,
    communityOpportunities,
    connectionsStillWaiting,
    moreWaitingThanListed,
    eligibleMatchCount: opportunitySource === "unavailable" ? null : eligible.filter((opp) => opp.feedCategory === "connection").length,
    userModel,
    weather: weather.source !== "unavailable" ? weather : undefined,
    questions,
    diagnostics: {
      announcementsSource: announcementResult.source,
      calendarSource: eventResult.source,
      rsvpSource: rsvpResult.source,
      opportunitySource,
      questionSource,
      weatherSource: weather.source,
      dreamingFresh,
      warnings,
      interestTags,
      interestSource,
    },
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const context = await buildDailyBriefContext({
    date: argValue(args, "--date"),
    stateFile: argValue(args, "--state-file"),
    opportunitiesFile: argValue(args, "--opportunities-file"),
    userFiles: args.includes("--user-file")
      ? args
          .flatMap((arg, idx) => (arg === "--user-file" ? [args[idx + 1]] : []))
          .filter((path): path is string => Boolean(path))
      : undefined,
  });

  const json = `${JSON.stringify(context, null, 2)}\n`;
  const out = argValue(args, "--out");
  if (out) {
    await Bun.write(out, json);
  } else {
    process.stdout.write(json);
  }
}

if (import.meta.main) {
  await main();
}
