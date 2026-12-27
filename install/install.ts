#!/usr/bin/env bun
/**
 * Edge Hermes installer (orchestrator).
 *
 * Installs into Hermes defaults (flat under `$HERMES_HOME`):
 *
 *   - `SOUL.md` → `$HERMES_HOME/SOUL.md` (identity; overwrites generic Hermes soul)
 *   - `AGENTS.md`, `USER.md` → `$HERMES_HOME/`
 *   - `AV_PROFILE=odin` installs `workspace/odin/{SOUL,AGENTS}.md` instead (`profile.ts`, docs/odin-profile.md)
 *   - Edge skill bundles → `$HERMES_HOME/skills/{index-network,edgeos,edge-india,…}/`
 *     (`skill_copy.ts`; `edge-india/references` is replaced, not merged, so upstream deletions land)
 *   - `--skip-index` (a box with no Index server): the Index skill is not listed (`index-network/SKILL.md` not staged,
 *     an earlier copy removed), `index-links` is not in `plugins.enabled` (an earlier entry dropped), and the staged
 *     AGENTS.md has no `index-network` skill line (`skip_index.ts`). Without the flag all three are as shipped
 *   - `--no-telegram` (a box that offers no Telegram), only while the box holds no bot token: the staged record-intention
 *     skill, and the approval skill with the gate, leave out the approvals bot's Telegram link and the words naming that
 *     bot; the Index skill and its job prompts do too, and name the app as where to approve
 *     (`box_place.ts` NO_TELEGRAM_PHRASES; `no_telegram: true` in the status file). With a token, one line
 *     `agentvillage-install: no_telegram_ignored=token_present` and nothing changed. Without the flag every file is as shipped
 *   - every file above and every staged plugin names the app at `AV_APP_URL` (`app_url.ts`: unset, Edge City's
 *     `https://agents.edgecity.live`, byte for byte as shipped); a value that is not a bare https origin stops the run
 *     before any step, `agentvillage-install: app_url_invalid`, exit 1. Set, one check line `agentvillage-install: app_url=<origin>`
 *   - on a box of a community of its own, the Index skill names that community's Index network, `AV_INDEX_NETWORK_ID`
 *     (docs/deployment.md "Another community's Index network"). Not set there: one line,
 *     `agentvillage-install: index_network_unset`, and the skill says to create no intent. On any box, a value that is
 *     not a UUID stops the run before any step, `agentvillage-install: index_network_invalid`, exit 1
 *   - a community name of its own (`--community-name`) is recorded in the status file before any step; when it cannot
 *     be, `agentvillage-install: community_name_not_recorded`, nothing installed, exit 1
 *   - retired skill bundles (`RETIRED_SKILL_DIRS`, e.g. `geo-esmeralda`) → removed from `$HERMES_HOME/skills/`
 *   - `terminal.cwd` in config.yaml → `$HERMES_HOME`
 *   - `model.default` from `$HERMES_HOME/.env` `HERMES_MODEL` when config.yaml names no model (`configureModelFromEnv`;
 *     a model already set is never touched)
 *   - Web chat home channel (`platforms.relay.home_channel`, chat "1") when `GATEWAY_RELAY_URL` is set, the relay fronts
 *     `web`, and no home is set (`configureRelayHomeChannel`; restart notices off there when unset)
 *   - Telegram display: no reasoning, no tool-progress message (only the 3-minute heartbeat; `display_defaults.ts`; `AV_DISPLAY_DEFAULTS=0` skips)
 *   - Web chat display (`display.platforms.relay`, every box): no reasoning, no tool progress, no interim messages,
 *     no "Working" heartbeat, terse busy replies, streaming on while unset (`configureRelayDisplay` in
 *     `display_defaults.ts`; `AV_DISPLAY_DEFAULTS=0` skips)
 *   - STT enabled with Groq Whisper so voice notes are auto-transcribed
 *   - Telegram slash access (SEC-6): residents run only `RESIDENT_SLASH_COMMANDS`, no Telegram user is admin;
 *     when it cannot be configured the run records `slash_access_failed` in the status file, prints
 *     `agentvillage-install: slash_access_failed=<why>` and exits non-zero after every other step
 *   - Web chat slash access (O.161 precondition p, every box): the same four keys under `platforms.relay.extra`, where
 *     Hermes reads a web chat's gate (`configureRelaySlashAccess`); a box with no relay starts nothing for the block.
 *     When it cannot be written the run records `relay_slash_access_failed`, prints
 *     `agentvillage-install: relay_slash_access_failed=<why>` and exits non-zero after every other step
 *   - LINE chat slash access and display, only when `GATEWAY_RELAY_URL` is set and `GATEWAY_RELAY_PLATFORMS` names
 *     `line`: the web chat's four slash keys, less `/verbose` (`LINE_SLASH_LEFT_OUT`), under `platforms.line.extra` and its
 *     display keys, streaming off, under
 *     `display.platforms.line`, where Hermes reads a relayed LINE chat's (`configureLineSlashAccess`,
 *     `configureLineDisplay`); no `enabled` key, so Hermes's own LINE adapter never starts. A failed gate is recorded
 *     and reported as `relay_slash_access_failed`. Otherwise nothing is written or printed
 *   - Every other platform Hermes knows (`OTHER_PLATFORMS`, and `line` on a box with no LINE chat): a chat there is
 *     offered only /help and /whoami (`configureOtherPlatformsSlashAccess`); no platform starts for its lists.
 *     A failure is recorded and reported as `relay_slash_access_failed`
 *   - Telegram backlog kept across gateway restarts (`platforms.telegram.extra.drop_pending_on_cold_boot: false`, only when unset;
 *     forced over any value under `AV_SLEEP_MODE`, docs/sleep-mode.md)
 *   - Under `AV_SLEEP_MODE` only: Hermes's Telegram adapter patched so a 409 from the doorbell webhook keeps the backlog
 *     (`hermes_runtime_patches.ts`, docs/sleep-mode.md); one check line, `agentvillage-install: telegram_conflict_patch=<word>`,
 *     at the step and in the summary, `telegram_conflict_patch` in the status file, and a loud warning when it is not in
 *     place (never fatal). With sleep mode off the adapter is not read or written
 *   - The Telegram relay pilot, when `TELEGRAM_BOT_API_BASE` is `https://<control plane host>/approval-relay/pilot`
 *     (`telegram_relay_pilot.ts`, docs/telegram-relay-pilot.md): Hermes's Telegram Bot API address
 *     (`platforms.telegram.extra.base_url`, `base_file_url`) set to the relay, `drop_pending_on_cold_boot: false` forced
 *     by the pilot step itself,
 *     every bot token of the real form taken out of `$HERMES_HOME/.env`, and Hermes's standalone Telegram sends patched
 *     to the same address (`hermes_runtime_patches.ts`; check line `agentvillage-install: telegram_sends_patch=<word>`).
 *     Unset or empty: none of it, and an address the pilot wrote is taken out again. Any other value: one warning line,
 *     nothing changed. The check line `agentvillage-install: telegram_relay_pilot=<on|invalid>` when it is set
 *   - Cron in village time (`timezone: Asia/Kolkata`, only when no zone is configured; a loud warning when another is)
 *   - `cron.script_timeout_seconds: 120` when unset, Hermes's default 3600, or lower (the proactive triggers' budgets)
 *   - `context_file_max_chars: 48000` unless already 48000 or more (Hermes's dynamic 21,600 cap truncated AGENTS.md)
 *   - `compression.threshold: 0.75` unless already 0.75-1, and `compression.threshold_tokens: null` (RC42: compaction
 *     at 75% of the control plane's `model.context_length` pin at any window, the 1,000,000 pin included)
 *   - `agent.disabled_toolsets` gets `browser` on an image box of a community of its own where Hermes has no browser it can
 *     start, and loses it at the first install that finds one (`configureBrowser` in browser.ts; `browser_off` in the status file)
 *   - `code_execution.mode: strict` (RC42 CODE EXECUTION ON: `execute_code` is off the approval gate's list and
 *     works in a temp dir), read back by this parser and by Hermes's PyYAML; when it is not strict the run prints
 *     `agentvillage-install: code_execution_failed=<why>` and exits non-zero after every other step (rc43)
 *   - Index MCP + morning digest cron (`install_index.ts`)
 *   - Index Hermes plugin (`index-network`) for `AV_MORALMOD_ARM=on` residents only: installed at the
 *     reviewed commit `INDEX_PLUGIN_REF` (no Hermes call once there), listed in `plugins.enabled`, and
 *     `$HERMES_HOME/index/negotiator.ts` seeded only when absent; an `index-network` entry in
 *     `plugins.disabled` is left alone; OFF drops it from `plugins.enabled` and removes the plugin's
 *     `Index morning` cron job and launcher. A failure does not fail the
 *     install: `index_plugin_failed` in the status file and one line,
 *     `agentvillage-install: index_plugin_failed=<hermes|config|seed|gate|sidecar|release_unpinned|moralmod_cleanup>` (`install_index_plugin.ts`);
 *     ON patches the installed `sidecar.py` to an env allowlist first, and is not enabled when it cannot (`sidecar`);
 *     the managed MoralMod release runs for ON only and only when it is the pinned one (`release_unpinned`);
 *     an OFF or unset arm with MoralMod files present is OFF (`index_plugin_note`: `moralmod_arm_not_on`) and removes
 *     the managed MoralMod files (`moralmod_cleanup` when one could not be removed)
 *   - D3 memory provider: `memory.provider: village-memory` (`village_memory.ts`; never fatal)
 *   - opt-in recall skill + plugin when `AV_RECALL_ENABLED=1` (`install_recall.ts`)
 *   - opt-in approval.md gate when `AV_APPROVAL_ENABLED=1` (`install_approval.ts`):
 *     a failure there exits non-zero, because an opted-in tenant left ungated
 *     is the failure the gate exists to prevent
 *   - unrelated historical Index cron update failures remain warning-only; covered
 *     post-village failures/readback uncertainty fail before automatic restart. Every run writes `$HERMES_HOME/av-events/install-status.json`
 *     (`install_status.ts`, `cron_failed` empty when none failed), and a run
 *     with failures prints one line, `agentvillage-install: cron_failed=<n>`
 *
 * Usage (from repo root):
 *   bun install/install.ts --index-api-key <KEY>
 *   bun install/install.ts --index-api-key <KEY> --dev
 *   bun install/install.ts --index-api-key <KEY> --wipe-user
 *   bun install/install.ts --index-api-key <KEY> --no-restart   # containers (gateway starts after)
 *   bun install/install.ts ... --no-restart --attempt <id>       # v3 image boxes: one flight, a lock,
 *                                                                # an attempt record and the image's ref
 *                                                                # on success (install_attempt.ts)
 */

