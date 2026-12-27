import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";

import { hermesHome } from "./paths";
import { SLEEP_MODE_ENV, TRUTHY, dotenvFileValue, dotenvValue, sleepModeOn } from "./sleep_switch";
import { COMMUNITY_TIMEZONE_VAR, DEFAULT_COMMUNITY_TIMEZONE, communityTimeZone, communityTimeZoneRaw, refusedCommunityTimeZone } from "../skills/index-network/scripts/community";

const DEFAULT_MODEL_MAX_TOKENS = 4096;

/**
 * LLM-429: the one Hermes fallback route the installer manages (`configureModelFallback`), the
 * only place this model string lives in the overlay. luna is the control plane's code default
 * (`DEFAULT_MODEL`, control-plane/src/tenants.js:291), a model every box can call through its own
 * OpenRouter key: that key restricts no model (the control plane's `HERMES_MODEL_ALLOWLIST` gates
 * only the per-tenant model PUT, tenant-model.js), and luna turns spend the key's lifetime limit
 * like any other. Why and the incident:
 * private/handover/lanes-intro/LLM-429.md.
 */
export const FALLBACK_PROVIDER = "openrouter";
export const FALLBACK_MODEL = "openai/gpt-6-luna";

/** `$HERMES_HOME/config.yaml` as a mapping (`{}` when absent or empty). Shared by the installer steps. */
export function readConfig(): Record<string, unknown> {
  const configPath = join(hermesHome(), "config.yaml");
  if (!existsSync(configPath)) return {};
  // An empty or comment-only file parses to null; every helper expects a mapping.
  return (YAML.parse(readFileSync(configPath, "utf8")) ?? {}) as Record<string, unknown>;
}

/**
 * The plain-scalar patterns YAML 1.1 resolves to something other than a string, taken from the
 * `yaml` package's own `yaml-1.1` schema: booleans (y, n, yes, no, on, off, true, false in their
 * case forms), null and `~`, 1.1 integers (`0b101`, `0755`, `1_000`, base-60 `22:00`), floats and
 * timestamps (`2026-10-08`). The merge key `<<` is not in the list (see `needsQuotes`).
 */
const YAML11_IMPLICIT: readonly RegExp[] = new YAML.Document(null, { version: "1.1" }).schema.tags.flatMap((tag) =>
  "test" in tag && tag.test instanceof RegExp && tag.default === true ? [tag.test] : [],
);

/**
 * PyYAML's own timestamp resolver (yaml/resolver.py), which is wider than the `yaml` package's 1.1
 * schema in two spots: a time-zone hour of one or two digits (`+35`, which PyYAML then refuses as an
 * offset, so the whole file is unreadable) and a fraction with no digits after the dot
 * (`10:00:00.`, read as a datetime). Refuter M1 (lanes-b3/DATA-434-refute.md).
 */
const PYYAML_TIMESTAMP =
  /^(?:[0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}(?:[Tt]|[ \t]+)[0-9]{1,2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]*)?(?:[ \t]*(?:Z|[-+][0-9]{1,2}(?::[0-9]{2})?))?)$/;

/**
 * Whether a string scalar must be quoted for PyYAML. Also `=` anywhere and `<<` as a value: PyYAML
 * resolves both bare words to tags `safe_load` cannot construct and refuses the whole file. A `<<`
 * key stays bare, as before, so a merge PyYAML performs is still a merge. A single-line string
 * holding a tab is quoted too: the `yaml` package emits it plain, and PyYAML and ruamel (Hermes's
 * writer) both refuse a tab inside a plain scalar, which makes the whole file unreadable. A
 * multi-line string is emitted as a block scalar, which both readers accept with tabs.
 */
function needsQuotes(value: string, isKey: boolean): boolean {
  if (value === "=" || (value === "<<" && !isKey)) return true;
  if (value.includes("\t") && !value.includes("\n")) return true;
  if (PYYAML_TIMESTAMP.test(value)) return true;
  return YAML11_IMPLICIT.some((re) => re.test(value));
}

/**
 * `doc` as config.yaml text (DATA-434). Hermes reads the file with PyYAML (YAML 1.1;
 * hermes_cli/config.py:436, utils.py `fast_safe_load`) while the `yaml` package writes YAML 1.2,
 * where only true/false/null are reserved; a string such as a resident's `/verbose` "off" came out
 * as the bare word `off`, which Hermes reads as boolean False and its next save writes as `false`.
 * So this is the package's YAML 1.2 dump (a string 1.2 would read as another type is quoted as
 * before) with every string, key or value, that YAML 1.1 would read as another type double-quoted
 * too; Hermes's own writer double-quotes the boolean and null words the same way (utils.py
 * `_rt_value`). Every string then reads back as itself under both readers, and nothing else
 * changes form. Not `version: "1.1"`: that writer drops the quotes from a string such as "0o755"
 * (a plain string to 1.1, an integer to `readConfig`'s 1.2 parse), so the next installer pass
 * would turn it into a number.
 */
export function dumpConfig(doc: Record<string, unknown>): string {
  const out = new YAML.Document(doc);
  YAML.visit(out, {
    Scalar(key, node) {
      if (typeof node.value === "string" && needsQuotes(node.value, key === "key")) node.type = "QUOTE_DOUBLE";
    },
  });
  return out.toString();
}

/** Write `$HERMES_HOME/config.yaml` from `doc` through `dumpConfig`, the one writer every installer step uses. */
export function writeConfig(doc: Record<string, unknown>): void {
  writeFileSync(join(hermesHome(), "config.yaml"), dumpConfig(doc));
}

function configuredMaxTokens(): number {
  const parsed = Number.parseInt(process.env.HERMES_MAX_TOKENS ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MODEL_MAX_TOKENS;
}

/** Point gateway / messaging CWD at `$HERMES_HOME` so `AGENTS.md` loads. */
export function setTerminalCwd(): void {
  const home = hermesHome();

  const doc = readConfig();

  const terminal = { ...((doc.terminal as Record<string, unknown>) ?? {}) };
  terminal.cwd = home;
  doc.terminal = terminal;

  writeConfig(doc);
  console.log(`→ set terminal.cwd to ${home}`);
}

/**
 * Configure Hermes speech-to-text so inbound voice notes are auto-transcribed
 * to text before reaching the agent. Uses Groq Whisper by default (fast, free
 * tier); the gateway reads the `GROQ_API_KEY` env var at runtime. The provider
 * is overridable via `STT_PROVIDER` for operators who prefer openai/local.
 *
 * Note: Hermes v2026.5.16 does NOT hand the agent a raw audio file path when
 * STT is disabled (it just refuses), so a real STT provider is required for
 * voice notes to work. Idempotent.
 */
export function configureStt(): void {
  const provider = process.env.STT_PROVIDER?.trim() || "groq";
  const doc = readConfig();
  const stt = { ...((doc.stt as Record<string, unknown>) ?? {}) };
  if (stt.enabled === true && stt.provider === provider) {
    console.log(`→ stt already enabled with provider "${provider}"`);
    return;
  }
  stt.enabled = true;
  stt.provider = provider;
  doc.stt = stt;
  writeConfig(doc);
  console.log(`→ enabled stt with provider "${provider}" (voice notes auto-transcribed)`);
}

/** Ensure hosted cron turns never inherit a provider's enormous output-token default. */
export function capModelMaxTokens(): void {
  const cap = configuredMaxTokens();
  const doc = readConfig();
  const rawModel = doc.model;
  let model: Record<string, unknown>;

  if (typeof rawModel === "string" && rawModel.trim()) {
    model = { default: rawModel.trim(), model: rawModel.trim() };
  } else if (rawModel && typeof rawModel === "object" && !Array.isArray(rawModel)) {
    model = { ...(rawModel as Record<string, unknown>) };
  } else {
    model = {};
  }

  const existing = Number.parseInt(String(model.max_tokens ?? ""), 10);
  if (!Number.isFinite(existing) || existing <= 0 || existing > cap) {
    model.max_tokens = cap;
  }

  doc.model = model;
  writeConfig(doc);
  console.log(`→ capped model.max_tokens at ${model.max_tokens}`);
}

/**
 * The turn model in config.yaml when config.yaml names none: `model.default` from the `HERMES_MODEL` line of
 * `$HERMES_HOME/.env` (last assignment wins, as python-dotenv reads it), the value the control plane writes there for
 * the tenant's model (tenants.js tenantEnv; on a Fly box flyBoxEnv's `.env`).
 *
 * Why: Hermes v2026.9.24's messaging gateway reads the turn model from config.yaml only (gateway/run.py:2919
 * `_resolve_gateway_model`: `model` as a string, else `model.default`, else `model.model`, else ""); it never reads
 * HERMES_MODEL. On Railway the control plane's model step writes `model.default` after the install (tenants.js
 * applyModelStep); a box that never gets that step (the Fly flight) calls the provider with model "" on every turn,
 * fails, and answers on the fallback route (`configureModelFallback`). Cron already falls back to HERMES_MODEL from
 * the environment (cron/scheduler.py:1590), so `cron.model` is not written here.
 *
 * Never overwrites a model: a non-empty `model` string, or a `model.default` / `model.model` that is a non-empty
 * string or any other non-null value, is left as is. Every other `model` key (`max_tokens`, `context_length`, ...) is
 * kept. No HERMES_MODEL line, or a blank one, leaves the file as it is, with a warning. A value holding a control
 * character is refused with a warning. The file is left alone, with a warning, when its top level is not a mapping or
 * holds a YAML merge key, or when `model` holds one or is not a string or a mapping. The value is never echoed onto
 * stdout. Idempotent: once written, the next run finds the model set and writes nothing.
 */
export function configureModelFromEnv(): void {
  const skip = (why: string): void => console.log(`→ warning: ${why}; left model.default unset`);
  const doc: unknown = readConfig();
  if (!isMapping(doc)) return skip("the top level of config.yaml is not a mapping");
  if ("<<" in doc) return skip(`YAML merge key "<<" at the top of config.yaml`);
  const raw = doc.model;
  const named = (v: unknown): boolean => (typeof v === "string" ? v.trim() !== "" : v !== undefined && v !== null);
  if (typeof raw === "string" && raw.trim() !== "") {
    console.log("→ config.yaml names a model; left as is");
    return;
  }
  if (raw !== undefined && raw !== null && typeof raw !== "string" && !isMapping(raw)) {
    return skip(`model is a ${Array.isArray(raw) ? "list" : typeof raw}, not a mapping`);
  }
  if (isMapping(raw)) {
    if ("<<" in raw) return skip(`YAML merge key "<<" under model`);
    if (named(raw.default) || named(raw.model)) {
      console.log("→ config.yaml names a model; left as is");
      return;
    }
  }
  const value = dotenvFileValue("HERMES_MODEL")?.trim() ?? "";
  if (value === "") {
    return skip("config.yaml names no model and $HERMES_HOME/.env has no HERMES_MODEL line (every turn falls back)");
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) return skip("$HERMES_HOME/.env HERMES_MODEL holds a control character");
  doc.model = { ...(isMapping(raw) ? raw : {}), default: value };
  writeConfig(doc);
  console.log("→ set model.default from $HERMES_HOME/.env HERMES_MODEL (config.yaml named no model; the gateway reads only config.yaml)");
}

/**
 * LLM-429: make sure top-level `fallback_providers` holds `{provider: openrouter, model:
 * openai/gpt-6-luna}` (`FALLBACK_PROVIDER` / `FALLBACK_MODEL`), so an error on the primary model
 * that Hermes marks for fallback (an upstream 429 is the common one, not the only one) answers that
 * turn on luna with no wait instead of up to two Retry-After waits and a dropped turn; and that
 * `agent.reasoning_overrides["openai/gpt-6-luna"]` is `false`, so luna turns run with reasoning off.
 * Paths are per Hermes v2026.9.24 (0.21.5):
 *
 * - Shape: what `hermes fallback add` appends, `{provider, model}` (hermes_cli/fallback_cmd.py:37-47,
 *   :189-191). No `api_key` or `base_url`: the openrouter route reads `OPENROUTER_API_KEY`, which
 *   the control plane already puts in the box's env (agent/auxiliary_client.py:2309-2317).
 * - When it fires: on any error Hermes marks for fallback, not only a 429. The common one: an
 *   OpenRouter "Provider returned error" 429 is `upstream_rate_limit`
 *   (agent/error_classifier.py:1050-1054); the eager-fallback step switches on that first error,
 *   before the retry wait (agent/turn_recovery.py:1826-1842, called at agent/turn_api_error.py:161;
 *   the wait is :391-398). The primary comes back on the first turn after the cooldown
 *   (agent/agent_runtime_helpers.py:1221-1317; cooldown agent/fallback_cooldown.py:45-76).
 * - Primary already luna: written anyway. Hermes skips a chain entry that is the backend that just
 *   failed (agent/chat_completion_helpers.py:1914-1926), and this step runs before the control
 *   plane's model step (tenants.js applyModelStep after INSTALL_CMD), so the installer cannot know
 *   the tenant's model; a per-tenant model change (PUT /tenants/:id/model) never reruns it (what
 *   that leaves for the reasoning override: `ensureFallbackReasoningOff`, ov#514 N2).
 * - The control plane's `hermes config set model` / `cron.model` rewrite single keys of the raw
 *   file and keep this one (hermes_cli/config.py:3532-3578; bare `model` goes to `model.default`,
 *   :3401-3410); this step rewrites only `fallback_providers`.
 *
 * - Reasoning off on luna (HOT-RASOOL, CLAIMS L26001): a luna turn with reasoning on stores luna's
 *   encrypted reasoning items in the session history; every later call to the primary model through
 *   OpenRouter then answers HTTP 400 ("encrypted reasoning ... from multiple providers"), which
 *   falls back to luna again, self-sustaining. On fallback activation Hermes re-resolves reasoning
 *   for the fallback model from config.yaml (agent/chat_completion_helpers.py:1956-1967 ->
 *   hermes_constants.resolve_reasoning_config :1415-1438): the per-model override wins over
 *   `agent.reasoning_effort`, YAML `false` parses to `{enabled: false}` (:1303-1325), and the
 *   OpenRouter wire then sends `reasoning: {enabled: false, effort: "none"}`
 *   (agent/transports/chat_completions.py:528), so a luna turn stores no reasoning items. The
 *   config is loaded at fallback time (no restart), and the primary model's reasoning is untouched,
 *   so the override is inert when no fallback fires. Sessions already poisoned still need /new.
 *   Other overrides and other `agent` keys are kept; a luna override with another value becomes
 *   `false` (a pin). `agent` or `agent.reasoning_overrides` that is not a mapping, or holds a YAML
 *   merge key, is left alone with a warning.
 *
 * An entry with the same provider and model (case and spaces aside, other keys ignored, like
 * Hermes's own duplicate check, fallback_cmd.py:186) counts as present. Entries a human added are
 * kept in order and luna is appended after them; nothing is ever removed. A single mapping (the
 * legacy one-entry shape Hermes also reads, hermes_cli/fallback_config.py:77-78) becomes a list
 * with that mapping first. The file is left alone, with a warning, when its top level is not a
 * mapping or holds a YAML merge key, or when `fallback_providers` is something else (a string, a
 * number). A config value is never echoed onto stdout. Idempotent: when luna is present and its
 * override is already `false` the file is not rewritten. The gateway re-reads the chain before
 * each turn, no restart needed
 * (gateway/run_config_loaders.py:516-553).
 */
export function configureModelFallback(): void {
  const key = "fallback_providers";
  const route = `${FALLBACK_PROVIDER} / ${FALLBACK_MODEL}`;
  const doc: unknown = readConfig();
  if (!isMapping(doc)) {
    console.log(`→ warning: the top level of config.yaml is not a mapping; left ${key} unset`);
    return;
  }
  if ("<<" in doc) {
    console.log(`→ warning: YAML merge key "<<" at the top of config.yaml; left ${key} unset (add ${route} by hand)`);
    return;
  }
  const raw = doc[key];
  let entries: unknown[];
  if (raw === undefined || raw === null) entries = [];
  else if (Array.isArray(raw)) entries = raw;
  else if (isMapping(raw)) entries = [raw];
  else {
    console.log(`→ warning: ${key} is a ${typeof raw}, not a list; left as is (add ${route} by hand)`);
    return;
  }
  const same = (value: unknown, want: string): boolean =>
    typeof value === "string" && value.trim().toLowerCase() === want.toLowerCase();
  const hasLuna = entries.some(
    (entry) => isMapping(entry) && same(entry.provider, FALLBACK_PROVIDER) && same(entry.model, FALLBACK_MODEL),
  );
  if (hasLuna) {
    console.log(`→ ${key} already has ${route}; left as is`);
  } else {
    doc[key] = [...entries, { provider: FALLBACK_PROVIDER, model: FALLBACK_MODEL }];
    if (entries.length === 0) {
      console.log(`→ set ${key}: [${route}] (an upstream 429 on the primary model answers that turn on luna, no wait; LLM-429)`);
    } else {
      const n = entries.length;
      console.log(`→ added ${route} to ${key} after ${n} existing ${n === 1 ? "entry" : "entries"}`);
    }
  }
  const reasoningChanged = ensureFallbackReasoningOff(doc);
  if (!hasLuna || reasoningChanged) writeConfig(doc);
}

/**
 * HOT-RASOOL (CLAIMS L26001): `agent.reasoning_overrides[FALLBACK_MODEL] = false` on `doc`, keeping
 * every other `agent` key and every other override. Returns true when `doc` changed; false when the
 * override was already `false`, when luna is the box's PRIMARY model and there was no `false` to
 * remove (below) (the override is per model,
 * not per fallback: it would turn reasoning off for every turn, and a luna-primary box has no
 * mixed-provider history to poison; review-b ov#514 S1), or when a non-mapping (or merge-keyed)
 * `agent` / `reasoning_overrides` was left alone with a warning. "Luna is the primary" means EITHER
 * model source names luna (ov#514 N1), because Hermes v2026.9.24 reads both, on different paths:
 *
 * - config.yaml `model` (a string, or `model.default`, else `model.model`): the messaging gateway
 *   (Telegram) reads only this, "single source of truth" (gateway/run.py:2919-2927
 *   `_resolve_gateway_model`, used per turn at gateway/run_turn.py:187); cron takes `cron.model`,
 *   else this, ahead of the env (cron/scheduler.py:1590, :1606-1614).
 * - `HERMES_MODEL` in `$HERMES_HOME/.env` (last assignment wins): the dashboard's app chat seeds a
 *   new session from it ahead of config.yaml (tui_gateway/server.py:1409-1417).
 *
 * The control plane writes both from one value (tenants.js applyModelStep), so they normally agree;
 * when they do not, a box with luna on either path is treated as luna-primary. The log line names
 * the source(s).
 *
 * On a luna-primary box an override that is exactly `false` is REMOVED (returns true), whoever set
 * it: it would turn reasoning off on every turn (the override is per model), the same capability
 * limit whether this step or a human wrote it. Any other luna value (true, an effort string, a
 * mapping) is left alone, as is a non-mapping or merge-keyed block; `reasoning_overrides` itself
 * is dropped only when the luna key was its last entry, and every other `agent` key is kept.
 *
 * Model switch after a run (ov#514 N2): the overlay has no step on the per-tenant model change.
 * PUT /tenants/:id/model runs the control plane's own commands (the .env HERMES_MODEL line and
 * `hermes config set model` / `cron.model`, tenants.js applyModelStep) and restarts the gateway;
 * the installer is not rerun. So a box switched to a luna primary AFTER this step wrote the
 * override keeps `reasoning_overrides[luna]: false` (reasoning off on every turn) until the next
 * roll reruns this step, which removes it; closing that gap at switch time is a control-plane
 * model-step change. A box switched FROM luna gets the override back on the next roll. See
 * `configureModelFallback`.
 */
function ensureFallbackReasoningOff(doc: Record<string, unknown>): boolean {
  const path = "agent.reasoning_overrides";
  const byHand = `set ${path}[${FALLBACK_MODEL}]: false by hand`;
  const kind = (value: unknown): string => (Array.isArray(value) ? "list" : typeof value);
  const isLuna = (model: string | undefined): boolean =>
    model !== undefined && model.trim().toLowerCase() === FALLBACK_MODEL.toLowerCase();
  const { env, config } = primaryModels(doc);
  const lunaSources = [
    ...(isLuna(env) ? ["$HERMES_HOME/.env HERMES_MODEL"] : []),
    ...(isLuna(config) ? ["config.yaml model"] : []),
  ];
  if (lunaSources.length > 0) {
    const sources = lunaSources.join(" and ");
    const lunaAgent = doc.agent;
    const lunaOverrides = isMapping(lunaAgent) && !("<<" in lunaAgent) ? lunaAgent.reasoning_overrides : undefined;
    if (isMapping(lunaOverrides) && !("<<" in lunaOverrides) && lunaOverrides[FALLBACK_MODEL] === false) {
      const { [FALLBACK_MODEL]: _removed, ...rest } = lunaOverrides;
      const nextAgent: Record<string, unknown> = { ...lunaAgent };
      if (Object.keys(rest).length > 0) nextAgent.reasoning_overrides = rest;
      else delete nextAgent.reasoning_overrides;
      doc.agent = nextAgent;
      console.log(`→ removed luna reasoning override (luna is primary: ${sources})`);
      return true;
    }
    console.log(
      `→ primary model is ${FALLBACK_MODEL} (${sources}); left ${path}[${FALLBACK_MODEL}] unset (nothing mixed to poison; HOT-RASOOL L26001)`,
    );
    return false;
  }
  const agent = doc.agent;
  if (agent !== undefined && agent !== null && !isMapping(agent)) {
    console.log(`→ warning: agent is a ${kind(agent)}, not a mapping; left ${path} unset (${byHand})`);
    return false;
  }
  const overrides = isMapping(agent) ? agent.reasoning_overrides : undefined;
  if (overrides !== undefined && overrides !== null && !isMapping(overrides)) {
    console.log(`→ warning: ${path} is a ${kind(overrides)}, not a mapping; left as is (${byHand})`);
    return false;
  }
  if ((isMapping(agent) && "<<" in agent) || (isMapping(overrides) && "<<" in overrides)) {
    console.log(`→ warning: YAML merge key "<<" in agent or ${path}; left as is (${byHand})`);
    return false;
  }
  if (isMapping(overrides) && overrides[FALLBACK_MODEL] === false) return false;
  doc.agent = {
    ...(isMapping(agent) ? agent : {}),
    reasoning_overrides: { ...(isMapping(overrides) ? overrides : {}), [FALLBACK_MODEL]: false },
  };
  console.log(`→ set ${path}[${FALLBACK_MODEL}]: false (luna turns store no encrypted reasoning; HOT-RASOOL L26001)`);
  return true;
}

/**
 * The box's primary model from each source Hermes reads (see `ensureFallbackReasoningOff`):
 * `env` = `HERMES_MODEL` from `$HERMES_HOME/.env` (last assignment wins, as python-dotenv does);
 * `config` = config.yaml `model` as a string, else its `default`, else its `model` key when a
 * mapping (gateway/run.py:2919-2927). Each is `undefined` when it names no model.
 */
function primaryModels(doc: Record<string, unknown>): { env: string | undefined; config: string | undefined } {
  const named = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);
  const env = named(dotenvFileValue("HERMES_MODEL"));
  const model = doc.model;
  let config = named(model);
  if (config === undefined && isMapping(model)) config = named(model.default) ?? named(model.model);
  return { env, config };
}

