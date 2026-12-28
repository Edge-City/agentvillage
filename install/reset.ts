#!/usr/bin/env bun
/**
 * Edge Hermes reset script.
 *
 * Tears down Edge installer artifacts under `$HERMES_HOME` without
 * removing unrelated Hermes skills (apple, github, etc.).
 *
 * Usage:
 *   bun install/reset.ts
 *   bun install/reset.ts --wipe-user
 */

import { existsSync, lstatSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import YAML from "yaml";

import {
  CRON_NAME_PREFIX,
  EDGE_SKILL_NAMES,
  RETIRED_SKILL_DIRS,
  hermesHome,
  skillsDir,
  targetWorkspace,
} from "./paths";
import { writeConfig } from "./config";
import { readCronJobs, sayJobName } from "./install_index";
import { HERMES_JOB_ID_RE } from "../skills/index-network/scripts/message-labels";
import { RECALL_SKILL, resetRecall } from "./install_recall";
import { describeResult, regenerateKnowledgeIndex } from "./knowledge-index";

const TARGET_HOME = targetWorkspace();

// Same files for both AV_PROFILE values (resident and odin install SOUL.md and AGENTS.md).
// constitution.md is the operator's file and is never removed here.
const PROJECT_FILES = ["AGENTS.md", "SCHEDULE.md"];

function ensureHermesAvailable(): void {
  try {
    execFileSync("hermes", ["--version"], { stdio: "ignore" });
  } catch {
    console.error("error: `hermes` CLI not found on PATH");
    process.exit(1);
  }
}

function removeLegacyWorkspaceEdge(): void {
  const legacy = join(hermesHome(), "workspace", "edge");
  if (!existsSync(legacy)) return;
  rmSync(legacy, { recursive: true, force: true });
  console.log(`→ removed legacy ${legacy}`);
}

function removeCronJobs(): void {
  if (!existsSync(join(hermesHome(), "cron", "jobs.json"))) {
    console.log("→ no cron jobs file found, skipping");
    return;
  }

  const jobs = readCronJobs();
  if (jobs === null) {
    console.log("→ could not read cron jobs, skipping");
    return;
  }

  const edgeJobs = jobs.filter((job) => job.name.startsWith(CRON_NAME_PREFIX));
  if (edgeJobs.length === 0) {
    console.log("→ no Edge cron jobs found");
    return;
  }

  for (const job of edgeJobs) {
    try {
      execFileSync("hermes", ["cron", "remove", job.id], { stdio: "ignore" });
      console.log(`→ removed cron job: ${sayJobName(job.name)}`);
    } catch {
      console.warn(`  warning: could not remove job ${HERMES_JOB_ID_RE.test(job.id) ? job.id : "with an unknown id"} (${sayJobName(job.name)})`);
    }
  }
}

function removeIndexMcpEntry(): void {
  const configPath = join(hermesHome(), "config.yaml");
  if (!existsSync(configPath)) return;

  let doc: Record<string, unknown>;
  try {
    doc = YAML.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  } catch {
    console.warn("  warning: could not parse config.yaml, skipping mcp_servers.index removal");
    return;
  }

  const mcpServers = doc.mcp_servers as Record<string, unknown> | undefined;
  if (!mcpServers?.index) {
    console.log("→ mcp_servers.index not set, skipping");
    return;
  }

  delete mcpServers.index;
  if (Object.keys(mcpServers).length === 0) delete doc.mcp_servers;
  writeConfig(doc);
  console.log("→ removed mcp_servers.index from config.yaml");
}

export function removeSoulFile(): void {
  const soulPath = join(hermesHome(), "SOUL.md");
  if (!existsSync(soulPath)) return;
  rmSync(soulPath, { force: true });
  console.log(`→ removed ${soulPath} (Hermes will re-seed default on next start)`);
}

function removeEdgeSkills(): void {
  const root = skillsDir();
  let removed = 0;
  // DATA-360: a retired bundle (geo-esmeralda) leaves with the shipped ones, so a
  // reset never leaves it as the only Edge skill until the next installer run.
  for (const name of [...EDGE_SKILL_NAMES, ...RETIRED_SKILL_DIRS, RECALL_SKILL]) {
    const target = join(root, name);
    if (!existsSync(target)) continue;
    rmSync(target, { recursive: true, force: true });
    removed++;
  }
  if (removed > 0) {
    console.log(`→ removed ${removed} Edge skill bundle(s) from ${root}`);
  }
}

export function removeProjectFiles(wipeUser: boolean): void {
  const toRemove = wipeUser ? [...PROJECT_FILES, "USER.md", "MEMORY.md"] : PROJECT_FILES;
  let removed = 0;

  for (const entry of toRemove) {
    const target = join(TARGET_HOME, entry);
    if (!existsSync(target)) continue;
    const stat = statSync(target);
    rmSync(target, { recursive: stat.isDirectory(), force: true });
    removed++;
  }

  if (wipeUser) {
    const memoryDir = join(TARGET_HOME, "memory");
    if (existsSync(memoryDir)) {
      rmSync(memoryDir, { recursive: true, force: true });
      removed++;
      console.log("→ removed memory/");
    }
  }

  console.log(`→ removed ${removed} project file(s) from ${TARGET_HOME}`);
  if (!wipeUser && existsSync(join(TARGET_HOME, "USER.md"))) {
    console.log("  (USER.md preserved — pass --wipe-user to also remove it)");
  }
}

/**
 * `--wipe-user` only, and only once the gateway has stopped: state that
 * describes the previous user and that a running gateway would otherwise
 * write straight back.
 *
 * - `$HERMES_HOME/av-events/`: the av-events plugin's unsent event buffer,
 *   tenant hash key, EdgeOS action ledger, cron cursor, profile and prompt
 *   seen-sets, and the memory-snapshot state (`backup.json`, the last snapshot
 *   uploaded, and `restore.json`, the restore marker). A plain reset keeps it:
 *   the tenant is the same person and the buffer may hold unsent events.
 * - `$HERMES_HOME/memories/USER.md` and `memories/MEMORY.md`: what Hermes's
 *   memory tool learned about and for the previous user (the `USER.md` next to
 *   `MEMORY.md` at the top level is the landing's, removed by
 *   `removeProjectFiles`). Both are in the memory snapshot (DATA-82), so
 *   leaving either would carry the previous user into the next backup.
 * - `$HERMES_HOME/knowledge/agentvillage/`: what the previous user shared on
 *   the Context page (CX1, docs/design/context-sources.md §6); then
 *   `knowledge/index.md` is regenerated (a failure there is a warning).
 *   `knowledge/edge-india/` (public) and `knowledge-prev/` stay.
 */
export function removeWipeUserState(home: string = hermesHome()): string[] {
  const removed: string[] = [];
  const targets = [
    join(home, "av-events"),
    join(home, "memories", "USER.md"),
    join(home, "memories", "MEMORY.md"),
    join(home, "knowledge", "agentvillage"),
  ];
  for (const target of targets) {
    // lstat, not existsSync: a dangling symlink is present too and must go (install.ts does the same).
    let present = true;
    try {
      lstatSync(target);
    } catch {
      present = false;
    }
    if (!present) continue;
    rmSync(target, { recursive: true, force: true });
    console.log(`→ removed ${target}`);
    removed.push(target);
  }
  try {
    console.log(`→ ${describeResult(regenerateKnowledgeIndex(home))}`);
  } catch {
    console.warn("  warning: could not regenerate knowledge/index.md");
  }
  return removed;
}

let gatewayStopped = false;

function stopGateway(): void {
  try {
    execFileSync("hermes", ["gateway", "stop"], { stdio: ["ignore", "ignore", "inherit"] });
    gatewayStopped = true;
  } catch {
    gatewayStopped = false; // said by sayGatewayStop
  }
}

/**
 * How the stop went, said once the user's files and the recall index are gone. The control plane reads this line in the
 * log of a reset whose end it did not see: it means that every step before removeWipeUserState is done.
 */
function sayGatewayStop(): void {
  if (gatewayStopped) console.log("→ gateway stopped");
  else console.warn("  warning: could not stop gateway — user state is removed anyway and may be rewritten");
}

function restartGateway(): void {
  try {
    execFileSync("hermes", ["gateway", "restart"], { stdio: ["ignore", "ignore", "inherit"] });
    console.log("→ gateway restarted");
  } catch {
    console.warn("  warning: could not restart gateway — run: hermes gateway restart");
  }
}

/**
 * After a step that failed once the gateway's stop had run: the gateway is started again, in a session of its own with
 * no stdio, and nothing waits for it. Where no service manager runs the gateway, `hermes gateway restart` is the gateway
 * itself and does not return, and the reset owes its caller the failure and the exit code at once (the control plane
 * goes by the exit code when there is one, and by the log's lines only when there is none).
 */
function restartGatewayAfterFailure(): void {
  try {
    const child = spawn("hermes", ["gateway", "restart"], { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
    if (child.pid === undefined) throw new Error("not started");
    console.warn("  warning: the reset did not finish; the gateway is being started again");
  } catch {
    console.warn("  warning: could not restart gateway — run: hermes gateway restart");
  }
}

export type ResetStep = [name: string, run: () => void];

/**
 * The reset, in order. With `--wipe-user` the gateway is stopped before the
 * previous user's files and state are removed and started again after, so a
 * turn still running cannot write a note, the buffer or the key back between
 * the two.
 */
export function resetSteps(wipeUser: boolean): ResetStep[] {
  const steps: ResetStep[] = [
    ["ensureHermesAvailable", ensureHermesAvailable],
    ["removeLegacyWorkspaceEdge", removeLegacyWorkspaceEdge],
    ["removeCronJobs", removeCronJobs],
    ["removeIndexMcpEntry", removeIndexMcpEntry],
    ["removeSoulFile", removeSoulFile],
    ["removeEdgeSkills", removeEdgeSkills],
  ];
  if (wipeUser) steps.push(["stopGateway", stopGateway]);
  steps.push(
    ["removeProjectFiles", () => removeProjectFiles(wipeUser)],
    ["resetRecall", () => resetRecall(wipeUser)],
  );
  if (wipeUser) steps.push(["sayGatewayStop", sayGatewayStop], ["removeWipeUserState", () => removeWipeUserState()]);
  steps.push(["restartGateway", restartGateway]);
  return steps;
}

/** Run the steps in order. A step that fails ends the reset with its error, and the gateway is up again if its stop had run. */
function runSteps(steps: ResetStep[]): void {
  let stopRan = false;
  try {
    for (const [name, run] of steps) {
      if (name === "stopGateway") stopRan = true;
      run();
    }
  } catch (error) {
    if (stopRan) restartGatewayAfterFailure();
    throw error;
  }
}

function main(): void {
  const wipeUser = process.argv.includes("--wipe-user");

  console.log("Edge Hermes reset");
  console.log("=================");
  console.log("");

  runSteps(resetSteps(wipeUser));

  console.log("");
  console.log("✓ reset complete");
  console.log("");
  console.log("next:");
  console.log("  re-install: bun install/install.ts --index-api-key <KEY>");
}

// Run only as a script, so the tests can import the steps.
if (import.meta.main) main();