import {
  chmodSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execSync, spawnSync } from "node:child_process";

import { INDEX_NETWORK_ENV, type IndexNetworkCode, indexNetwork } from "../skills/index-network/scripts/index-mcp";
import { APP_URL_INVALID_LINE, type AppUrl, AppUrlInvalid, appUrlLine, appUrlSetting, copyRendered, renderAppUrlText } from "./app_url";

import { installProfileIdentity, resolveProfile, RESIDENT_ONLY_PLUGINS } from "./profile";
import { installIndex } from "./install_index";
import { type IndexPluginFailure, type IndexPluginNote, indexPluginFailedLine, installIndexPlugin, recordIndexPluginStatus, setIndexPluginEnabled } from "./install_index_plugin";
import { installEdgeos } from "./install_edgeos";
import { safeInstallRecall, wipeRecallIndex } from "./install_recall";
import { safeConfigureAvElicit } from "./av_elicit"; // GC-ELICIT
import { safeConfigureVillageMemory } from "./village_memory";
import { gateReceiptLine, lastInstallVerified, NOT_STAGED_PLUGINS, resolveHermesPython, runApprovalStep, stagePlugins } from "./install_approval";
import {
  capModelMaxTokens,
  configureAvEvents,
  configureAvApproval,
  configureVillageBridge,
  configureCronScriptTimeout,
  configureCronWrapResponse,
  configureIndexLinks,
  configureDashboardAuth,
  configureHostedGateway,
  configParseFailure,
  configureModelAllow,
  configureModelFallback,
  configureModelFromEnv,
  configureLineSlashAccess,
  configureOtherPlatformsSlashAccess,
  configureRelayHomeChannel,
  configureRelaySlashAccess,
  configureSlashAccess,
  configureSleepIdleTail,
  configureStt,
  configureVillageTimezone,
  disableTelegramLinkPreviews,
  keepTelegramBacklogOnColdBoot,
  setCodeExecutionMode,
  sleepModeOn,
  setCompactionSettings,
  setCompressionTrigger,
  setContextFileMaxChars,
  setTerminalCwd,
  unlistPlugins,
} from "./config";
import { configureLineDisplay, configureRelayDisplay, configureTelegramDisplay } from "./display_defaults";
import { configureAvDisplay, configureVillageMenu } from "./av_display";
import { configureBrowser } from "./browser";
import { configureAvGodconst } from "./av_godconst";
import { configureAvVote } from "./av_vote";
import { configureAvRate } from "./av_rate";
import { copySkillBundles, removeLeftOutSkills, removeRetiredSkillDirs, removeSkillFiles } from "./skill_copy";
import { ENTRY_ONLY_SKILLS, type ServiceSkill, skillsNotHere } from "./community_skills";
import { INDEX_SKILL_ENTRY_FILES, skipIndexRun, withoutIndexSkillLine, withoutIndexWelcome } from "./skip_index";
import { hermesBin, hermesExecEnv, hermesRunner } from "./hermes_cli";
import {
  DEFAULT_COMMUNITY_SKILLS,
  hermesHome,
  skillNamesFor,
  skillsDir,
  targetWorkspace,
} from "./paths";
import { captureWelcomeState, restoreWelcomeState } from "./welcome_state";
import { describeResult, regenerateKnowledgeIndex } from "./knowledge-index";
import { auditPostVillageJobs } from "./post_village_audit";
import { postVillageKeyForJob } from "../skills/index-network/scripts/post-village-policy";
import { recordPostVillageAuditStatus } from "./install_status";
import { cronFailedLine, recordSlashAccessStatus, slashAccessFailedLine, writeInstallStatus } from "./install_status";
import { recordRelaySlashAccessStatus, relaySlashAccessFailedLine } from "./install_status";
import { modelAllowFailedLine, recordModelAllowStatus } from "./install_status";
import { recordBoxNamesStatus, recordIndexSkippedStatus, recordNoTelegramStatus, recordTelegramConflictPatchStatus } from "./install_status";
import { type BoxNames, BoxNameInvalid, boxNameInvalidLine, boxNamesFromArgs, NO_NAMES, noTelegramStaging, ownCommunity, placeAgentsMd } from "./box_place";
import { communityFeaturesOff, recordedNames, skillsLeftOut } from "../skills/agent-profile/scripts/box-community";
import { isShippedSkillFile } from "./shipped_skill";
import { SHIPPED_SKILL_TEXTS } from "./shipped_skill_texts";
import {
  patchHermesTelegramConflict,
  TELEGRAM_CONFLICT_PATCH_OK,
  TELEGRAM_SENDS_PATCH_OK,
  telegramConflictPatchLine,
  telegramSendsPatchLine,
  type TelegramConflictPatchStatus,
  type TelegramSendsPatchStatus,
} from "./hermes_runtime_patches";
import { applyTelegramRelayPilot, relayPilotLine, relayPilotSwitch } from "./telegram_relay_pilot";
import { beginInstallAttempt } from "./install_attempt";
import { archivePushOn } from "./archive_option";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const SOURCE_WORKSPACE = join(SCRIPT_DIR, "../workspace");
const SOURCE_SKILLS = join(SCRIPT_DIR, "../skills");
const SOURCE_PLUGINS = join(SCRIPT_DIR, "../plugins");
const TARGET_HOME = targetWorkspace();