/**
 * Hosted Telegram: pairing codes, no restart pings, no approval prompts, and every message
 * stamped with the time it was sent. Idempotent.
 *
 * `gateway.message_timestamps.enabled: true` (AGENT-DATE): Hermes 0.21.5 keeps a continuing
 * session's system prompt byte for byte (agent/conversation_loop.py `_restore_or_build_system_prompt`),
 * so its "today's date" line is the day of the last rebuild, often days old in a Telegram chat.
 * With this on, the gateway prefixes each resident message in the model's context with
 * `[Mon 2026-10-12 09:17:05 IST]` in Hermes's zone (gateway/run_turn.py:1495, read per message;
 * gateway/run.py `_message_timestamps_enabled`; the stored transcript stays clean). Hermes's
 * default is off (hermes_cli/config_defaults.py:2168). This is a pin, like
 * `disableTelegramLinkPreviews`: a `false` set by hand, or the bare `message_timestamps: <bool>`
 * shorthand Hermes also reads, becomes `{ enabled: true }`; other keys in the block are kept.
 * AGENTS.md tells the agent to trust the stamp over the prompt's date.
 */
export function configureHostedGateway(): void {
  const doc = readConfig();

  const gateway = { ...((doc.gateway as Record<string, unknown>) ?? {}) };
  const pairing = { ...((gateway.pairing as Record<string, unknown>) ?? {}) };
  pairing.global_mode = "pair";
  gateway.pairing = pairing;
  const rawStamps = gateway.message_timestamps;
  if (rawStamps !== undefined && rawStamps !== null && !isMapping(rawStamps) && rawStamps !== true) {
    // R3 fix round 4 (output injection): a config value is never echoed onto the installer's stdout.
    console.log("→ gateway.message_timestamps was not a mapping; replaced with { enabled: true }");
  } else if (isMapping(rawStamps) && "enabled" in rawStamps && rawStamps.enabled !== true) {
    console.log("→ gateway.message_timestamps.enabled was not true; set to true");
  }
  gateway.message_timestamps = { ...(isMapping(rawStamps) ? rawStamps : {}), enabled: true };
  doc.gateway = gateway;

  const approvals = { ...((doc.approvals as Record<string, unknown>) ?? {}) };
  approvals.mode = false;
  doc.approvals = approvals;

  const platforms = { ...((doc.platforms as Record<string, unknown>) ?? {}) };
  const telegram = { ...((platforms.telegram as Record<string, unknown>) ?? {}) };
  telegram.gateway_restart_notification = false;
  platforms.telegram = telegram;
  doc.platforms = platforms;

  writeConfig(doc);
  console.log("→ hosted gateway: pairing mode, approvals off, no telegram restart pings, message timestamps on");
}

/**
 * `value` with its YAML merge key folded in as PyYAML merges it (constructor.py
 * `flatten_mapping`): the mapping's own keys win, then each merged mapping in
 * list order, each folded first. A new mapping; `value` and the merged ones are
 * not changed. Null when `<<` holds anything but a mapping or a list of
 * mappings (PyYAML refuses such a file).
 */
export function foldYamlMerges(value: Record<string, unknown>): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) if (key !== "<<") out[key] = item;
  if (!("<<" in value)) return out;
  const sources = Array.isArray(value["<<"]) ? value["<<"] : [value["<<"]];
  for (const source of sources) {
    const plain = isMapping(source) ? foldYamlMerges(source) : null;
    if (!plain) return null;
    for (const [key, item] of Object.entries(plain)) if (!(key in out)) out[key] = item;
  }
  return out;
}

/** Hermes `platforms.telegram.extra` key that decides whether a cold start discards the backlog. */
export const TELEGRAM_COLD_BOOT_KEY = "drop_pending_on_cold_boot";

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Keep residents' Telegram messages across a gateway restart: set
 * `platforms.telegram.extra.drop_pending_on_cold_boot: false`, so a cold start
 * reads the messages Telegram queued while the gateway was down (an update, a
 * roll, a crash restart) in order instead of discarding them. Hermes builds from
 * 2026-09-20 read the key (default `true`); older builds ignore it, since
 * `extra` is a free-form mapping the adapter reads with `.get`.
 *
 * Written only when the key is absent. A value an operator set by hand, under
 * `extra` or at the top of the `telegram` block (Hermes promotes top-level
 * platform keys into `extra`), is left as it is, whatever it is. The file is
 * also left alone, with a warning naming the path, when the top level,
 * `platforms`, `telegram` or `extra` exists but is not a mapping, or holds a
 * YAML merge key (`<<`): the `yaml` package reads `<<` as a literal key while
 * Hermes (PyYAML) merges it, so the presence check cannot see a merged-in value
 * and an explicit `extra` written beside a merge would replace the merged one in
 * Hermes. Idempotent: when nothing changes the file is not rewritten.
 *
 * v3 sleep mode (`sleep`, `AV_SLEEP_MODE` by default): the box is stopped most
 * of the day and the message that woke it is pending at the cold start, so the
 * key is forced `false`, over a hand-set value too (under `extra` and the
 * promoted copy), and in a top-level `telegram:` block, which Hermes reads
 * first. A YAML merge key on that path (the top level, `telegram`,
 * `platforms`, `platforms.telegram` and their `extra`) is first folded into
 * plain keys as PyYAML merges it (foldYamlMerges), so a value merged in is
 * forced too and nothing else Hermes reads changes; a `<<` PyYAML could not
 * merge (not a mapping) is left with the warning. No router `base_url` is
 * written: Hermes keeps polling Telegram itself.
 */