function ensureHermesAvailable(): void {
  if (process.argv.includes("--no-restart")) return;

  const bin = hermesBin();
  try {
    execSync(`"${bin}" --version`, { stdio: "ignore", env: hermesExecEnv() });
  } catch {
    console.error("error: `hermes` CLI not found on PATH");
    console.error("       install Hermes first: https://github.com/NousResearch/hermes-agent");
    process.exit(1);
  }
}

function removeLegacyWorkspaceEdge(): void {
  const legacy = join(hermesHome(), "workspace", "edge");
  if (!existsSync(legacy)) return;
  rmSync(legacy, { recursive: true, force: true });
  console.log(`→ removed legacy ${legacy}`);
}

function removeRetiredFiles(): void {
  // SCHEDULE.md is no longer shipped; clear stale copies from prior installs.
  const stale = join(hermesHome(), "SCHEDULE.md");
  if (existsSync(stale)) {
    rmSync(stale, { force: true });
    console.log(`→ removed retired ${stale}`);
  }
}

function copySoulFile(names: BoxNames): void {
  const profile = resolveProfile();
  const written = installProfileIdentity(
    SOURCE_WORKSPACE,
    hermesHome(),
    profile,
    process.argv.includes("--preserve-context"),
    undefined,
    names,
  );
  for (const name of written) console.log(`→ wrote ${name} to ${join(hermesHome(), name)} (profile ${profile})`);
}

function copyWorkspaceFiles(
  wipeUser: boolean, app: AppUrl | null = appUrlSetting(), skipIndex = false,
  names: BoxNames = { community: null, agent: null }, featuresOff = false,
): void {
  if (!existsSync(SOURCE_WORKSPACE)) {
    console.error(`error: bundled workspace missing at ${SOURCE_WORKSPACE}`);
    process.exit(1);
  }

  let copied = 0;
  let preservedUserNotes = false;
  for (const entry of readdirSync(SOURCE_WORKSPACE)) {
    if (entry === "SOUL.md") continue;
    // ODIN's AGENTS.md is written by copySoulFile; the resident AGENTS.md and USER.md are not his.
    if (resolveProfile() === "odin" && (entry === "AGENTS.md" || entry === "USER.md")) continue;

    const sourcePath = join(SOURCE_WORKSPACE, entry);
    const targetPath = join(TARGET_HOME, entry);
    const stat = statSync(sourcePath);

    if (stat.isDirectory()) continue;

    if (!entry.endsWith(".md")) continue;
    if (process.argv.includes("--preserve-context") && existsSync(targetPath)) continue;


    if (entry === "USER.md" && !wipeUser && existsSync(targetPath)) {
      preservedUserNotes = true;
      continue;
    }
    if (entry === "AGENTS.md" && (skipIndex || names.community !== null || names.agent !== null || featuresOff)) {
      // --skip-index (skip_index.ts): the skill list without the Index skill, which this box does not list. The box's
      // names and a community with no EdgeOS features (box_place.ts), placed after the address render so a name is
      // staged exactly as given.
      const shipped = readFileSync(sourcePath, "utf8");
      const indexed = skipIndex ? withoutIndexWelcome(withoutIndexSkillLine(shipped)) : shipped;
      writeFileSync(targetPath, placeAgentsMd(renderAppUrlText(indexed, app), names, featuresOff));
      chmodSync(targetPath, stat.mode & 0o7777);
      copied++;
      continue;
    }
    copyRendered(sourcePath, targetPath, app);
    copied++;
  }

  console.log(`→ staged ${copied} project files into ${TARGET_HOME}`);
  if (preservedUserNotes) {
    console.log("  (USER.md preserved — pass --wipe-user to overwrite it)");
  }

  if (wipeUser) {
    const filesToWipe = [
      join(TARGET_HOME, "MEMORY.md"),
      join(TARGET_HOME, "memory", "agentvillage-state.json"),
      join(TARGET_HOME, "memory", "edge-state.json"),
      join(TARGET_HOME, "memory", "welcome-state.json"),
    ];
    for (const path of filesToWipe) {
      if (existsSync(path)) {
        rmSync(path, { force: true });
        console.log(`→ removed ${path.replace(TARGET_HOME + "/", "")} (--wipe-user)`);
      }
    }
    // What the previous user shared goes first, then the recall index, which holds copies of
    // MEMORY.md, notes and knowledge files; the epoch keeps earlier conversations out of any
    // future index. (The other order left a window in which a live recall could re-index the
    // old knowledge files after the index wipe.)
    wipeKnowledgeAgentvillage();
    wipeRecallIndex();
  }
}

/**
 * `--wipe-user`: what the previous user shared on the Context page
 * (`knowledge/agentvillage/`, written by the control plane's renderer), then
 * `knowledge/index.md` regenerated. `knowledge/edge-india/` (public) and
 * `knowledge-prev/` stay. A failed index step is a warning, never fatal.
 */
function wipeKnowledgeAgentvillage(): void {
  const target = join(TARGET_HOME, "knowledge", "agentvillage");
  let present = true;
  try {
    lstatSync(target); // a dangling symlink counts: it goes too
  } catch {
    present = false;
  }
  if (present) {
    rmSync(target, { recursive: true, force: true });
    console.log(`→ removed ${target.replace(TARGET_HOME + "/", "")} (--wipe-user)`);
  }
  try {
    console.log(`→ ${describeResult(regenerateKnowledgeIndex(TARGET_HOME))}`);
  } catch {
    console.warn("  warning: could not regenerate knowledge/index.md");
  }
}

/**
 * N3 (R3 fix round 2): `before-approval` stages every plugin but an installed
 * `av-approval`, whose new copy waits for the approval step (`after-approval`,
 * below): its matcher list must never run ahead of the hooks block that step
 * writes (`stagePlugins` in install_approval.ts).
 */
function copyPluginFiles(phase: "before-approval" | "after-approval"): void {
  const target = join(hermesHome(), "plugins");
  const copied = stagePlugins(SOURCE_PLUGINS, target, phase);
  if (copied > 0) console.log(`→ staged ${copied} plugin files into ${target}${phase === "after-approval" ? " (av-approval, after the approval step)" : ""}`);
}