export function keepTelegramBacklogOnColdBoot(sleep: boolean = sleepModeOn()): void {
  const read: unknown = readConfig();
  const skip = (why: string): void =>
    console.log(`→ warning: ${why}; left ${TELEGRAM_COLD_BOOT_KEY} unset`);
  if (!isMapping(read)) return skip("the top level of config.yaml is not a mapping");
  // Under sleep mode a `<<` on the path is folded in (a new mapping, so an anchor's other users keep theirs).
  let folded = false;
  const fold = (value: Record<string, unknown>): Record<string, unknown> | null => {
    if (!sleep || !("<<" in value)) return value;
    const plain = foldYamlMerges(value);
    if (plain) folded = true;
    return plain;
  };
  const doc = fold(read);
  if (!doc) return skip(`YAML merge key "<<" at the top of config.yaml that is not a mapping`);

  // Each level may be absent or null (treated as empty); anything else must be a plain mapping.
  const section = (parent: Record<string, unknown>, key: string, path: string): Record<string, unknown> | string => {
    const value = parent[key] ?? {};
    if (!isMapping(value)) return `${path} is not a mapping`;
    const plain = fold(value);
    if (!plain || "<<" in plain) return `YAML merge key "<<" under ${path}; set it by hand if wanted`;
    if (plain !== value) parent[key] = plain;
    return plain;
  };
  const rawPlatforms = section(doc, "platforms", "platforms");
  if (typeof rawPlatforms === "string") return skip(rawPlatforms);
  const rawTelegram = section(rawPlatforms, "telegram", "platforms.telegram");
  if (typeof rawTelegram === "string") return skip(rawTelegram);
  const rawExtra = section(rawTelegram, "extra", "platforms.telegram.extra");
  if (typeof rawExtra === "string") return skip(rawExtra);

  const key = TELEGRAM_COLD_BOOT_KEY;
  // A top-level `telegram:` block is what Hermes reads first (gateway/config_loader.py:182-190 at
  // v2026.9.24), so under sleep mode its value is forced too: a warning alone would leave the
  // message that woke the box dropped. A block Hermes could not merge cleanly gets the warning.
  let topForced = false;
  if (sleep && isMapping(doc.telegram)) {
    // Copies (a `<<` folded in), so a mapping an anchor shares is not changed for its other users.
    const top = ("<<" in doc.telegram ? fold(doc.telegram) : { ...doc.telegram }) ?? doc.telegram;
    if (isMapping(top.extra)) top.extra = ("<<" in top.extra ? fold(top.extra) : { ...top.extra }) ?? top.extra;
    doc.telegram = top;
    for (const [path, holder] of [["telegram", top], ["telegram.extra", isMapping(top.extra) ? top.extra : {}]] as const) {
      if (!(key in holder) || holder[key] === false) continue;
      if ("<<" in top || "<<" in holder) {
        console.log(`→ warning: ${path}.${key} is ${JSON.stringify(holder[key])} beside a YAML merge key; Hermes reads it first, set it to false by hand (sleep mode)`);
        continue;
      }
      console.log(`→ set ${path}.${key}: false (sleep mode: Hermes reads the top-level block first; it was ${JSON.stringify(holder[key])})`);
      holder[key] = false;
      topForced = true;
    }
  }
  const promotedStale = sleep && key in rawTelegram && rawTelegram[key] !== false;
  if (key in rawExtra || key in rawTelegram) {
    if (!sleep || (rawExtra[key] === false && !promotedStale)) {
      if (topForced || folded) writeConfig(doc);
      if (folded) console.log(`→ folded YAML merge keys on the telegram path into plain keys (sleep mode)`);
      console.log(`→ telegram ${key} already set; left as is`);
      return;
    }
  }

  const telegram: Record<string, unknown> = { ...rawTelegram, extra: { ...rawExtra, [key]: false } };
  if (promotedStale) telegram[key] = false;
  doc.platforms = { ...rawPlatforms, telegram };
  writeConfig(doc);
  const forced = sleep && (key in rawExtra || promotedStale) ? " (sleep mode: forced over the value that was set)" : "";
  console.log(`→ set platforms.telegram.extra.${key}: false (keep Telegram backlog across restarts)${forced}`);
}

/** The idle tail under sleep mode: Hermes's scale-to-zero idle timeout, in minutes, from the install's own environment. */
export const IDLE_TAIL_ENV = "AV_IDLE_TAIL_MIN";
export const DEFAULT_IDLE_TAIL_MIN = 2;
const IDLE_TAIL_MAX_MIN = 120;

/**
 * v3 sleep mode only: `gateway.scale_to_zero.idle_timeout_minutes`, how long Hermes waits with nothing to do before it
 * suspends its own box (gateway/scale_to_zero.py `parse_idle_timeout_seconds`, read at each idle check through
 * gateway/run_shutdown.py `_scale_to_zero_idle_timeout_seconds` at v2026.9.24). From `AV_IDLE_TAIL_MIN` in `env`
 * (the install's process environment, which on a v3 box is the machine's; `.env` is not read): a whole number from 1
 * to 120 is written; unset or empty writes 2 (Hermes's own default, and the Mox Fly path spec's tail); anything else
 * writes 2 with one warning line, which never prints the value. The other keys of `gateway` and of
 * `gateway.scale_to_zero` are kept; a `scale_to_zero` that is not a mapping is replaced, with a warning. When nothing
 * changes the file is not rewritten. With sleep mode off nothing is read or written.
 */
export function configureSleepIdleTail(sleep: boolean = sleepModeOn(), env: NodeJS.ProcessEnv = process.env): void {
  if (!sleep) return;
  const raw = (env[IDLE_TAIL_ENV] ?? "").trim() === "" ? "" : env[IDLE_TAIL_ENV]!;
  let minutes = DEFAULT_IDLE_TAIL_MIN;
  if (raw !== "") {
    if (/^[1-9][0-9]{0,2}$/.test(raw) && Number(raw) <= IDLE_TAIL_MAX_MIN) minutes = Number(raw);
    else console.log(`→ warning: ${IDLE_TAIL_ENV} is not a whole number from 1 to ${IDLE_TAIL_MAX_MIN}; gateway.scale_to_zero.idle_timeout_minutes set to ${DEFAULT_IDLE_TAIL_MIN}`);
  }
  const doc = readConfig();
  const gateway = isMapping(doc.gateway) ? { ...doc.gateway } : {};
  const rawTail = gateway.scale_to_zero;
  if (rawTail !== undefined && rawTail !== null && !isMapping(rawTail)) {
    console.log("→ warning: gateway.scale_to_zero was not a mapping; replaced with { idle_timeout_minutes }");
  }
  const tail = isMapping(rawTail) ? rawTail : {};
  if (isMapping(doc.gateway) && isMapping(rawTail) && tail.idle_timeout_minutes === minutes) {
    console.log(`→ gateway.scale_to_zero.idle_timeout_minutes already ${minutes} (sleep mode)`);
    return;
  }
  gateway.scale_to_zero = { ...tail, idle_timeout_minutes: minutes };
  doc.gateway = gateway;
  writeConfig(doc);
  console.log(`→ set gateway.scale_to_zero.idle_timeout_minutes: ${minutes} (sleep mode: the idle tail before the box suspends itself)`);
}

/** Hermes `platforms.telegram.extra` key that turns off Telegram's link previews on every outgoing message. */
export const TELEGRAM_LINK_PREVIEWS_KEY = "disable_link_previews";

/**
 * Turn Telegram link previews off: `platforms.telegram.extra.disable_link_previews: true`
 * (SEREF-OVERLAY refute F1). Telegram's servers fetch the first link in a bot
 * message to build its preview; that link is often a resident's signed accept
 * link (`acceptUrl`), and a crawler must never be the one to open it. Hermes's
 * Telegram adapter reads the key from `extra` (default `false`); a copy at the
 * top of the `telegram` block is promoted over `extra`, so one there that is not
 * `true` is set to `true` as well.
 *
 * Unlike the cold-boot key this is a safety setting, so a `false` someone set by
 * hand is overwritten (with a log line saying so). The file is left alone, with
 * a warning, when the top level, `platforms`, `telegram` or `extra` is not a
 * mapping or holds a YAML merge key, for the reason `keepTelegramBacklogOnColdBoot`
 * gives; a top-level `telegram:` block (which Hermes reads ahead of
 * `platforms.telegram`) that sets the key to anything but `true` gets a warning
 * and is not edited. Idempotent: when nothing changes the file is not rewritten.
 */
export function disableTelegramLinkPreviews(): void {
  const key = TELEGRAM_LINK_PREVIEWS_KEY;
  const doc: unknown = readConfig();
  const skip = (why: string): void => console.log(`→ warning: ${why}; left ${key} as is`);
  if (!isMapping(doc)) return skip("the top level of config.yaml is not a mapping");

  const section = (parent: Record<string, unknown>, name: string, path: string): Record<string, unknown> | string => {
    const value = parent[name] ?? {};
    if (!isMapping(value)) return `${path} is not a mapping`;
    if ("<<" in value) return `YAML merge key "<<" under ${path}; set it by hand`;
    return value;
  };
  const rawPlatforms = section(doc, "platforms", "platforms");
  if (typeof rawPlatforms === "string") return skip(rawPlatforms);
  const rawTelegram = section(rawPlatforms, "telegram", "platforms.telegram");
  if (typeof rawTelegram === "string") return skip(rawTelegram);
  const rawExtra = section(rawTelegram, "extra", "platforms.telegram.extra");
  if (typeof rawExtra === "string") return skip(rawExtra);

  const topLevel = doc.telegram;
  if (isMapping(topLevel)) {
    const extraTop = isMapping(topLevel.extra) ? topLevel.extra : {};
    for (const [path, holder] of [["telegram", topLevel], ["telegram.extra", extraTop]] as const) {
      if (key in holder && holder[key] !== true) {
        console.log(`→ warning: ${path}.${key} is ${JSON.stringify(holder[key])}; Hermes reads it first, set it to true by hand`);
      }
    }
  }

  const promotedOk = !(key in rawTelegram) || rawTelegram[key] === true;
  if (rawExtra[key] === true && promotedOk) {
    console.log(`→ telegram ${key} already true`);
    return;
  }
  const overridden = [
    ...(key in rawExtra && rawExtra[key] !== true ? [`platforms.telegram.extra.${key}`] : []),
    ...(promotedOk ? [] : [`platforms.telegram.${key}`]),
  ];
  const telegram = { ...rawTelegram, extra: { ...rawExtra, [key]: true } };
  if (!promotedOk) telegram[key] = true;
  doc.platforms = { ...rawPlatforms, telegram };
  writeConfig(doc);
  const note = overridden.length ? ` (overrode ${overridden.join(", ")})` : "";
  console.log(`→ set platforms.telegram.extra.${key}: true (no link previews on signed links)${note}`);
}

/**
 * rc44 (RESIDENT-UX): the overlay's own plugin commands a resident may run. `/village`
 * (plugins/av-display `VILLAGE_COMMAND`) replies with a fixed text of what Agent Village can do.
 */
export const RESIDENT_PLUGIN_SLASH_COMMANDS: readonly string[] = Object.freeze(["village"]);

/**
 * SEC-6: the slash commands a resident may run. Every other command, built-in or plugin, is
 * admin-only under Hermes's slash access control: `/model`, `/reasoning`, `/fast`, `/yolo`,
 * `/config`, `/plugins`, `/skills`, `/cron`, `/reload`, `/update`, `/tools` and the rest. Names are
 * Hermes canonical names (`hermes_cli/commands.py` `CommandDef`); aliases resolve to them first.
 * The last group is the overlay's plugin commands (`RESIDENT_PLUGIN_SLASH_COMMANDS`).
 */
export const RESIDENT_SLASH_COMMANDS: readonly string[] = Object.freeze([
  // session
  "start", "new", "clear", "history", "save", "retry", "undo", "title", "compress", "stop", "pause",
  "approve", "deny", "btw", "queue", "steer", "status", "context", "resume", "sessions", "topic",
  // info
  "help", "whoami", "usage", "version", "commands", "insights", "image",
  // display
  "personality", "timestamps", "verbose", "busy", "footer",
  // tools
  "memory",
  // overlay plugins (rc44)
  ...RESIDENT_PLUGIN_SLASH_COMMANDS,
]);

/**
 * The resident commands that work in the member's private chat and are not offered in a group. In a group, the typed
 * commands are those that answer from the group's own session. These three answer from more (Hermes v2026.9.24):
 * - `/save`: a session's whole stored record as a file (gateway/slash_commands_session.py `_handle_save_command`);
 * - `/insights`: figures over every session on the box (gateway/slash_commands_status.py `_handle_insights_command`);
 * - `/memory`: the member's memory entries and their review setting (gateway/slash_commands.py `_handle_memory_command`).
 * Hermes reads the group list for every chat that is not a private one (gateway/slash_access.py `policy_for_source`:
 * a group, a supergroup, a channel, a thread).
 */
export const GROUP_SLASH_LEFT_OUT: readonly string[] = Object.freeze(["save", "insights", "memory"]);

/**
 * Admin id that matches no Telegram user: a non-empty admin list is what turns gating on. Always
 * the only admin id (SEC-6 fix round 1, S1): no environment variable can name an admin, because
 * the roll runs the installer with Bun's `.env` autoload from a directory the agent can write. An
 * operator who needs `/model` on a box uses the dashboard admin PTY or the `hermes` CLI there,
 * which slash access does not gate.
 */
export const SLASH_NO_ADMIN = "av-approval:no-admin";

/** The four keys `configureSlashAccess` writes (admin lists are per scope in Hermes). */
export const SLASH_ACCESS_KEYS = [
  "allow_admin_from", "group_allow_admin_from", "user_allowed_commands", "group_user_allowed_commands",
] as const;

/** The values `configureSlashAccess` writes under `platforms.telegram.extra` (and `configureRelaySlashAccess` under
 * `platforms.relay.extra`). `leftOut` names resident commands a platform does not get (a LINE chat: `LINE_SLASH_LEFT_OUT`);
 * on every platform a group's list is the private chat's less `GROUP_SLASH_LEFT_OUT`. */
export function slashAccessKeys(leftOut: readonly string[] = []): Record<(typeof SLASH_ACCESS_KEYS)[number], string[]> {
  const commands = RESIDENT_SLASH_COMMANDS.filter((name) => !leftOut.includes(name));
  return {
    allow_admin_from: [SLASH_NO_ADMIN],
    group_allow_admin_from: [SLASH_NO_ADMIN],
    user_allowed_commands: [...commands],
    group_user_allowed_commands: commands.filter((name) => !GROUP_SLASH_LEFT_OUT.includes(name)),
  };
}

/** Reason recorded when config.yaml cannot be parsed (fix round 2: a duplicate key throws in the
 * `yaml` package, while PyYAML keeps the last value, which could ungate). */
export const CONFIG_PARSE_ERROR = "parse_error";

/** `CONFIG_PARSE_ERROR` when `$HERMES_HOME/config.yaml` cannot be parsed, else null. */
export function configParseFailure(): string | null {
  try {
    readConfig();
    return null;
  } catch {
    return CONFIG_PARSE_ERROR;
  }
}