function copySkillFiles(skipIndex = false, names: BoxNames = NO_NAMES, notHere: readonly ServiceSkill[] = [], before: BoxNames = NO_NAMES): void {
  const targetSkillsRoot = skillsDir();
  removeRetiredSkillDirs(targetSkillsRoot);
  // A community of its own (box_place.ts ownCommunity): not the default community's skills (paths.ts
  // DEFAULT_COMMUNITY_SKILLS), and a copy an earlier install left goes. Otherwise every bundle, as before.
  const own = ownCommunity(names.community);
  const entryOnly = (name: string): boolean => (ENTRY_ONLY_SKILLS as readonly string[]).includes(name);
  // Nor, of the shared skills, those whose service this box does without (community_skills.ts skillsNotHere).
  const skills = skillNamesFor(own).filter((name) => entryOnly(name) || !(notHere as readonly string[]).includes(name));
  if (own) removeRetiredSkillDirs(targetSkillsRoot, DEFAULT_COMMUNITY_SKILLS, console.log, skills);
  removeLeftOutSkills(targetSkillsRoot, notHere, ENTRY_ONLY_SKILLS, Object.keys(SHIPPED_SKILL_TEXTS),
    (file, bytes) => isShippedSkillFile(file, bytes, [names, before]));
  // --skip-index (skip_index.ts): the Index skill's SKILL.md is not staged, and a copy an earlier install left goes.
  if (skipIndex) removeSkillFiles(targetSkillsRoot, INDEX_SKILL_ENTRY_FILES);
  // The box's names in the skill files that name the community or the agent (box_place.ts STAGED_PHRASES).
  const leaveOut = [...(skipIndex ? INDEX_SKILL_ENTRY_FILES : []), ...notHere.filter(entryOnly).map((name) => `${name}/SKILL.md`)];
  const copied = copySkillBundles(SOURCE_SKILLS, targetSkillsRoot, skills, undefined, leaveOut, names);
  if (copied > 0) {
    console.log(`→ staged ${copied} files into ${targetSkillsRoot}/{${skills.join(",")}}${skipIndex ? ` (--skip-index: not ${INDEX_SKILL_ENTRY_FILES.join(", ")})` : ""}`);
  }
  if (notHere.length > 0) console.log(`→ skills this community has no service for: not listed (${notHere.join(", ")})`);
}

/**
 * The Index Hermes plugin for ON residents (`install_index_plugin.ts`). A failure does not stop the
 * install: it is recorded in the status file and returned for the one stdout line.
 */
function installIndexHermesPlugin(): IndexPluginFailure | null {
  if (resolveProfile() !== "resident") return null; // ODIN has no Index plugin
  let failed: IndexPluginFailure | null;
  let note: IndexPluginNote | undefined;
  try {
    // 60 s: one call inside the control plane's 300 s bound on the whole install (refute S3).
    // OV-249 (B): an ON resident gets the plugin only behind a gate this run verified.
    ({ failed, note } = installIndexPlugin(hermesRunner(hermesBin(), hermesExecEnv(), 60_000), process.argv, lastInstallVerified()));
  } catch (err) {
    const kind = err instanceof Error ? err.name : typeof err;
    console.warn(`  warning: index-network plugin step failed (${kind}); core install continues`);
    failed = "hermes";
    // OV-249 fix round 2 (R2-N2): a throw may come before the withheld check, so an earlier
    // enabled entry would survive; drop it, best effort (fail closed: no plugin, not an ungated one).
    try {
      if (setIndexPluginEnabled(false)) console.log("→ index-network plugin: removed from plugins.enabled after the failure");
    } catch {
      // The failure above is already reported.
    }
  }
  try {
    recordIndexPluginStatus(hermesHome(), failed, note);
  } catch {
    console.warn("  warning: could not record the index-network plugin step in av-events/install-status.json");
  }
  return failed;
}

function restartGateway(): void {
  console.log("→ restarting gateway");
  try {
    const bin = hermesBin();
    execSync(`"${bin}" gateway restart`, {
      stdio: ["ignore", "ignore", "inherit"],
      env: hermesExecEnv(),
    });
  } catch {
    console.warn("  warning: could not restart gateway — run manually: hermes gateway restart");
  }
}

/**
 * The archive pusher's redaction module (lead ANSWER L73733; install/archive_redaction_install.ts), fetched from the
 * control plane over the box's relay signature, checked against the image's pin. Its own process (the fetch is
 * async; this installer is not), bounded at 60 s. Never fatal: the pusher sends nothing without the module, and its
 * `start` fetches it again when it is missing. Returns the step's code; nothing runs with the switch off.
 */
function installArchiveRedaction(): string {
  const r = spawnSync(process.execPath, ["--no-env-file", join(SCRIPT_DIR, "archive_redaction_install.ts")], { env: process.env, encoding: "utf8", timeout: 60_000 });
  try {
    const code = (JSON.parse(String(r.stdout ?? "").trim().split("\n").pop() ?? "") as { archive_redaction?: unknown }).archive_redaction;
    return typeof code === "string" && /^[a-z0-9_-]{1,40}$/.test(code) ? code : "redaction_step_failed";
  } catch {
    return "redaction_step_failed";
  }
}

const indexNetworkLine = (code: IndexNetworkCode): string => `agentvillage-install: ${code}`;

function main(): void {
  ensureHermesAvailable();

  // The box's names (--community-name, --agent-name; box_place.ts): a value the check refuses stops here, before any
  // step, as a bad address does. The value is never printed.
  let names: BoxNames;
  try {
    names = boxNamesFromArgs();
  } catch (error) {
    if (!(error instanceof BoxNameInvalid)) throw error;
    console.log(boxNameInvalidLine(error));
    console.error(`error: ${error.message}; nothing installed`);
    process.exitCode = 1;
    return;
  }

  // A community of its own is recorded before any step, so whatever fails below the box's status file says whose it is
  // (a file with no name is the default community's box). What is already there is kept; a file that is missing or
  // cannot be read is written new.
  // The names the last install recorded, which its staged files carry (shipped_skill.ts).
  const before = recordedNames(hermesHome());
  if (ownCommunity(names.community)) {
    try {
      if (!recordBoxNamesStatus(hermesHome(), names)) writeInstallStatus(hermesHome(), [], new Date(), names);
    } catch {
      console.log("agentvillage-install: community_name_not_recorded");
      console.error("error: the community's name could not be recorded in av-events/install-status.json; nothing installed");
      process.exitCode = 1;
      return;
    }
  }

  // SEC-6 fix round 2: a config.yaml the installer cannot parse (a duplicate key: PyYAML keeps the
  // last value, which could ungate) would crash the first config step before the slash gate is
  // written. Record it and stop here, fail closed.
  const parseFailed = configParseFailure();
  if (parseFailed) {
    try {
      // Nothing was staged, so what the last install left out still is.
      writeInstallStatus(hermesHome(), [], new Date(), names, ownCommunity(names.community) ? [...skillsLeftOut(hermesHome())] : []);
      recordSlashAccessStatus(hermesHome(), parseFailed);
      recordRelaySlashAccessStatus(hermesHome(), parseFailed);
      recordModelAllowStatus(hermesHome(), parseFailed);
    } catch {
      console.warn("  warning: could not write av-events/install-status.json");
    }
    console.log(slashAccessFailedLine(parseFailed));
    console.log(relaySlashAccessFailedLine(parseFailed));
    console.log(modelAllowFailedLine(parseFailed));
    console.error("error: config.yaml could not be parsed; nothing installed, slash access not configured");
    process.exitCode = 1;
    return;
  }

  // The app's address (AV_APP_URL, app_url.ts): every file staged below names it. A value that is not a bare https
  // origin stops here, before any step, fail closed: no box runs half on one address and half on another.
  let app: AppUrl | null;
  try {
    app = appUrlSetting();
  } catch (error) {
    if (!(error instanceof AppUrlInvalid)) throw error;
    console.log(APP_URL_INVALID_LINE);
    console.error(`error: ${error.message}; nothing installed`);
    process.exitCode = 1;
    return;
  }

  // The Index network of this box's community (AV_INDEX_NETWORK_ID, index-mcp.ts indexNetwork): a value that is not an
  // id stops here, before any step. The value is never printed.
  const network = indexNetwork(hermesHome(), ownCommunity(names.community));
  if (network.code === "index_network_invalid") {
    console.log(indexNetworkLine(network.code));
    console.error(`error: ${INDEX_NETWORK_ENV} must be the UUID of an Index network; nothing installed`);
    process.exitCode = 1;
    return;
  }

  const wipeUser = process.argv.includes("--wipe-user");
  const welcomeState = wipeUser ? null : captureWelcomeState(TARGET_HOME);

  console.log("Edge Hermes installer");
  console.log("===================");
  console.log("");
  if (app) console.log(appUrlLine(app));

  const resident = resolveProfile() === "resident";
  const skipIndex = skipIndexRun();
  // --no-telegram with no bot token on the box (box_place.ts noTelegramStaging): the staged skills leave out the
  // approvals bot's Telegram link. Without the flag, or with a token, every staged file is as before.
  // A community of its own: the shared skills whose service this box does without, and their words (community_skills.ts).
  const notHere = resident ? skillsNotHere({ home: hermesHome(), ownCommunity: ownCommunity(names.community), skipIndex }) : [];
  const placed: BoxNames = resident && ownCommunity(names.community)
    ? { ...names, leftOut: skipIndex ? [...notHere, "index-network"] : notHere } : names;
  const placing: BoxNames = network.id === null ? placed : { ...placed, indexNetwork: network.id };
  const staging: BoxNames = noTelegramStaging(hermesHome()) ? { ...placing, noTelegram: true } : placing;
  // Not told it, on a box of a community of its own with Index: the box creates no intent until it is (and reinstalled).
  if (network.code !== null && !skipIndex) console.log(indexNetworkLine(network.code));
  removeLegacyWorkspaceEdge();
  removeRetiredFiles();
  copySoulFile(placed);
  copyWorkspaceFiles(wipeUser, app, skipIndex, placed, communityFeaturesOff(hermesHome()));
  copySkillFiles(skipIndex, staging, notHere, before);
  copyPluginFiles("before-approval");
  setTerminalCwd();
  // A box the control plane's model step never reached (an image box's own flight): the turn model from .env HERMES_MODEL.
  configureModelFromEnv();
  capModelMaxTokens();
  configureModelFallback();
  configureStt();
  configureHostedGateway();
  // SEC-6: fail loud (fix round 1, S3): recorded below, and the run exits non-zero at its end.
  const slashAccessFailed = configureSlashAccess();
  // O.161 precondition p: the same gate for the web chat (Hermes's `relay` platform); fails loud the same way.
  const webSlashAccessFailed = configureRelaySlashAccess();
  // A relay that fronts LINE chats too: the same gate where Hermes reads a LINE chat's (off: nothing written or printed).
  const lineSlashAccessFailed = configureLineSlashAccess();
  // Every other platform Hermes knows, which this installer does not serve: only /help and /whoami.
  const otherSlashAccessFailed = configureOtherPlatformsSlashAccess();
  // Recorded and reported as the one relay chat step, the web chat's reason first.
  const relaySlashAccessFailed = webSlashAccessFailed ?? lineSlashAccessFailed ?? otherSlashAccessFailed;
  // A relay that fronts the web chat: its home channel (cron deliveries; no "No home channel" notice each turn).
  configureRelayHomeChannel();
  // SEC-6 half 2: the model observer's local list; fail loud like the step above.
  const modelAllowFailed = configureModelAllow();
  // The Telegram relay pilot's switch (TELEGRAM_BOT_API_BASE, telegram_relay_pilot.ts): read once for every step below.
  const relayPilot = relayPilotSwitch();
  keepTelegramBacklogOnColdBoot();
  // v3 sleep mode only: Hermes's idle tail before it suspends its own box (AV_IDLE_TAIL_MIN). Off: config untouched.
  configureSleepIdleTail();
  // v3 sleep mode only: a 409 from the doorbell webhook keeps the backlog (docs/sleep-mode.md). Off: adapter.py untouched.
  const telegramConflictPatch: TelegramConflictPatchStatus | null = sleepModeOn() ? patchHermesTelegramConflict() : null;
  disableTelegramLinkPreviews();
  // The relay pilot: unset or empty, nothing is read or written here but an address the pilot wrote, taken out again.
  const telegramSendsPatch: TelegramSendsPatchStatus | null = applyTelegramRelayPilot(relayPilot);
  // A community of its own with no zone given: no default community's zone (config.ts configureVillageTimezone).
  configureVillageTimezone(ownCommunity(names.community));
  configureCronScriptTimeout();
  configureCronWrapResponse();
  setContextFileMaxChars();
  setCompactionSettings();
  setCompressionTrigger();
  // rc43 (ov#357 review flags): fail loud like the two steps above; recorded, the run exits non-zero at its end.
  const codeExecFailed = setCodeExecutionMode({ hermesPython: resolveHermesPython() });
  configureTelegramDisplay();
  configureRelayDisplay();
  // A relay that fronts LINE chats: display.platforms.line (off: nothing read, written or printed).
  configureLineDisplay();
  // An image box of a community of its own whose Hermes finds no browser: its browser tool is not offered (browser.ts).
  // Every other box: nothing asked, nothing written.
  if (ownCommunity(names.community)) configureBrowser(resolveHermesPython());
  configureDashboardAuth();
  configureAvEvents();
  configureAvApproval();
  // ODIN-PROFILE: the village bridge, av-vote, the Index plugin, its crons and EdgeOS are the resident's.
  if (resident) configureVillageBridge();
  else for (const name of unlistPlugins(RESIDENT_ONLY_PLUGINS)) console.log(`→ removed plugin ${name} from plugins.enabled (profile odin)`);
  for (const name of unlistPlugins(NOT_STAGED_PLUGINS)) console.log(`→ removed plugin ${name} from plugins.enabled (not staged: OV-300 M1)`);
  if (resident) configureIndexLinks();
  configureAvDisplay();
  if (resident) configureAvVote();
  // rc44 (RESIDENT-UX): av-display's /village in Telegram's command menu (past the 60-slot cap otherwise).
  configureVillageMenu();
  // Suggestion rating cards (plugins/av-rate): enabled, and allowed to hand the recorded rating to the agent.
  configureAvRate();
  // GC-TELEGRAM-BALLOT (plugins/av-godconst): residents only; dark until the control plane writes its flag and key.
  if (resident) configureAvGodconst();
  // Opt-in and off the core path: a failure here is counted, never fatal.
  safeInstallRecall(SOURCE_SKILLS, staging);
  // GC-ELICIT (av_elicit.ts): opt-in on AV_ELICIT_ENABLED, set per tenant by the control plane; unset changes nothing;
  // never fatal. Resident only: an ODIN box is no voter (av-elicit is in RESIDENT_ONLY_PLUGINS, unlisted above).
  if (resident) safeConfigureAvElicit();
  // D3: the memory provider (staged above with every plugin); a failure is logged, never fatal.
  safeConfigureVillageMemory();

  // Retain warning semantics for unrelated historical cron failures. Covered post-village
  // failures are additionally fatal in the independent audit before any restart below.
  // Every run records the complete cron failure list in the status file.
  let cronFailures: string[] = [];
  if (!resident) {
    console.log("→ index network: not installed (profile odin)");
  } else if (skipIndex) {
    console.log("→ index network: unconfigured (--skip-index); the Index skill is not listed and index-links is not enabled");
  } else {
    cronFailures = installIndex(ownCommunity(names.community));
  }
  // With the skills left out, whose lines the welcome and /village leave out too, and the box's names, for the welcome gate and the name gate (box-community.ts); a run without a flag leaves its field out.
  try {
    writeInstallStatus(hermesHome(), cronFailures, new Date(), names, notHere);
  } catch {
    console.warn("  warning: could not write av-events/install-status.json");
  }
  // --no-telegram that took effect: the mark the welcome reads (box-community.ts stagedWithoutTelegram); a run without it leaves it out.
  if (staging.noTelegram === true) {
    try {
      if (!recordNoTelegramStatus(hermesHome())) throw new Error("status");
    } catch {
      console.warn("  warning: could not record no_telegram in av-events/install-status.json");
    }
  }
  // --skip-index: the welcome gate reads this mark (no Index call, no intents part); a run without the flag leaves it out.
  if (skipIndex) {
    try {
      if (!recordIndexSkippedStatus(hermesHome())) throw new Error("status");
    } catch {
      console.warn("  warning: could not record index_skipped in av-events/install-status.json");
    }
  }
  try {
    recordSlashAccessStatus(hermesHome(), slashAccessFailed);
  } catch {
    console.warn("  warning: could not record the slash access step in av-events/install-status.json");
  }
  try {
    recordRelaySlashAccessStatus(hermesHome(), relaySlashAccessFailed);
  } catch {
    console.warn("  warning: could not record the web chat slash access step in av-events/install-status.json");
  }
  try {
    recordModelAllowStatus(hermesHome(), modelAllowFailed);
  } catch {
    console.warn("  warning: could not record the model_allow step in av-events/install-status.json");
  }
  if (telegramConflictPatch) {
    try {
      recordTelegramConflictPatchStatus(hermesHome(), telegramConflictPatch);
    } catch {
      console.warn("  warning: could not record the Telegram conflict patch in av-events/install-status.json");
    }
  }
  if (resident) installEdgeos();
  restoreWelcomeState(welcomeState);

  // Opt-in (DATA-43), and the one step that is not fail-open: with
  // AV_APPROVAL_ENABLED on, missing credentials or a failed self-check stop
  // the install with a named reason before the gateway is restarted.
  if (!runApprovalStep(SOURCE_SKILLS, { names: staging })) {
    console.error("error: the approval gate was requested (AV_APPROVAL_ENABLED) but not installed; gateway not restarted");
    process.exit(1);
  }
  // N3: the av-approval plugin only after its hooks block is written.
  copyPluginFiles("after-approval");
  const indexPluginFailed = installIndexHermesPlugin();
  // Slice 7 (lead ANSWER L73733): with the archive switch on only, the redaction module from the control plane.
  const archiveRedaction = archivePushOn(process.env) ? installArchiveRedaction() : null;

  // Read-only even when reconciliation/context copying was skipped. Audit actual records, never infer OFF from a flag.
  const postVillageAudit = auditPostVillageJobs(hermesHome());
  if (cronFailures.some((name) => postVillageKeyForJob(name) !== null)) {
    postVillageAudit.status = "unverified";
    postVillageAudit.reasons.push("covered-reconciliation-failed");
  }
  try {
    if (!recordPostVillageAuditStatus(hermesHome(), postVillageAudit)) throw new Error("status");
  } catch {
    postVillageAudit.status = "unverified";
    postVillageAudit.reasons.push("audit-status-write-failed");
  }
  console.log(`agentvillage-install: post_village_policy=${JSON.stringify(postVillageAudit)}`);
  if (postVillageAudit.status === "unverified") {
    console.error("error: covered post-village job state is unverified; gateway not restarted; inspect the fixed audit reasons");
    process.exitCode = 1;
    return;
  }
  if (!process.argv.includes("--no-restart")) {
    restartGateway();
  }

  if (indexPluginFailed) console.log(indexPluginFailedLine(indexPluginFailed));
  if (archiveRedaction) console.log(`agentvillage-install: archive_redaction=${archiveRedaction}`);
  if (telegramConflictPatch) {
    console.log(telegramConflictPatchLine(telegramConflictPatch));
    if (!TELEGRAM_CONFLICT_PATCH_OK.has(telegramConflictPatch)) {
      console.error(
        `warning: sleep mode is on but the Hermes Telegram conflict patch is not in place (${telegramConflictPatch}); `
        + "a doorbell 409 drops the messages Telegram holds for this bot. See docs/sleep-mode.md.",
      );
    }
  }
  if (relayPilot.state !== "off") console.log(relayPilotLine(relayPilot));
  if (telegramSendsPatch) {
    console.log(telegramSendsPatchLine(telegramSendsPatch));
    if (!TELEGRAM_SENDS_PATCH_OK.has(telegramSendsPatch)) {
      console.error(
        `warning: the Telegram relay pilot is on but the Hermes Telegram sends patch is not in place (${telegramSendsPatch}); `
        + "the send_message tool and scheduled deliveries to Telegram fail. See docs/telegram-relay-pilot.md.",
      );
    }
  }
  if (cronFailures.length > 0) {
    console.log(cronFailedLine(cronFailures.length));
    console.warn(
      `warning: ${cronFailures.length} Index cron job(s) failed to update (${cronFailures.join(", ")}); `
      + "this install's other steps ran. Rerun the install on this resident to retry them.",
    );
  }

  console.log("");
  console.log("✓ installed");
  console.log(`  HERMES_HOME: ${TARGET_HOME}`);
  console.log("");
  console.log("next: message your Telegram bot — gateway uses terminal.cwd above");

  // SEC-6 (fix round 1, S3): every other step ran; a box left without the slash gate fails the roll.
  if (slashAccessFailed) {
    console.log(slashAccessFailedLine(slashAccessFailed));
    console.error("error: slash access was not configured (residents can run /model); see the line above");
    process.exitCode = 1;
  }
  if (relaySlashAccessFailed) {
    console.log(relaySlashAccessFailedLine(relaySlashAccessFailed));
    console.error(webSlashAccessFailed
      ? "error: web chat slash access was not configured (a web chat can run /model); see the line above"
      : lineSlashAccessFailed
        ? "error: LINE chat slash access was not configured (a LINE chat can run /model); see the line above"
        : "error: other platforms' slash access was not configured; see the line above");
    process.exitCode = 1;
  }
  if (modelAllowFailed) {
    console.log(modelAllowFailedLine(modelAllowFailed));
    console.error(`error: av_approval.model_allow was not written (${modelAllowFailed}); see the line above`);
    process.exitCode = 1;
  }
  if (codeExecFailed) {
    console.log(`agentvillage-install: code_execution_failed=${codeExecFailed}`);
    console.error(`error: code_execution.mode is not strict (${codeExecFailed}); execute_code would run in Hermes's project mode`);
    process.exitCode = 1;
  }

  // R3 fix round 4 (trust boundary): the gate receipt is the LAST line of this process's stdout,
  // carrying the control plane's per-exec nonce (AV_GATE_NONCE) and what Hermes's own parse of
  // config.yaml routes. Nothing is printed after it; without a nonce or a successful approval
  // install it is not printed at all.
  // rc43 (fail closed): a box whose strict mode could not be verified sends no receipt, so the control
  // plane never reads it as ready while execute_code may run in Hermes's project mode.
  const receipt = codeExecFailed ? null : gateReceiptLine();
  if (receipt) process.stdout.write(`${receipt}\n`);
}

// v3 image boxes only (docs/sleep-mode.md, "The install attempt"): with `--attempt <id>`, the lock and
// the attempt record before anything changes, and the end step on the process's exit (install_attempt.ts).
// Without the flag nothing is read, written or checked. Nothing runs after main(): the end step is armed
// on the process's events.
beginInstallAttempt();
main();