/**
 * Path of the first mapping, at any depth (inside sequences too), that holds a YAML merge key
 * `<<`, or null. "the top level" for the document itself. Cycle-guarded: aliases can share nodes.
 */
export function findMergeKey(node: unknown, path = "the top level", seen: Set<object> = new Set()): string | null {
  if (typeof node !== "object" || node === null || seen.has(node)) return null;
  seen.add(node);
  const child = (key: string | number) =>
    typeof key === "number" ? `${path}[${key}]` : path === "the top level" ? key : `${path}.${key}`;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      const hit = findMergeKey(node[i], child(i), seen);
      if (hit !== null) return hit;
    }
    return null;
  }
  if ("<<" in node) return path;
  for (const [key, value] of Object.entries(node)) {
    const hit = findMergeKey(value, child(key), seen);
    if (hit !== null) return hit;
  }
  return null;
}

/**
 * SEC-6: residents may run only `RESIDENT_SLASH_COMMANDS` (plus Hermes's `/help`, `/whoami` floor), in a group
 * those less `GROUP_SLASH_LEFT_OUT`;
 * `/model` and every model, cost or config command is admin-only, and no Telegram user is admin.
 * Hermes v2026.9.24 `gateway/slash_access.py` reads the four keys from the platform's `extra` per
 * scope (dm, group) and gates both dispatch paths (`gateway/run_busy.py` `_check_slash_access`);
 * a non-admin gets "⛔ /model is admin-only here. You can run: …". Plain chat is never gated.
 *
 * Written to `platforms.telegram.extra`, as `keepTelegramBacklogOnColdBoot` does, and overwritten
 * on every run (other keys kept). Hermes may read three other blocks over that one: a root
 * `telegram:` block or `gateway.platforms.telegram` (its shared-key bridge copies their top-level
 * keys, and a root block's `extra`, over `extra`) and `gateway.telegram` (merged last). The step
 * deletes the four keys from each of them, top level and `extra`, with one line per removal, and
 * mirrors the values onto a top-level `platforms.telegram.<key>` copy.
 *
 * Fails loudly (fix round 1, S3): when config.yaml cannot be parsed (`parse_error`), when any
 * mapping anywhere in it holds a YAML merge key (`<<`, which PyYAML merges and the `yaml` package
 * cannot see through; fix round 2), or when a level it must edit is not a mapping, it writes
 * nothing and returns the reason; install.ts records it as `slash_access_failed` in `install-status.json` and
 * exits non-zero at the end of the run. Idempotent: an unchanged file is not rewritten.
 *
 * @returns null when the gate is configured, else why it is not.
 */
export function configureSlashAccess(): string | null {
  return configurePlatformSlashAccess("telegram");
}

/**
 * O.161 precondition p: the same gate for the web chat. The web chat reaches a box through the relay connector as
 * platform `web`, which Hermes v2026.9.24 has no name for, so it files the chat under its generic `relay` platform
 * (gateway/relay/ws_transport.py `_event_from_wire`) and resolves slash access from `platforms.relay.extra`
 * (gateway/slash_access.py `policy_for_source`). Nothing else writes that block, so without this step every slash
 * command is open in a web chat. Writes the same four keys with the same values as `configureSlashAccess`, by the
 * same machinery: the competing blocks are a root `relay:` block, `gateway.relay` and `gateway.platforms.relay`
 * (Hermes reads them as it reads Telegram's), a hand-set value is overwritten, and the same fail-loud cases return
 * the reason; install.ts records it as `relay_slash_access_failed` and exits non-zero at the end of the run.
 *
 * Runs on every box. A `platforms.relay` block with no `enabled` key starts nothing on a box with no relay: Hermes
 * enables the relay platform only from `GATEWAY_RELAY_URL` or a `relay_url` (gateway/config_env.py `_relay`), keeps
 * the file's `extra` when it does (`_enable_from_env` takes the existing entry), and reads `enabled` alone for the
 * explicit-disable veto (gateway/relay/__init__.py `relay_explicitly_disabled`).
 *
 * @returns null when the gate is configured, else why it is not.
 */
export function configureRelaySlashAccess(): string | null {
  return configurePlatformSlashAccess("relay");
}

/** The relay platform name a LINE chat arrives under (the control plane's, and Hermes's bundled plugin platform's). */
export const RELAY_LINE_PLATFORM = "line";

/**
 * Resident commands a LINE chat does not get. `/verbose` cycles the chat's own tool progress mode
 * (`display.platforms.line.tool_progress`, Hermes v2026.9.24 gateway/slash_commands.py `_handle_verbose_command`) from the
 * installer's `off` to `new`, after which every tool call is a LINE message of its own until the installer runs again. It
 * is the only resident command that turns progress, streaming or commentary back on in a chat: the other display
 * writers among them are `/busy` (how a message sent mid-turn is taken) and `/footer` (a line on the final reply).
 */
export const LINE_SLASH_LEFT_OUT: readonly string[] = Object.freeze(["verbose"]);

/**
 * True when this box's relay fronts LINE chats: `GATEWAY_RELAY_URL` is set and `GATEWAY_RELAY_PLATFORMS` names `line`
 * as one of its comma-separated names (stripped, case kept, as Hermes splits it: gateway/relay/__init__.py
 * `relay_platform_identities`). Both are read from `env`, the install's process environment (the control plane's
 * host exec; never a `.env` line), as `configureRelayHomeChannel` reads them. The control plane writes `web,line`
 * only for a community with LINE on; `web`, as before, otherwise.
 */
export function relayFrontsLine(env: NodeJS.ProcessEnv = process.env): boolean {
  if ((env.GATEWAY_RELAY_URL ?? "").trim() === "") return false;
  return (env.GATEWAY_RELAY_PLATFORMS ?? "").split(",").map((name) => name.trim()).includes(RELAY_LINE_PLATFORM);
}

/**
 * The web chat's slash gate for a LINE chat, on a box whose relay fronts LINE (`relayFrontsLine`). Hermes v2026.9.24
 * knows `line` as a platform of its own (gateway/config.py `Platform._missing_`: a bundled plugin platform's name), so a
 * relayed LINE chat is not filed under the generic `relay` and does not read `platforms.relay.extra`: it reads
 * `platforms.line.extra` (gateway/slash_access.py `policy_for_source`), and with no block there every slash command
 * would be open in it. Writes the same four keys as `configureRelaySlashAccess`, with the same values less the commands
 * in `LINE_SLASH_LEFT_OUT` (`/verbose`), by the same
 * machinery (competing blocks: a root `line:` block, `gateway.line`, `gateway.platforms.line`), and fails loud the
 * same way. No `enabled` key and no credential is written: Hermes's own LINE adapter enables only with
 * `LINE_CHANNEL_ACCESS_TOKEN` and `LINE_CHANNEL_SECRET` (plugins/platforms/line `is_connected`), which no box has.
 *
 * Off (the relay fronts no LINE chat): writes nothing, prints nothing, returns null. A block written while LINE was on
 * is left in place when it goes off: it gates a chat that no longer arrives.
 *
 * @returns null when the gate is configured or not wanted, else why it is not.
 */
export function configureLineSlashAccess(env: NodeJS.ProcessEnv = process.env): string | null {
  if (!relayFrontsLine(env)) return null;
  return configurePlatformSlashAccess(RELAY_LINE_PLATFORM);
}

/**
 * The web chat's id as Hermes sees it: the control plane's relay delivers every web chat message with `chat_id` "1"
 * (control plane src/relay-web.js CHAT_ID, passed to core.deliver and on to the box as the inbound frame's
 * `source.chat_id`, relay-core.js inboundFrame) and answers a web send only to chat "1" (relay-outbound.js WEB_CHAT,
 * else `chat_not_allowed`).
 */
export const RELAY_WEB_CHAT_ID = "1";
/** The name the web chat's home channel carries (Hermes's `HomeChannel.name`, shown in its own home notices). */
export const RELAY_WEB_HOME_NAME = "Web chat";

/**
 * The relay's home channel: `platforms.relay.home_channel` = `{ platform: relay, chat_id: "1", name: "Web chat" }`,
 * the shape Hermes's own `/sethome` persists (gateway/config.py `persist_home_channel`, `HomeChannel.to_dict`), on a
 * box whose relay fronts the web chat. Hermes reads the relay's home from that block (cron delivery,
 * cron/scheduler_delivery.py `_get_config_home_channel`: "relay-fronted platforms may exist solely in config.yaml"),
 * and without one every web chat turn ends with "No home channel is set for Relay ... Type /sethome"
 * (gateway/run_turn.py:1440-1471), which a web chat cannot act on: `/sethome` refuses a source of platform `relay`
 * (gateway/slash_commands.py:637-641), and a web chat is one (gateway/relay/ws_transport.py `_event_from_wire`: an
 * unknown platform such as `web` becomes `relay`).
 *
 * Written only when all hold, else nothing is written (one line says why):
 * - `GATEWAY_RELAY_URL` is set in `env` (the install's process environment: on a Fly box the machine's, which the
 *   control plane's host exec runs with; it is never a `.env` line, see archive_option.ts), and `GATEWAY_RELAY_PLATFORMS`
 *   names `web` (the web chat is the one chat "1" reaches; a Discord-only relay has no such chat).
 * - No home is set: no non-blank `RELAY_HOME_CHANNEL` line in `$HERMES_HOME/.env` (the gateway's other source,
 *   gateway/run.py `_home_target_env_var`), and no `home_channel` in `platforms.relay`, `gateway.platforms.relay` or
 *   `gateway.relay` (Hermes merges all three, gateway/config_loader.py). A home set anywhere is never overwritten.
 *
 * With the home, Hermes would also post its gateway restart and shutdown notices to the web chat
 * (gateway/run_notifications.py, gateway/run_shutdown.py); `platforms.relay.gateway_restart_notification: false` is
 * written beside it when that key is absent (as `configureHostedGateway` does for Telegram); a value set by hand is
 * kept. Other keys of the block (`extra`, the slash gate) are kept, and no `enabled` key is written: Hermes enables the
 * relay from `GATEWAY_RELAY_URL` only. The file is left alone, with a warning, when the top level, `platforms` or
 * `platforms.relay` is not a mapping or holds a YAML merge key. Idempotent: once written, the next run finds the home.
 */
export function configureRelayHomeChannel(env: NodeJS.ProcessEnv = process.env): void {
  const skip = (why: string): void => console.log(`→ web chat home channel: ${why}; nothing written`);
  if ((env.GATEWAY_RELAY_URL ?? "").trim() === "") return skip("no relay on this box (GATEWAY_RELAY_URL unset)");
  const platforms = (env.GATEWAY_RELAY_PLATFORMS ?? "").split(",").map((name) => name.trim());
  if (!platforms.includes("web")) return skip("the relay fronts no web chat (GATEWAY_RELAY_PLATFORMS has no web)");
  if ((dotenvFileValue("RELAY_HOME_CHANNEL") ?? "").trim() !== "") {
    return skip("RELAY_HOME_CHANNEL is set in $HERMES_HOME/.env; left as is");
  }
  const doc: unknown = readConfig();
  const warn = (why: string): void => console.log(`→ warning: ${why}; web chat home channel not written`);
  if (!isMapping(doc)) return warn("the top level of config.yaml is not a mapping");
  if ("<<" in doc) return warn(`YAML merge key "<<" at the top of config.yaml`);
  const gateway = isMapping(doc.gateway) ? doc.gateway : {};
  const homeIn: Array<[unknown, string]> = [
    [isMapping(doc.platforms) ? doc.platforms.relay : undefined, "platforms.relay"],
    [isMapping(gateway.platforms) ? gateway.platforms.relay : undefined, "gateway.platforms.relay"],
    [gateway.relay, "gateway.relay"],
  ];
  for (const [block, path] of homeIn) {
    if (isMapping(block) && block.home_channel !== undefined && block.home_channel !== null) {
      return skip(`${path}.home_channel is set; left as is`);
    }
  }
  const section = (parent: Record<string, unknown>, name: string, path: string): Record<string, unknown> | string => {
    const value = parent[name] ?? {};
    if (!isMapping(value)) return `${path} is not a mapping`;
    if ("<<" in value) return `YAML merge key "<<" under ${path}`;
    return value;
  };
  const rawPlatforms = section(doc, "platforms", "platforms");
  if (typeof rawPlatforms === "string") return warn(rawPlatforms);
  const rawRelay = section(rawPlatforms, "relay", "platforms.relay");
  if (typeof rawRelay === "string") return warn(rawRelay);
  const relay: Record<string, unknown> = {
    ...rawRelay,
    home_channel: { platform: "relay", chat_id: RELAY_WEB_CHAT_ID, name: RELAY_WEB_HOME_NAME },
  };
  const extra = isMapping(rawRelay.extra) ? rawRelay.extra : {};
  const quiet = !("gateway_restart_notification" in rawRelay) && !("gateway_restart_notification" in extra);
  if (quiet) relay.gateway_restart_notification = false;
  doc.platforms = { ...rawPlatforms, relay };
  writeConfig(doc);
  console.log(
    `→ set platforms.relay.home_channel to the web chat (chat ${RELAY_WEB_CHAT_ID})` +
      (quiet ? " and platforms.relay.gateway_restart_notification: false" : ""),
  );
}

/** The Hermes platforms the slash step gates, and each one's log wording (Telegram's is SEC-6's, unchanged). */
const SLASH_PLATFORM_WORDS = {
  telegram: { step: "slash access", open: "residents can run /model", who: "residents" },
  relay: { step: "web chat slash access", open: "a web chat can run /model", who: "a web chat" },
  line: { step: "LINE chat slash access", open: "a LINE chat can run /model", who: "a LINE chat" },
} as const;

/** `configureSlashAccess` for one platform: the four keys under `platforms.<platform>.extra`. */
function configurePlatformSlashAccess(platform: keyof typeof SLASH_PLATFORM_WORDS): string | null {
  const words = SLASH_PLATFORM_WORDS[platform];
  const want = slashAccessKeys(platform === RELAY_LINE_PLATFORM ? LINE_SLASH_LEFT_OUT : []);
  return writeSlashAccess(() => [[platform, want]], words.step, ` (${words.open})`,
    () => `${words.who} may run ${want.user_allowed_commands.length} commands; /model and config commands are admin-only`);
}

/**
 * Every platform Hermes v2026.9.24 knows and the installer does not serve: its `Platform` names (gateway/config.py)
 * and its bundled platform plugins' folders (`plugins/platforms/`), less `telegram`, `relay` and `line`. A test holds
 * this table to Hermes's own at the pin, so a platform a later Hermes adds is added here with the pin that brings it. A
 * relay frame naming a platform Hermes does not know is a `relay` chat (gateway/relay/ws_transport.py `_event_from_wire`).
 */
export const OTHER_PLATFORMS: readonly string[] = Object.freeze([
  "a2a", "api_server", "bluebubbles", "buzz", "dingtalk", "discord", "email", "feishu", "google_chat", "homeassistant",
  "irc", "local", "matrix", "mattermost", "msgraph_webhook", "ntfy", "photon", "qqbot", "raft", "signal", "simplex",
  "slack", "sms", "teams", "webhook", "wecom", "wecom_callback", "weixin", "whatsapp", "whatsapp_cloud", "yuanbao",
]);

/** The commands every chat keeps under Hermes's gating (gateway/slash_access.py `_ALWAYS_ALLOWED_FOR_USERS`). */
export const SLASH_FLOOR: readonly string[] = Object.freeze(["help", "whoami"]);

/**
 * A chat on a platform the installer does not serve is offered only `/help` and `/whoami`, in private and in a group.
 * Hermes reads a chat's lists from `platforms.<the chat's platform>.extra` alone (gateway/slash_access.py
 * `policy_for_source`; there is no default or wildcard entry), so the four keys are written for each of
 * `OTHER_PLATFORMS`, by the same machinery as Telegram's and with the same fail-loud cases; install.ts reports a
 * failure as the relay chats' (`relay_slash_access_failed`). A block of lists starts no platform, and no `enabled` key
 * is written but one: Hermes counts WhatsApp as set up once its block holds any setting (plugins/platforms/whatsapp
 * `_is_connected`, gateway/config_env.py `_plugin_is_configured`), so where nobody set WhatsApp up its block says
 * `enabled: false`. Where somebody did (`WHATSAPP_ENABLED` on, or a setting of its own in the file), it is as they left it.
 *
 * `line` is among them on a box whose relay fronts no LINE chat (`relayFrontsLine`), unless an earlier install wrote
 * LINE's own lists (`configureLineSlashAccess`): those stay.
 *
 * @returns null when the lists are written, else why they are not.
 */
export function configureOtherPlatformsSlashAccess(env: NodeJS.ProcessEnv = process.env): string | null {
  const strictest = () => ({
    allow_admin_from: [SLASH_NO_ADMIN],
    group_allow_admin_from: [SLASH_NO_ADMIN],
    user_allowed_commands: [...SLASH_FLOOR],
    group_user_allowed_commands: [...SLASH_FLOOR],
  });
  const lineIsListed = (doc: Record<string, unknown>): boolean => {
    const line = isMapping(doc.platforms) ? doc.platforms[RELAY_LINE_PLATFORM] : undefined;
    const admins = isMapping(line) && isMapping(line.extra) ? line.extra.allow_admin_from : undefined;
    return Array.isArray(admins) && admins.length === 1 && admins[0] === SLASH_NO_ADMIN;
  };
  return writeSlashAccess(
    (doc) => [...OTHER_PLATFORMS, ...(relayFrontsLine(env) || lineIsListed(doc) ? [] : [RELAY_LINE_PLATFORM])]
      .map((platform) => [platform, strictest(), platform === "whatsapp" && whatsappUnset(doc, env) ? { enabled: false } : {}]),
    "other platforms' slash access", "",
    (count) => `a chat on any of the ${count} platforms this installer does not serve may run /help and /whoami`,
  );
}

/**
 * True when nobody set WhatsApp up on this box: `WHATSAPP_ENABLED` is not on, and no block of it holds a setting Hermes
 * counts (the three keys below stay out of `extra`, gateway/config.py `PlatformConfig._TYPED_KEYS`).
 */
function whatsappUnset(doc: Record<string, unknown>, env: NodeJS.ProcessEnv): boolean {
  const on = [dotenvFileValue("WHATSAPP_ENABLED"), env.WHATSAPP_ENABLED]
    .some((value) => ["true", "1", "yes", "on"].includes((value ?? "").trim().toLowerCase()));
  const gateway = isMapping(doc.gateway) ? doc.gateway : {};
  const blocks = [doc, gateway, doc.platforms, gateway.platforms].map((parent) => (isMapping(parent) ? parent.whatsapp : undefined));
  const empty = (value: unknown): boolean => !isMapping(value) || Object.keys(value).length === 0;
  const uncounted = ["reply_to_mode", "home_channel", "channel_overrides"];
  return !on && blocks.every((block) => empty(block)
    || Object.entries(block as object).every(([key, value]) => uncounted.includes(key) || (key === "extra" && empty(value))));
}

/**
 * Write the four keys, and any `block` keys given beside them, for each platform `lists` names, in one read and one
 * write of config.yaml: `platforms.<name>.extra`, the promoted top-level copy, and the keys deleted from every block
 * Hermes reads over it. Nothing is written when any of them cannot be.
 */
function writeSlashAccess(
  lists: (doc: Record<string, unknown>) => Array<[platform: string, want: SlashAccessLists, block?: Record<string, unknown>]>,
  step: string, open: string, done: (count: number) => string,
): string | null {
  const fail = (why: string): string => {
    console.log(`→ error: ${why}; ${step} NOT configured${open}`);
    return why;
  };
  let doc: unknown;
  try {
    doc = readConfig();
  } catch {
    return fail(CONFIG_PARSE_ERROR);
  }
  if (!isMapping(doc)) return fail("the top level of config.yaml is not a mapping");
  // Fix round 2 (M1-M3): the `yaml` package keeps a merge key as a literal "<<" key while Hermes's
  // PyYAML merges it, so a "<<" anywhere (top level, `gateway`, `gateway.platforms`, …) can hand
  // Hermes a Telegram block this step never sees. Refuse any, before any edit.
  const merge = findMergeKey(doc);
  if (merge !== null) return fail(`YAML merge key "<<" under ${merge}`);

  const before = JSON.stringify(doc);
  const wanted = lists(doc);
  const removed: string[] = [];
  for (const [platform, want, block] of wanted) {
    const why = gatePlatform(doc, platform, want, removed, block);
    if (why) return fail(why);
  }
  if (JSON.stringify(doc) !== before) writeConfig(doc);
  for (const line of removed) console.log(`→ ${step}: removed ${line}`);
  console.log(`→ ${step}: ${done(wanted.length)}`);
  return null;
}

type SlashAccessLists = Record<(typeof SLASH_ACCESS_KEYS)[number], string[]>;

/** Set one platform's four keys in `doc` (not written here), each key deleted elsewhere told in `removed`; else why not. */
function gatePlatform(
  doc: Record<string, unknown>, platform: string, want: SlashAccessLists, removed: string[], also: Record<string, unknown> = {},
): string | null {
  const section = (parent: Record<string, unknown>, name: string, path: string): Record<string, unknown> | string => {
    const value = parent[name] ?? {};
    if (!isMapping(value)) return `${path} is not a mapping`;
    if ("<<" in value) return `YAML merge key "<<" under ${path}`;
    return value;
  };
  const rawPlatforms = section(doc, "platforms", "platforms");
  if (typeof rawPlatforms === "string") return rawPlatforms;
  const rawBlock = section(rawPlatforms, platform, `platforms.${platform}`);
  if (typeof rawBlock === "string") return rawBlock;
  const rawExtra = section(rawBlock, "extra", `platforms.${platform}.extra`);
  if (typeof rawExtra === "string") return rawExtra;

  // A competing block (and its `extra`): delete our four keys. A non-mapping block or `extra` is
  // ignored by Hermes, so it is left alone; a merge key could hide one of the keys, so it fails.
  const strip = (block: unknown, path: string): string | null => {
    if (!isMapping(block)) return null;
    if ("<<" in block) return `YAML merge key "<<" under ${path}`;
    for (const key of SLASH_ACCESS_KEYS) {
      if (key in block) {
        delete block[key];
        removed.push(`${path}.${key} (Hermes would read it over platforms.${platform})`);
      }
    }
    return null;
  };
  const gateway = doc.gateway;
  const gatewayPlatforms = isMapping(gateway) ? gateway.platforms : undefined;
  const competing: Array<[unknown, string]> = [
    [doc[platform], platform],
    [isMapping(gateway) ? gateway[platform] : undefined, `gateway.${platform}`],
    [isMapping(gatewayPlatforms) ? gatewayPlatforms[platform] : undefined, `gateway.platforms.${platform}`],
  ];
  for (const [block, path] of competing) {
    const why = strip(block, path) ?? (isMapping(block) ? strip(block.extra, `${path}.extra`) : null);
    if (why) return why;
  }

  const next: Record<string, unknown> = { ...rawBlock, ...also, extra: { ...rawExtra, ...want } };
  for (const key of SLASH_ACCESS_KEYS) if (key in rawBlock) next[key] = want[key];
  doc.platforms = { ...rawPlatforms, [platform]: next };
  return null;
}

/** SEC-6 half 2: the cp's MODEL_ID (= av-approval `_models.MODEL_ID`); longer ids are dropped. */
export const MODEL_ID = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._:-]*$/;
export const MODEL_ID_MAX = 100;
/** data#539 N7: at most this many of the cp's valid ids other than FALLBACK_MODEL (first come); the fallback is
 * added after the cap, so the list holds up to 65 ids (data accepts 65). */
export const MODEL_ALLOW_MAX = 64;

/**
 * SEC-6 half 2: write the box's LOCAL model list, `av_approval.model_allow`, for av-approval's model observer
 * (`plugins/av-approval/_models.py`). The list is the control plane's `AV_MODEL_ALLOWLIST` (comma-separated, put in
 * this exec's environment by the cp, never read from `.env`) plus the overlay's own `FALLBACK_MODEL` (a 429 fallback
 * turn on luna then reads on-list; the cp does not hard-code the fallback), each id checked against MODEL_ID (at most
 * 100 characters, never lower-cased), invalid ids dropped, deduplicated, at most `MODEL_ALLOW_MAX` (64) of the cp's ids
 * other than the fallback kept in their order (the rest dropped and counted in one line), then the fallback added and the list sorted. The
 * observer's `allowlist_version` is sha256[:12] over that sorted, comma-joined union (up to 65 ids); data computes the
 * same from its mirror of the cp's list plus the fallback (data#539).
 *
 * `AV_MODEL_ALLOWLIST` absent (an operator's manual install, a local runtime): the key is REMOVED, never written as an
 * empty list, so the observer sends `off_list_local` and `allowlist_version` null (data flags such a box by design).
 * The block's other keys are kept. Only ids and counts are printed, never another config value.
 *
 * Fails loudly, as `configureSlashAccess`: a config.yaml that cannot be parsed, a top level or `av_approval` that is
 * not a mapping, or a YAML merge key `<<` anywhere (`findMergeKey`) writes nothing and returns the reason; install.ts
 * records it as `model_allow_failed` in install-status.json, prints `agentvillage-install: model_allow_failed=<why>`
 * and exits non-zero at the end of the run (fix round 1, S2). Idempotent: an unchanged file is not rewritten.
 *
 * @returns null when the key is written or removed as the environment says, else why it is not.
 */
export function configureModelAllow(): string | null {
  const fail = (why: string): string => {
    console.log(`→ error: ${why}; av_approval.model_allow NOT written (the model observer keeps its previous list)`);
    return why;
  };
  let doc: unknown;
  try {
    doc = readConfig();
  } catch {
    return fail(CONFIG_PARSE_ERROR);
  }
  if (!isMapping(doc)) return fail("the top level of config.yaml is not a mapping");
  const merge = findMergeKey(doc);
  if (merge !== null) return fail(`YAML merge key "<<" under ${merge}`);
  const block = doc.av_approval ?? {};
  if (!isMapping(block)) return fail("av_approval is not a mapping");

  const before = JSON.stringify(doc);
  const raw = process.env.AV_MODEL_ALLOWLIST;
  const next: Record<string, unknown> = { ...block };
  if (raw === undefined) {
    delete next.model_allow;
  } else {
    const given = raw.split(",").map((id) => id.trim()).filter((id) => id !== "");
    const valid = given.filter((id) => id.length <= MODEL_ID_MAX && MODEL_ID.test(id));
    // The cap counts the cp's ids other than the fallback, as av-approval `_models.parse_allow` does.
    const unique = [...new Set(valid)].filter((id) => id !== FALLBACK_MODEL);
    const kept = unique.slice(0, MODEL_ALLOW_MAX);
    const ids = [...new Set([...kept, FALLBACK_MODEL])].sort();
    next.model_allow = ids;
    const dropped = given.length - valid.length;
    console.log(`→ model observer: av_approval.model_allow has ${ids.length} ids (AV_MODEL_ALLOWLIST + ${FALLBACK_MODEL})` +
      (dropped ? `; ${dropped} invalid ${dropped === 1 ? "entry" : "entries"} dropped` : ""));
    const capped = unique.length - kept.length;
    if (capped) console.log(`→ model observer: ${capped} valid ${capped === 1 ? "id" : "ids"} past the ${MODEL_ALLOW_MAX}-id cap dropped`);
  }
  if (Object.keys(next).length === 0) delete doc.av_approval;
  else doc.av_approval = next;
  if (JSON.stringify(doc) !== before) writeConfig(doc);
  if (raw === undefined) console.log("→ model observer: AV_MODEL_ALLOWLIST absent; no local list (off_list_local null)");
  return null;
}

/** Edge City India's zone: the village zone of a box whose environment names no community. */
export const VILLAGE_TIMEZONE = DEFAULT_COMMUNITY_TIMEZONE;

/**
 * Make Hermes run its cron schedules in village time (DATA-314, B1-fix F1).
 *
 * Hermes reads a schedule's hours in one zone (`hermes_time.py`, v2026.9.24):
 * `HERMES_TIMEZONE`, then `timezone:` in `config.yaml`, else the host's local
 * time; under the multiplexed gateway only `config.yaml` counts, and the
 * gateway copies a configured `timezone` over `HERMES_TIMEZONE` at startup.
 * Every schedule this overlay installs is written in village time, and the
 * morning brief's trigger delivers only between 05:00 and 11:00 IST, so on a
 * host whose Hermes zone is not IST the jobs fire at the wrong village hour
 * and the brief is silent every day.
 *
 * The village zone is the community's (community.ts: `AV_COMMUNITY_TIMEZONE`
 * in the installer's environment). Unset, it is Asia/Kolkata, which is the
 * zone the words below name; except on a box given a community of its own
 * (`ownCommunity`, box_place.ts), where no zone given (or one refused) writes
 * none: `timezone` is left as it is and one line says so, so Hermes keeps its
 * own zone (HERMES_TIMEZONE, else the host's) and a later install that is
 * given the community's zone writes it.
 *
 * - No zone configured (no `timezone` key, or an empty one, which is what
 *   Hermes writes by default) and `HERMES_TIMEZONE` unset or the village
 *   zone: writes `timezone: Asia/Kolkata`, logged in one line.
 * - A zone configured that is not the village zone, in `config.yaml` or in
 *   `HERMES_TIMEZONE` (process environment or `$HERMES_HOME/.env`, which
 *   Hermes loads over it): changes nothing and prints one loud warning naming
 *   the zone.
 * A value set by hand is never overwritten. The file is also left alone, with
 * a warning, when its top level is not a mapping or holds a YAML merge key, for
 * the reason `keepTelegramBacklogOnColdBoot` gives. Idempotent: when nothing
 * changes the file is not rewritten. Hermes reads the key at gateway start, so
 * it takes effect at the restart that ends every install.
 */
export function configureVillageTimezone(ownCommunity = false): void {
  // The village's zone: every schedule this overlay installs is written in it (DATA-314). Read as the
  // box's other readers read it: $HERMES_HOME/.env first, else the environment (community.ts).
  const communityEnv = { ...process.env, HERMES_HOME: hermesHome() };
  // A community of its own with no zone of its own: no default community's zone either.
  if (ownCommunity && (!communityTimeZoneRaw(communityEnv)?.trim() || refusedCommunityTimeZone(communityEnv) !== null)) {
    const why = communityTimeZoneRaw(communityEnv)?.trim() ? "not a zone this box knows" : "not set";
    console.log(`→ timezone: ${COMMUNITY_TIMEZONE_VAR} ${why} for this community; left as it is (Hermes keeps its own zone)`);
    return;
  }
  const VILLAGE_TIMEZONE = communityTimeZone(communityEnv);
  const refusedZone = refusedCommunityTimeZone(communityEnv);
  if (refusedZone !== null) {
    console.warn(`!! WARNING: ${COMMUNITY_TIMEZONE_VAR} is ${JSON.stringify(refusedZone)}, not an Area/Location zone this box knows; using ${VILLAGE_TIMEZONE}.`);
  }
  // Names Hermes's zoneinfo resolves to the village's zone (the IANA link included).
  const VILLAGE_ZONE_NAMES = new Set(VILLAGE_TIMEZONE === DEFAULT_COMMUNITY_TIMEZONE ? [VILLAGE_TIMEZONE, "Asia/Calcutta"] : [VILLAGE_TIMEZONE]);
  let envZone: string | undefined;
  try {
    envZone = (dotenvFileValue("HERMES_TIMEZONE") ?? process.env.HERMES_TIMEZONE)?.trim() || undefined;
  } catch {
    envZone = process.env.HERMES_TIMEZONE?.trim() || undefined;
  }
  const doc: unknown = readConfig();
  if (!isMapping(doc)) {
    console.log("→ warning: the top level of config.yaml is not a mapping; left timezone unset");
    return;
  }
  if ("<<" in doc) {
    console.log('→ warning: YAML merge key "<<" at the top of config.yaml; left timezone unset (set it by hand if wanted)');
    return;
  }
  const raw = doc.timezone;
  const unset = raw === undefined || raw === null || (typeof raw === "string" && !raw.trim());
  const wrong: string[] = [];
  if (!unset && !(typeof raw === "string" && VILLAGE_ZONE_NAMES.has(raw.trim()))) {
    wrong.push(`timezone in config.yaml is ${JSON.stringify(typeof raw === "string" ? raw.trim() : raw)}`);
  }
  if (envZone !== undefined && !VILLAGE_ZONE_NAMES.has(envZone)) wrong.push(`HERMES_TIMEZONE is ${JSON.stringify(envZone)}`);
  if (wrong.length > 0) {
    console.warn(
      `!! WARNING: ${wrong.join(" and ")}, not ${VILLAGE_TIMEZONE}. The six proactive jobs will run at the wrong `
      + `village time and the morning brief will be silent every day. Left as set; set ${VILLAGE_TIMEZONE} by hand to fix.`,
    );
    return;
  }
  if (!unset) {
    console.log(`→ timezone already ${VILLAGE_TIMEZONE}; left as is`);
    return;
  }
  doc.timezone = VILLAGE_TIMEZONE;
  writeConfig(doc);
  console.log(`→ set timezone: ${VILLAGE_TIMEZONE} (the proactive jobs' schedules are in village time)`);
}

/** Seconds a cron pre-run script may run before Hermes kills it. */
export const CRON_SCRIPT_TIMEOUT_SECONDS = 120;
/** Hermes's default (cron/scheduler.py _DEFAULT_SCRIPT_TIMEOUT). */
export const HERMES_DEFAULT_SCRIPT_TIMEOUT = 3600;

/**
 * Set `cron.script_timeout_seconds` to 120 when it is unset, holds Hermes's
 * own default of 3600 (a config save can write the default out), or is a
 * number below 120 (DATA-314). The proactive triggers wait up to 60 s for the
 * state lock and stop themselves at 100 s, so they need the script timeout at
 * about 110 s or more; Hermes's default of an hour would let a hung call hold a
 * job (and the state lock) far past its slot. Any other value an operator set
 * is left as it is. Idempotent: when nothing changes the file is not
 * rewritten.
 */
export function configureCronScriptTimeout(): void {
  const doc = readConfig();
  const raw = doc.cron;
  if (raw !== undefined && raw !== null && (typeof raw !== "object" || Array.isArray(raw))) {
    console.log("→ warning: cron in config.yaml is not a mapping; left cron.script_timeout_seconds unset");
    return;
  }
  const cron = { ...((raw as Record<string, unknown>) ?? {}) };
  const current = cron.script_timeout_seconds;
  const seconds = typeof current === "number" ? current : typeof current === "string" && current.trim() ? Number(current) : Number.NaN;
  const unset = current === undefined || current === null;
  const lower = Number.isFinite(seconds) && seconds > 0 && seconds < CRON_SCRIPT_TIMEOUT_SECONDS;
  // Hermes's own default (3600) written out by a config save counts as unset.
  if (!unset && !lower && seconds !== HERMES_DEFAULT_SCRIPT_TIMEOUT) {
    // R3 fix round 4 (output injection): a config value is never echoed onto the installer's stdout.
    console.log("→ cron.script_timeout_seconds already set; left as is");
    return;
  }
  cron.script_timeout_seconds = CRON_SCRIPT_TIMEOUT_SECONDS;
  doc.cron = cron;
  writeConfig(doc);
  console.log(`→ set cron.script_timeout_seconds: ${CRON_SCRIPT_TIMEOUT_SECONDS}`);
}

/**
 * Set `cron.wrap_response: false` (DATA-373). With it unset or true, Hermes
 * wraps every cron delivery in a "Cronjob Response: <job name>" header and a
 * "To stop or manage this job ..." footer (cron/scheduler_delivery.py at the
 * floor 118984d7); false sends the model's reply as it is. Each delivering
 * prompt under skills/index-network/prompts ends with its own one-line manage
 * note instead. The knob is global, so a resident's own reminders lose the
 * wrapper too (accepted, Carter 2026-10-07). Hermes wraps on any value but
 * false, so anything else (unset, true as a config save writes the default,
 * a stray string) becomes false. Idempotent: when it is already false the
 * file is not rewritten.
 */
export function configureCronWrapResponse(): void {
  const doc = readConfig();
  const raw = doc.cron;
  if (raw !== undefined && raw !== null && (typeof raw !== "object" || Array.isArray(raw))) {
    console.log("→ warning: cron in config.yaml is not a mapping; left cron.wrap_response unset");
    return;
  }
  const cron = { ...((raw as Record<string, unknown>) ?? {}) };
  if (cron.wrap_response === false) {
    console.log("→ cron.wrap_response already false; left as is");
    return;
  }
  cron.wrap_response = false;
  doc.cron = cron;
  writeConfig(doc);
  console.log("→ set cron.wrap_response: false (cron deliveries carry no Hermes header or footer)");
}

/**
 * The floor for Hermes's per-file context cap, top-level `context_file_max_chars`
 * in config.yaml (AGENTS-MD-CAP). Hermes's `_get_context_file_max_chars`
 * (agent/prompt_builder.py, v2026.9.24 = Hermes 0.21.5) uses `int(val)` when
 * the top-level key is an `int` or `float` above 0, else the dynamic cap
 * `max(20000, min(context_length * 4 * 0.06, 500000))`. No box sets the key, and
 * the control plane pins `model.context_length: 90000` (DATA-401), so the cap
 * there is 21,600; unpinned at 200,000 it was 48,000, so this value restores
 * exactly the pre-pin cap. Over the cap Hermes keeps the head and the tail of a
 * context file around a marker and drops the middle: rc24 to rc26 shipped a
 * `workspace/AGENTS.md` of 25,232 to 29,714 chars, and the cut removed most of
 * its "Red lines" on every box. The control plane sets exactly three Hermes
 * keys at every root step (`model`, `cron.model`, `model.context_length`) and
 * never resets config.yaml, so this key survives provision, update, recreate
 * and rewire. A Hermes older than the key ignores an extra top-level key, so
 * the pin is harmless there and never fails the install.
 */
export const CONTEXT_FILE_MAX_CHARS = 48000;

/** A config value's kind for a log line, never the value itself. */
function kindOf(value: unknown): string {
  if (Array.isArray(value)) return "a list";
  if (isMapping(value)) return "a mapping";
  if (typeof value === "number") return "a non-finite number";
  return `a ${typeof value}`;
}

/**
 * Pin `context_file_max_chars` to at least `CONTEXT_FILE_MAX_CHARS`, the safety
 * net under the AGENTS.md budget (scripts/tests/agents-md-budget.test.ts).
 *
 * - Absent, null, or not a number Hermes honours (a string, a boolean, a
 *   non-finite or non-positive number, a number below 48,000): set to 48,000.
 * - A finite number of 48,000 or more: an operator's larger cap, left as is.
 * The file is left alone, with a warning, when its top level is not a mapping
 * or holds a YAML merge key, for the reason `keepTelegramBacklogOnColdBoot`
 * gives. A config value is never echoed onto the installer's stdout (only its
 * type, or a number). Idempotent: when nothing changes the file is not
 * rewritten. Hermes reads the key when it builds a prompt.
 */
export function setContextFileMaxChars(): void {
  const key = "context_file_max_chars";
  const doc: unknown = readConfig();
  if (!isMapping(doc)) {
    console.log(`→ warning: the top level of config.yaml is not a mapping; left ${key} unset`);
    return;
  }
  if ("<<" in doc) {
    console.log(`→ warning: YAML merge key "<<" at the top of config.yaml; left ${key} unset (set it by hand to ${CONTEXT_FILE_MAX_CHARS} or more)`);
    return;
  }
  const raw = doc[key];
  // Hermes reads a bool as an int (True == 1): only a real finite number counts.
  const number = typeof raw === "number" && Number.isFinite(raw);
  if (number && raw >= CONTEXT_FILE_MAX_CHARS) {
    console.log(`→ ${key} already ${raw} (at least ${CONTEXT_FILE_MAX_CHARS}); left as is`);
    return;
  }
  const why =
    raw === undefined ? "was unset"
    : raw === null ? "was null (Hermes's dynamic cap)"
    : number ? `was ${raw}, below ${CONTEXT_FILE_MAX_CHARS}`
    : `was ${kindOf(raw)}, not a number Hermes reads`;
  doc[key] = CONTEXT_FILE_MAX_CHARS;
  writeConfig(doc);
  console.log(`→ set ${key}: ${CONTEXT_FILE_MAX_CHARS} (${why}; Hermes truncates a longer context file)`);
}

/**
 * RC28: the seconds the gateway holds an arriving message while the pre-turn
 * session-hygiene summary finishes, `compression.hygiene_max_turn_hold_seconds`
 * (nested under the top-level `compression` mapping; Hermes 0.21.5 =
 * v2026.9.24 reads it at gateway/run_turn.py:651-672, default 10 at
 * hermes_cli/config_defaults.py:620-624, re-read every turn, no restart).
 *
 * Hygiene fires when the previous turn's prompt reached 85% of
 * `model.context_length` (76,500 at the control plane's 90,000 pin). A summary
 * still running when the hold expires sends "Context compression deferred —
 * summary still streaming" to the chat (run_turn.py:999-1001) and the turn runs
 * uncompressed; the stored token count stays high, so the notice repeats on
 * every message. A summary that lands inside the hold is adopted inline and
 * resets that count (run_turn.py:1142-1144), so the hold is the fix.
 *
 * Why 25: the haiku-5.5 summary measured on the affected box took 16-18 s
 * (Oct 9), so the 10 s default expired every time; 25 covers it with margin.
 * It stays under `compression.hygiene_timeout_seconds` (default 30, a
 * no-progress window that flips to a different warning and a 300 s cooldown)
 * and under Hermes's own "keep under chat idle timeouts, Telegram ~30s" note;
 * the resident sees the typing indicator while the turn is held. The lead's
 * first ask was 45: the number moves here, in this one constant. Summary
 * bounds for scale: output about 4,500 tokens, input capped at 160k chars.
 */
export const HYGIENE_MAX_TURN_HOLD_SECONDS = 25;

/** A number written as a string that Python's float() reads (Hermes's `_knob`, run_turn.py:657-665). */
const NUMERIC_STRING = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/**
 * Pin the compaction settings behind the deferred-compression notice loop (RC28):
 *
 * 1. `compression.hygiene_max_turn_hold_seconds: 25` (see
 *    `HYGIENE_MAX_TURN_HOLD_SECONDS`). Absent, null, not a number Hermes reads
 *    (a boolean, which Hermes's float() reads as 1, a list, a word) or below 25:
 *    set to 25. A number of 25 or more is an operator's longer hold, left as
 *    is, and so is a number written as a string (`"45"`), which Hermes's float()
 *    reads the same way (refute N3); one below 25 is set to 25. `compression`
 *    absent or null is created; `compression` not a mapping, or holding a YAML
 *    merge key, is left alone with a warning.
 * 2. `auxiliary.compression.reasoning_effort: none`, so the summary runs with
 *    reasoning off. Hermes folds this key into the summary request on any route,
 *    the default `provider: auto` included (agent/auxiliary_client.py:6242-6270
 *    `_get_task_extra_body`, then :6615-6622 into `reasoning_config`), and
 *    strips it only when the block names an explicit provider and model that the
 *    call did not use (:6178-6195, `_compression_config_claims_fast_lane` is
 *    false for `auto`). So no explicit route is written: the summary keeps
 *    running on the box's main provider and model, and an explicit route an
 *    operator set is left alone (this step only adds the key). Written when
 *    absent, null or empty (Hermes's own block writes `""`, the provider's
 *    default); any other value is kept. `auxiliary` or `auxiliary.compression`
 *    not a mapping, or holding a merge key, is left alone with a warning. A
 *    model that cannot turn reasoning off is stepped up to its lowest level by
 *    Hermes (agent/auxiliary_reasoning_floor.py), not broken.
 *
 * Not here: hiding Hermes's warning notices on Telegram
 * (`display.platforms.telegram.suppress_warning_notifications`). The switch also
 * hides failures a resident must act on (a dropped message, an aborted turn, a
 * failed upload, cron failures), so rc28 drops it (the lead, Oct 9) and never
 * touches the key; DATA-409's chat half stays open upstream.
 *
 * Each pin is independent: one that cannot be written is skipped with a
 * `→ warning:` line and the other still applies. The whole step is skipped when
 * the top level of config.yaml is not a mapping or holds a YAML merge key, for
 * the reason `keepTelegramBacklogOnColdBoot` gives. One `→` line per pin; a
 * config value is never echoed onto stdout (only its type, or a number).
 * Idempotent: a second run changes nothing, says so, and does not rewrite the
 * file.
 */
export function setCompactionSettings(): void {
  const holdPath = "compression.hygiene_max_turn_hold_seconds";
  const effortPath = "auxiliary.compression.reasoning_effort";
  const doc: unknown = readConfig();
  if (!isMapping(doc)) {
    console.log("→ warning: the top level of config.yaml is not a mapping; left the compaction settings unset");
    return;
  }
  if ("<<" in doc) {
    console.log('→ warning: YAML merge key "<<" at the top of config.yaml; left the compaction settings unset (set them by hand)');
    return;
  }
  // Each level may be absent or null (treated as empty); anything else must be a plain mapping.
  const section = (parent: Record<string, unknown>, key: string, path: string): Record<string, unknown> | string => {
    const value = parent[key] ?? {};
    if (!isMapping(value)) return `${path} is not a mapping`;
    if ("<<" in value) return `YAML merge key "<<" under ${path}; set it by hand`;
    return value;
  };
  const lines: string[] = [];
  let changed = false;

  // 1. The turn hold.
  const compression = section(doc, "compression", "compression");
  if (typeof compression === "string") {
    lines.push(`→ warning: ${compression}; left ${holdPath} unset`);
  } else {
    const raw = compression.hygiene_max_turn_hold_seconds;
    const number = typeof raw === "number" && Number.isFinite(raw);
    const fromString = typeof raw === "string" && NUMERIC_STRING.test(raw.trim()) ? Number(raw.trim()) : Number.NaN;
    const stringNumber = Number.isFinite(fromString);
    if (number && raw >= HYGIENE_MAX_TURN_HOLD_SECONDS) {
      lines.push(`→ ${holdPath} already ${raw} (at least ${HYGIENE_MAX_TURN_HOLD_SECONDS}); left as is`);
    } else if (stringNumber && fromString >= HYGIENE_MAX_TURN_HOLD_SECONDS) {
      lines.push(`→ ${holdPath} already ${fromString}, written as a string Hermes reads as a number (at least ${HYGIENE_MAX_TURN_HOLD_SECONDS}); left as is`);
    } else {
      const why =
        raw === undefined ? "was unset"
        : raw === null ? "was null"
        : number ? `was ${raw}, below ${HYGIENE_MAX_TURN_HOLD_SECONDS}`
        : stringNumber ? `was ${fromString} written as a string, below ${HYGIENE_MAX_TURN_HOLD_SECONDS}`
        : `was ${kindOf(raw)}, not a number`;
      doc.compression = { ...compression, hygiene_max_turn_hold_seconds: HYGIENE_MAX_TURN_HOLD_SECONDS };
      changed = true;
      lines.push(`→ set ${holdPath}: ${HYGIENE_MAX_TURN_HOLD_SECONDS} (${why}; a summary that lands inside the hold is adopted with no notice)`);
    }
  }

  // 2. The summary with reasoning off, on whatever route the box already uses.
  const auxiliary = section(doc, "auxiliary", "auxiliary");
  const route = typeof auxiliary === "string" ? auxiliary : section(auxiliary, "compression", "auxiliary.compression");
  if (typeof auxiliary === "string" || typeof route === "string") {
    lines.push(`→ warning: ${typeof auxiliary === "string" ? auxiliary : route}; left ${effortPath} unset`);
  } else {
    const raw = route.reasoning_effort;
    if (raw === undefined || raw === null || (typeof raw === "string" && !raw.trim())) {
      doc.auxiliary = { ...auxiliary, compression: { ...route, reasoning_effort: "none" } };
      changed = true;
      lines.push(`→ set ${effortPath}: none (the summary runs on the box's main model with reasoning off)`);
    } else {
      lines.push(`→ ${effortPath} already set; left as is`);
    }
  }

  if (changed) writeConfig(doc);
  for (const line of lines) console.log(line);
}

/**
 * RC42: the compaction trigger as a share of the box's context window,
 * `compression.threshold` (Hermes default 0.50, hermes_cli/config_defaults.py:562-565,
 * read at agent/agent_init.py:1421-1425; Hermes v2026.9.24). Hermes multiplies
 * it by `model.context_length` less `model.max_tokens`
 * (agent/context_compressor.py:2608-2642), so the trigger reads the same key as
 * the control plane's pin (its `HERMES_CONTEXT_LENGTH`) and the overlay holds no
 * token number of its own.
 *
 * Why 0.75 is written: Hermes raises any window under 512K to 0.75 by itself
 * (`_SMALL_CTX_THRESHOLD_PERCENT`, :1139-1142 and :2601-2605), which is the 75%
 * the boxes have had at the old pin. At 512K or more that floor is gone and
 * 0.50 applies, so at the 1,000,000 pin (Carter, CLAIMS L7597) the trigger
 * would drop to half the window. Writing 0.75 keeps it at 75% of any pin.
 */
export const COMPRESSION_THRESHOLD = 0.75;

/**
 * Make Hermes compact at 75% of the pinned window at every pin size (Carter's
 * rulings, CLAIMS L7597 and L7607). Two keys under the top-level `compression`
 * mapping:
 *
 * 1. `threshold: 0.75` (see `COMPRESSION_THRESHOLD`). A number from 0.75 to 1,
 *    or one written as a string (Hermes reads it with float()), is an
 *    operator's later trigger and is left as is. Anything else is set to 0.75:
 *    absent, null, below 0.75 (Hermes's 0.50 written out included), above 1, a
 *    boolean, a word, a list.
 * 2. `threshold_tokens: null`. Hermes caps the trigger at this many tokens
 *    (default 256,000, config_defaults.py:566-570; agent_init.py:1490-1494 reads
 *    an explicit null as "ratio only"; the cap is applied at
 *    context_compressor.py:2507-2516). Any number there is an absolute token
 *    count that stops the trigger following the pin (Hermes's 256,000 puts a
 *    1,000,000 window's trigger at about a quarter of it), so a value other
 *    than null is replaced, whatever it is.
 *
 * Never written: `model.context_length` (the control plane's pin) and every
 * other compression key (`protect_last_n` and the tool-result prune stay at
 * Hermes's defaults, CLAIMS L7607). At a pin up to about 341,000 the two keys
 * change nothing: Hermes already applies 0.75 there, and its 256,000 cap sits
 * above 75% of the window.
 *
 * `compression` not a mapping, or holding a YAML merge key, leaves both unset
 * with a warning; so does a top level that is not a mapping or holds a merge
 * key. One `→` line per key; a config value is never echoed (only a number or
 * a kind). Idempotent: a second run changes nothing and does not rewrite the
 * file. Hermes reads both keys when it builds an agent, so a box picks them up
 * at the gateway restart that ends every install and roll.
 */
export function setCompressionTrigger(): void {
  const ratioPath = "compression.threshold";
  const capPath = "compression.threshold_tokens";
  const doc: unknown = readConfig();
  if (!isMapping(doc)) {
    console.log("→ warning: the top level of config.yaml is not a mapping; left the compression trigger unset");
    return;
  }
  if ("<<" in doc) {
    console.log('→ warning: YAML merge key "<<" at the top of config.yaml; left the compression trigger unset (set it by hand)');
    return;
  }
  const compression = doc.compression ?? {};
  if (!isMapping(compression) || "<<" in compression) {
    const why = isMapping(compression) ? 'YAML merge key "<<" under compression; set them by hand' : "compression is not a mapping";
    console.log(`→ warning: ${why}; left ${ratioPath} and ${capPath} unset`);
    return;
  }
  const next: Record<string, unknown> = { ...compression };
  const lines: string[] = [];

  // 1. The trigger as a share of the pinned window.
  const raw = compression.threshold;
  const ratio =
    typeof raw === "number" && Number.isFinite(raw) ? raw
    : typeof raw === "string" && NUMERIC_STRING.test(raw.trim()) ? Number(raw.trim())
    : Number.NaN;
  if (ratio >= COMPRESSION_THRESHOLD && ratio <= 1) {
    const how = typeof raw === "string" ? ", written as a string Hermes reads as a number" : "";
    lines.push(`→ ${ratioPath} already ${ratio}${how} (from ${COMPRESSION_THRESHOLD} to 1); left as is`);
  } else {
    next.threshold = COMPRESSION_THRESHOLD;
    const range = ratio > 1 ? "above 1" : `below ${COMPRESSION_THRESHOLD}`;
    const why =
      raw === undefined ? "was unset"
      : raw === null ? "was null"
      : Number.isFinite(ratio) ? (typeof raw === "string" ? `was ${ratio} written as a string, ${range}` : `was ${ratio}, ${range}`)
      : `was ${kindOf(raw)}, not a number`;
    lines.push(`→ set ${ratioPath}: ${COMPRESSION_THRESHOLD} (${why}; Hermes compacts at 75% of model.context_length, the control plane's pin)`);
  }

  // 2. No absolute token cap on the trigger.
  const cap = compression.threshold_tokens;
  if (cap === null) {
    lines.push(`→ ${capPath} already null (no token cap; the trigger follows the pin); left as is`);
  } else {
    next.threshold_tokens = null;
    const why =
      cap === undefined ? "was unset, Hermes's default cap 256,000"
      : typeof cap === "number" && Number.isFinite(cap) ? `was ${cap}`
      : `was ${kindOf(cap)}`;
    lines.push(`→ set ${capPath}: null (${why}; a token cap stops the trigger following the pin)`);
  }

  if (next.threshold !== compression.threshold || !("threshold_tokens" in compression) || next.threshold_tokens !== cap) {
    doc.compression = next;
    writeConfig(doc);
  }
  for (const line of lines) console.log(line);
}

/**
 * CODE EXECUTION ON (rc42; Carter, DECISIONS 2026-10-15 05:1xZ): `execute_code`
 * leaves the approval gate's matcher list (install_approval.ts), and the box
 * runs it in Hermes's `strict` mode. Hermes v2026.9.24 offers two modes
 * (hermes_cli/config_defaults.py:1937-1943; tools/code_execution_tool.py:797-813):
 * `project` (its default: the session cwd with the active venv's python) and
 * `strict` (an isolated temp dir with hermes-agent's own python). Its env scrub
 * and tool whitelist apply in both; strict adds the temp dir.
 */
export const CODE_EXECUTION_MODE = "strict";

/** Why the box is not left in strict mode; `install.ts` prints it and exits non-zero at its end. */
export type CodeExecutionFailure =
  | "config-unreadable"
  | "top-level-not-mapping"
  | "merge-key-at-top"
  | "merge-key-under-code_execution"
  | "not-strict-after-write"
  | "not-strict-for-hermes"
  | "hermes-readback-failed";

/**
 * The mode as Hermes's own reader sees the file: PyYAML `safe_load` (YAML 1.1: duplicate keys, the
 * last one wins; merge keys merged) and code_execution_tool.py:803-813's normalisation. Run with
 * Hermes's interpreter, `-I`, the path as an argument; prints `strict`, `project` or nothing.
 */
const HERMES_MODE_READBACK = [
  "import sys, yaml",
  "with open(sys.argv[1], encoding='utf-8') as fh:",
  "    cfg = yaml.safe_load(fh) or {}",
  "sec = cfg.get('code_execution', {}) if isinstance(cfg, dict) else {}",
  "raw = sec.get('mode', 'project') if isinstance(sec, dict) else 'project'",
  "mode = str(raw).strip().lower()",
  "print(mode if mode in ('project', 'strict') else 'project')",
].join("\n");

/** `code_execution.mode` read back by Hermes's interpreter, or null when that read could not run. */
export function hermesCodeExecutionMode(python: string, configPath: string): string | null {
  try {
    const r = spawnSync(python, ["-I", "-c", HERMES_MODE_READBACK, configPath], { encoding: "utf8", timeout: 30_000 });
    const out = typeof r.stdout === "string" ? r.stdout.trim() : "";
    return r.status === 0 && (out === "strict" || out === "project") ? out : null;
  } catch {
    return null;
  }
}

/** `code_execution.mode` as Hermes reads it (`str(value).strip().lower()`, an unknown value is `project`). */
export function effectiveCodeExecutionMode(doc: Record<string, unknown>): string {
  const section = doc.code_execution;
  const raw = isMapping(section) ? section.mode : undefined;
  const mode = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return mode === "strict" || mode === "project" ? mode : "project";
}

/**
 * Pin `code_execution.mode: strict` (see `CODE_EXECUTION_MODE`) and VERIFY it.
 * Returns null when config.yaml, read back, says strict; otherwise the reason,
 * which `install.ts` prints as an error and turns into a non-zero exit at the
 * end of the run (fail loud, as `configureSlashAccess`), so a box never rolls
 * on quietly in Hermes's default `project` mode (rc43 fix of the two automated
 * security-review flags on ov#357, "fail-open" and "insecure-default").
 *
 * - A value Hermes already reads as strict (it lowercases and trims): left as
 *   is, the file not rewritten.
 * - Absent, `project`, an unknown word, null or a non-string: set to `strict`.
 * - `code_execution` not a mapping (a scalar, null, a list): replaced by
 *   `{mode: strict}`. Hermes cannot read any other key from it anyway.
 * - A YAML merge key at the top or under `code_execution`: nothing written and
 *   a failure (`merge-key-...`). PyYAML merges what the `yaml` package reads
 *   literally, so no write here could be sure of what Hermes sees; set it by hand.
 * - A top level that is not a mapping, or a config that cannot be read (a
 *   duplicate key included: the `yaml` package refuses it, PyYAML would take the
 *   last one): a failure.
 * - The write goes through `writeConfig` (parse, then `dumpConfig`), never a
 *   text edit. It is then read back twice: by this parser, and, given
 *   `hermesPython`, by Hermes's own PyYAML (`not-strict-for-hermes`,
 *   `hermes-readback-failed`), so a parser differential fails the run too.
 *
 * No other `code_execution` key is written. One `→` line; a config value is
 * never echoed (only `strict`, `project` or a kind). Hermes reads the mode at
 * each `execute_code` call.
 */
export function setCodeExecutionMode(options: { hermesPython?: string | null } = {}): CodeExecutionFailure | null {
  const path = "code_execution.mode";
  let doc: unknown;
  try {
    doc = readConfig();
  } catch {
    console.log(`→ error: config.yaml could not be read; ${path} not verified strict`);
    return "config-unreadable";
  }
  if (!isMapping(doc)) {
    console.log(`→ error: the top level of config.yaml is not a mapping; ${path} not set (execute_code would run in project mode)`);
    return "top-level-not-mapping";
  }
  if ("<<" in doc) {
    console.log(`→ error: YAML merge key "<<" at the top of config.yaml; ${path} not set (set it by hand)`);
    return "merge-key-at-top";
  }
  const section = doc.code_execution;
  if (isMapping(section) && "<<" in section) {
    console.log(`→ error: YAML merge key "<<" under code_execution; ${path} not set (set it by hand)`);
    return "merge-key-under-code_execution";
  }
  const raw = isMapping(section) ? section.mode : undefined;
  if (isMapping(section) && typeof raw === "string" && raw.trim().toLowerCase() === CODE_EXECUTION_MODE) {
    console.log(`→ ${path} already ${CODE_EXECUTION_MODE}; left as is`);
  } else {
    const why =
      section !== undefined && !isMapping(section) ? `code_execution was ${section === null ? "null" : kindOf(section)}, replaced`
      : raw === undefined ? "was unset, Hermes's default project"
      : raw === null ? "was null, Hermes reads project"
      : typeof raw === "string" ? (raw.trim().toLowerCase() === "project" ? "was project" : "was an unknown mode, Hermes reads project")
      : `was ${typeof raw === "number" ? "a number" : kindOf(raw)}`;
    doc.code_execution = { ...(isMapping(section) ? section : {}), mode: CODE_EXECUTION_MODE };
    writeConfig(doc);
    console.log(`→ set ${path}: ${CODE_EXECUTION_MODE} (${why}; execute_code works in a temp dir, no approval card)`);
  }
  // Read it back: what is on disk is what Hermes reads.
  let back: unknown;
  try {
    back = readConfig();
  } catch {
    back = null;
  }
  if (!isMapping(back) || effectiveCodeExecutionMode(back) !== CODE_EXECUTION_MODE) {
    console.log(`→ error: ${path} reads back as not ${CODE_EXECUTION_MODE}`);
    return "not-strict-after-write";
  }
  // And as Hermes reads it (PyYAML, YAML 1.1), when its interpreter is known: no parser differential
  // between this writer and Hermes's loader may leave the box in project mode.
  const python = options.hermesPython;
  if (python) {
    const mode = hermesCodeExecutionMode(python, join(hermesHome(), "config.yaml"));
    if (mode === null) {
      console.log(`→ error: ${path} could not be read back with Hermes's YAML loader`);
      return "hermes-readback-failed";
    }
    if (mode !== CODE_EXECUTION_MODE) {
      console.log(`→ error: Hermes's YAML loader reads ${path} as ${mode}`);
      return "not-strict-for-hermes";
    }
  }
  return null;
}

const DASHBOARD_PLUGIN = "dashboard-auth-edgecity";

/** Enable the Edge City dashboard-auth plugin and public URL for hosted dashboards. */
export function configureDashboardAuth(): void {
  const doc = readConfig();
  const plugins = { ...((doc.plugins as Record<string, unknown>) ?? {}) };
  const enabled = Array.isArray(plugins.enabled)
    ? (plugins.enabled as unknown[]).filter((n) => typeof n === "string") as string[]
    : [];
  if (!enabled.includes(DASHBOARD_PLUGIN)) enabled.push(DASHBOARD_PLUGIN);
  plugins.enabled = enabled;
  doc.plugins = plugins;

  const publicUrl = process.env.HERMES_DASHBOARD_PUBLIC_URL?.trim();
  if (publicUrl) {
    const dashboard = { ...((doc.dashboard as Record<string, unknown>) ?? {}) };
    dashboard.public_url = publicUrl.replace(/\/$/, "");
    doc.dashboard = dashboard;
  }

  writeConfig(doc);
  console.log(`→ enabled plugin ${DASHBOARD_PLUGIN}`);
}

const AV_EVENTS_PLUGIN = "av-events";

/**
 * Enable the Agent Village telemetry plugin on every tenant, token or not.
 *
 * The plugin is fail-open by construction: without `AV_EVENTS_TOKEN` no event
 * is emitted or buffered and no flusher thread starts; memory backups still
 * run when AV_BACKUP_URL, AV_BACKUP_TOKEN and the tenant id are set (the
 * control plane sets them only while village consent is in force and
 * BACKUP_WRITE_MASTER is configured). `AV_EVENTS_ENABLED=0` switches it off
 * without a redeploy. So it is always listed. Gating the listing on a token at
 * install time left it off every control-plane tenant (DATA-160): the control
 * plane writes the token into `$HERMES_HOME/.env` seconds after the installer
 * has run, and nothing re-ran the enable once it had.
 *
 * The token's presence (process environment, else `$HERMES_HOME/.env`, read
 * as the recall flag is) only shapes the log line, and a failure to read it
 * never stops the install (it falls back to the idle wording). The token is
 * never written to `config.yaml` or anywhere else: the plugin reads it at
 * session start. An `av-events` entry in `plugins.disabled` is left alone and
 * logged as a warning: it is the one way to keep the plugin off across
 * updates. Idempotent; every other `plugins.enabled` entry keeps its place.
 */
export function configureAvEvents(): void {
  const doc = readConfig();
  const plugins = { ...((doc.plugins as Record<string, unknown>) ?? {}) };
  const enabled = Array.isArray(plugins.enabled)
    ? (plugins.enabled as unknown[]).filter((n) => typeof n === "string") as string[]
    : [];
  if (!enabled.includes(AV_EVENTS_PLUGIN)) enabled.push(AV_EVENTS_PLUGIN);
  plugins.enabled = enabled;
  doc.plugins = plugins;

  writeConfig(doc);
  let present = false;
  try {
    present = Boolean(envOrDotenv("AV_EVENTS_TOKEN")?.trim());
  } catch {
    // Only the log line depends on this; an unreadable .env must not stop the install.
  }
  const idle = present
    ? ""
    : " (no AV_EVENTS_TOKEN yet; the plugin idles until the control plane writes one)";
  console.log(`→ enabled plugin ${AV_EVENTS_PLUGIN}${idle}`);
  if (Array.isArray(plugins.disabled) && (plugins.disabled as unknown[]).includes(AV_EVENTS_PLUGIN)) {
    console.log(`→ warning: ${AV_EVENTS_PLUGIN} is in plugins.disabled; Hermes will not load it`);
  }
}

const AV_APPROVAL_PLUGIN = "av-approval";

/**
 * List `av-approval` on every tenant, whatever `AV_APPROVAL_ENABLED` says.
 *
 * The plugin carries two halves. Credential custody (`_custody.py`: the
 * service keys out of every child the agent's code runs in) must run on every
 * box, so the plugin must load on every box. The gate's backstop does nothing
 * unless the switch is on (`register` returns before registering any hook when
 * it is unset or off), so listing it here blocks no tool on a box without the
 * gate. The approval step lists it too; the kill switch keeps it listed. An
 * `av-approval` entry in `plugins.disabled` is left alone and logged.
 * Idempotent; every other entry keeps its place.
 */
export function configureAvApproval(): void {
  const doc = readConfig();
  const plugins = { ...((doc.plugins as Record<string, unknown>) ?? {}) };
  const enabled = Array.isArray(plugins.enabled)
    ? (plugins.enabled as unknown[]).filter((n) => typeof n === "string") as string[]
    : [];
  if (!enabled.includes(AV_APPROVAL_PLUGIN)) enabled.push(AV_APPROVAL_PLUGIN);
  plugins.enabled = enabled;
  // SEC-1 (S3): Hermes's plugins.disabled outranks plugins.enabled, so an earlier Disable would keep
  // custody off through every upgrade. Remove exact av-approval entries; keep every other entry.
  const wasDisabled = Array.isArray(plugins.disabled) && (plugins.disabled as unknown[]).includes(AV_APPROVAL_PLUGIN);
  if (Array.isArray(plugins.disabled)) plugins.disabled = (plugins.disabled as unknown[]).filter((n) => n !== AV_APPROVAL_PLUGIN);
  doc.plugins = plugins;
  writeConfig(doc);
  console.log(`→ enabled plugin ${AV_APPROVAL_PLUGIN} (credential custody; the gate half follows AV_APPROVAL_ENABLED)`);
  if (wasDisabled) {
    console.log(`→ removed ${AV_APPROVAL_PLUGIN} from plugins.disabled (custody must run on every box)`);
  }
}

/** The bridge is inert without a reviewed projection and app bearer; writes also require daemon authority. */
export function configureVillageBridge(): void {
  const doc = readConfig();
  const plugins = { ...((doc.plugins as Record<string, unknown>) ?? {}) };
  const enabled = Array.isArray(plugins.enabled) ? plugins.enabled.filter((n): n is string => typeof n === "string") : [];
  if (!enabled.includes("village-bridge")) enabled.push("village-bridge");
  plugins.enabled = enabled;
  doc.plugins = plugins;
  writeConfig(doc);
}

/** The plugin that rewrites Index tool results (`plugins/index-links`). */
export const INDEX_LINKS_PLUGIN = "index-links";

/**
 * List `index-links` so Hermes loads the tool-result link rewrite. Idempotent.
 * `--skip-index` (`skip_index.ts`; read here from argv, as `install_index_plugin.ts` reads it, so this module's
 * imports stay as they are): the box has no Index tools for it to rewrite, so it is not listed, and an entry an
 * earlier install wrote is dropped (one line when one was).
 */
export function configureIndexLinks(skipIndex: boolean = process.argv.includes("--skip-index")): void {
  if (skipIndex) {
    for (const name of unlistPlugins([INDEX_LINKS_PLUGIN])) console.log(`→ removed plugin ${name} from plugins.enabled (--skip-index)`);
    return;
  }
  const doc = readConfig();
  const plugins = { ...((doc.plugins as Record<string, unknown>) ?? {}) };
  const enabled = Array.isArray(plugins.enabled)
    ? (plugins.enabled as unknown[]).filter((n) => typeof n === "string") as string[]
    : [];
  if (!enabled.includes(INDEX_LINKS_PLUGIN)) enabled.push(INDEX_LINKS_PLUGIN);
  plugins.enabled = enabled;
  doc.plugins = plugins;
  writeConfig(doc);
  console.log(`→ enabled plugin ${INDEX_LINKS_PLUGIN}`);
  if (Array.isArray(plugins.disabled) && (plugins.disabled as unknown[]).includes(INDEX_LINKS_PLUGIN)) {
    console.log(`→ warning: ${INDEX_LINKS_PLUGIN} is in plugins.disabled; Hermes will not load it`);
  }
}

export const RECALL_PLUGIN = "recall";

// Package-free (the mini-app installer's --no-install import chain reads the sleep switch): install/sleep_switch.ts.
export { SLEEP_MODE_ENV, dotenvFileValue, dotenvValue, sleepModeOn };


/**
 * A variable from the process environment or, when it is absent there, from
 * `$HERMES_HOME/.env` — the sidecar `/update` path runs the installer without
 * sourcing that file, and the control plane writes some variables (such as
 * `AV_EVENTS_TOKEN`) there only after the first install. A variable present in
 * the environment (even blank) is authoritative, as in `av-events`. `name`
 * must be a plain identifier (it is spliced into a regular expression).
 */
export function envOrDotenv(name: string): string | undefined {
  const fromEnv = process.env[name];
  if (fromEnv !== undefined) return fromEnv;
  return dotenvFileValue(name);
}



/** `AV_RECALL_ENABLED`, read by `envOrDotenv`. */
function recallFlag(): string | undefined {
  return envOrDotenv("AV_RECALL_ENABLED");
}


/**
 * The tenant's recall opt-in: `true` for `1|true|yes|on` (any case), `null`
 * when unset or blank (not opted in, and nothing to undo), `false` for any
 * other value.
 */
export function recallChoice(): boolean | null {
  const raw = recallFlag()?.trim().toLowerCase();
  if (!raw) return null;
  return TRUTHY.has(raw);
}

/** Add or remove `recall` in `plugins.enabled`, leaving every other entry alone. */
export function setRecallPluginEnabled(on: boolean): void {
  const doc = readConfig();
  const plugins = { ...((doc.plugins as Record<string, unknown>) ?? {}) };
  const enabled = Array.isArray(plugins.enabled)
    ? (plugins.enabled as unknown[]).filter((n) => typeof n === "string") as string[]
    : [];
  const next = on
    ? (enabled.includes(RECALL_PLUGIN) ? enabled : [...enabled, RECALL_PLUGIN])
    : enabled.filter((name) => name !== RECALL_PLUGIN);
  if (!on && next.length === enabled.length && !Array.isArray(plugins.enabled)) return;
  plugins.enabled = next;
  doc.plugins = plugins;
  writeConfig(doc);
}

/**
 * Enable the opt-in `recall` plugin (DATA-83) for a tenant that asked for it,
 * and disable it for one that explicitly opted out. A tenant that never set
 * `AV_RECALL_ENABLED` is left alone, so recall never lands on the core loop
 * by default. Idempotent. Skill staging and index removal live in
 * `install_recall.ts`.
 */
export function configureRecall(): void {
  const choice = recallChoice();
  if (choice === null) {
    console.log(`→ skipped plugin ${RECALL_PLUGIN} (opt-in: AV_RECALL_ENABLED=1)`);
    return;
  }
  setRecallPluginEnabled(choice);
  console.log(choice ? `→ enabled plugin ${RECALL_PLUGIN}` : `→ disabled plugin ${RECALL_PLUGIN} (AV_RECALL_ENABLED off)`);
}

/**
 * Drop each of `names` from `plugins.enabled` (install.ts passes `NOT_STAGED_PLUGINS`, empty from
 * rc41), so a box whose config an earlier installer wrote is healed. Writes only when an entry is
 * removed; every other entry, `plugins.disabled` included, is left as it is. The names removed, for
 * the log line.
 */
export function unlistPlugins(names: Iterable<string>): string[] {
  const doc = readConfig();
  const plugins = doc.plugins;
  if (!plugins || typeof plugins !== "object" || Array.isArray(plugins)) return [];
  const enabled = (plugins as Record<string, unknown>).enabled;
  if (!Array.isArray(enabled)) return [];
  const drop = new Set(names);
  const removed = [...new Set(enabled.filter((n): n is string => typeof n === "string" && drop.has(n)))];
  if (removed.length === 0) return [];
  doc.plugins = { ...(plugins as Record<string, unknown>), enabled: enabled.filter((n) => !(typeof n === "string" && drop.has(n))) };
  writeConfig(doc);
  return removed;
}
