import { zzzTickerAllowed } from "./zzz_sleep_gate";
/** Separate, projection-gated no-agent ZZZ event job. No pair-gate dependency. */
import { constants, lstatSync, mkdirSync, openSync, readFileSync, closeSync, fstatSync, rmdirSync, unlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { hermesBin, hermesExecEnv } from "./hermes_cli";
import { hermesAvailable } from "../skills/index-network/scripts/hermes-cli";
import { jobApi, jobPython, OWNED_FILE_MAX_BYTES, replaceFileNoFollow, ZZZ_UPDATING_REASON, zzzJobRuns } from "./zzz_managed_job";
import { parseHermesJobs } from "./zzz_job_registry";

export const AUTONOMY_GATE = "zzz-autonomy-runner";
export const AUTONOMY_JOB_NAME = "Edge — zzz event autonomy";
// A-93 contract for cp (review-b cp#555 S1): with the runner's RUNNER_ACCEPTS_ANY_SLOT line, it marks an installer
// and runner that accept a job on any of the five phases. Used nowhere else; its value never changes meaning.
export const INSTALLER_ACCEPTS_ANY_SLOT = true;
export const AUTONOMY_JOB_SCRIPT = "zzz_autonomy_runner.py";
// cp#467: the control plane mirrors these receipt paths (mini-apps-skills.js ZZZ_AUTONOMY_FILE_LISTS); change it first.
export const AUTONOMY_FILES = ["scripts/zzz_autonomy_runner.py", "prompts/autonomy.md"] as const;
const ID = /^[0-9a-f]{12}$/;
const TOKEN = /^avb_[A-Za-z0-9_-]{43}$/;
// Any of the five 5-minute phases (lead L41427, A-93), as the runner's JOB_EXPR: a new job takes the bridge token's
// phase (autonomySchedule), but a job on another phase is confirmed as it is, so a token rotation never stops it.
const AUTONOMY_EXPR = /^[0-4]-59\/5 \* \* \* \*$/;
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const source = (relative: string) => readFileSync(join(import.meta.dir, "..", "skills", "zzzbot", relative));

/** Every runner/prompt byte sequence this installer has ever staged, oldest first. Keep old digests when changing
 *  shipped files, so a box holding older bytes still upgrades and tears down as "ours". */
export const AUTONOMY_SHIPPED = {
  "scripts/zzz_autonomy_runner.py": [
    "f25327ecfb2781969d511c23c1c1c4e5e93e829f9abae1384d3b582174b3061e", // ov#528 9d80c106 (the runner PR alone)
    "95b64ed6eef6d42897e7ad4f922266fbbf1320abeaeeee9f28e06ca9a1d51c9c", // + untrusted event_brief + ZZZ 0031 reuse (ov#526)
    "f71f3c5d48c90ca8dcbdfa22a58c945dcf3d6e54640536ca30194722e0d97a32", // + topic tags, only with the app's room_tags (lead L30725)
    "cd566df9f69d257a4f75e0d59e331902381ff9bb61ed0e2945d1bedf6e7a3f78", // + zzzbot 1.1.0 by the bridge's exact ZZZBOT_ACCEPTED (RUNNER-ZZZBOT-110)
    "5db8a0da4210b5145b55d713e0a97a5a0627332b1f6728c4bf30261432838e45", // + stdlib-only model route read and a stderr reason line (ov#550 8821169a)
    "e6edc00f2b8f02ab87787f0592645fa134c6bbfa68de36a349f34c0f6113c498", // + PyYAML first, the stdlib reader only when PyYAML is not importable (review-b ov#550 S1)
    "06607497360fc59bd9507eccab0a40280a321f9bab6bf6e31e6c574f1dee8ef5", // + provider auto takes config.yaml's own OpenRouter api_key only with the OpenRouter base_url (RUNNER-MODEL-RESOLVE + review-b ov#553 S1, canary aa9a5de3)
    "0fb7fbc2a1b652ce4d5ecbf64a292c0af0879d436942d2962599642b06c24450", // + ODIN's seat_answer posted as given or silent with no model call (data L32206, context L32211) + resident_brief grounding (lead L32261, data L32263) + one run deadline, context read up to 75 s for the seat hold (review-b S1 on app#932) + brief name/voice may be null (review-b ov#554 S1) + thread_replies grounding (lead L32986) + context reply cap 64 KiB (review-b ov#554 L33044 S1)
    "135a21654534a6afa2096d59f99444a9e673e52e756586134fa4fb050db35a6a", // + owner_instruction read from the context reply, appended last to the system message (lead L34271, release L34319); the header forbids quoting or revealing it in a post (review-b ov#579 N1)
    "72aa8562ddb0b3b70c828dc30aafa8914bc9a3471e0c8aea2390acf172af9488", // + village_knowledge from the context reply after the room data, one guidance line before the owner's instruction (lead L34507 + L34517; ov#582) + the no-filler-opener SYSTEM line (lead L34643 (4)) and the app's versioned `instructions` block replaces the prompt wording when valid, a fixed SAFETY tail always after it (VILLAGE_GUIDANCE stays built-in, before SAFETY), built-in prompt byte for byte otherwise (lead L34695; ov#584) + the seat box's daily cap from the app's claim-reply `seat` (up to 150; lead L34728) + 120 model turns per box per UTC day, was 48 (lead L34801; ov#585) + comments trimmed to fit the 65,536-byte cap (review-b set M1)
    "84fd99eae798c4f5447392781557565f4cc03e4ef2361f5bacb59815877caf59", // + the full agent turn, ON by default (lead L34283 + L35716; ov#580 on ov#592): one Hermes cron run_job after the context reply unless it says agent_turn: false, HERMES_SAFE_MODE (no plugin, hook or poller in the runner; review-b S2), memory/SOUL/context files/session store off, one read-only tool village_skill over shipped SKILL.md bytes only (digest-checked, opened O_NOFOLLOW per component), private lines left out (review-b S1), max_iterations 3, one claimed turn each within a 40/day agent budget (lead L36075 S1), skill text usable in a post (S2), the agent built with its Hermes home scoped to a temp logs folder (derived log paths checked), removed after the turn with any <home>/sessions file named for its session, leak + Private-mark + echo + invisible checks on the post and each tag (lead L36453 N1; a tag that is a room tag skips only the echo check, L36472), the folder also removed when the run fails (N2), reasoning pinned low (L36453), today's one model call as the fallback
    "a99f640dc63014d7ffa9ec5ea5da7b5f2ded90da4edd8b203ca9294aaeb51317", // + the job check accepts any of the five schedule phases `[0-4]-59/5 * * * *`, so a bridge-token rotation with no re-stage never stops the job (lead L41427, review-a A-93), marked by the RUNNER_ACCEPTS_ANY_SLOT line cp greps (review-b cp#555 S1)
    "287b31467c14c2d5a478617f13f4330241d61e32a6ee7cb7a860789875dd5c8d", // historical India skill text, current exact skill pins; Esmeralda retired
    "8c3ec8dc765e46213fe0b5ee5bf4c28b348750162309d950cd7e22229778894e", // explicit post-village policy gate and pinned canonical reader
    "a4ee9ccde9fa06c48cd0920fb6bc8873e09c71ddb4cd0b722278f90a7e85ccd3", // + a turn carrying the app's schedule line also needs zzz_owner_repeating (review-b ov#632 S2)
    "24554bdf84635fcfd6334e6f9679a5fe41ce3c4fa9fb577fb8c927ce1912495f", // + the edgeos SKILL.md pin for the zone words (lead L67953; ov#637)
    "f7f7f0f6c15f6fdb8bcf43f65bdec8444babdf9ab3ceea730e67bf50968a729f", // + the edge-india SKILL.md pin for the zone words (plan L67999 S1, lead L68000; ov#637)
    "844100e93036d5a2bf8fa8cd6b3c520854e777deebd1d838ba6e41e0bd09dbe6", // + the reader's new pin: the box image's root-owned job policy, when present, is the only policy (v3 O4)
    "d67f361c3bc83771ce294c4fa233c1bc9ec8b706337c55bd2deb4fc88ac549b9", // + the skill read takes a shipped SKILL.md rendered with the box's own AV_APP_URL (install/app_url.ts)
    "57c31c74f7d5f546e1c9ebb3baa9402285e270396016d6edbb815fc0086383b0", // Recognize the updated EdgeOS skill.
  ],
  "prompts/autonomy.md": ["93b8442797de1957ac5e64eb7477e1288601654fdaccb56fc4791f0bfd608587"],
} as const;

function ownedFile(path: string, relative: typeof AUTONOMY_FILES[number]): "absent" | "ours" | "not_ours" {
  let meta;
  try { meta = lstatSync(path); } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "not_ours"; }
  if (!meta.isFile() || meta.size > OWNED_FILE_MAX_BYTES) return "not_ours";
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const actual = fstatSync(fd);
    if (!actual.isFile() || actual.ino !== meta.ino || actual.dev !== meta.dev) return "not_ours";
    return (AUTONOMY_SHIPPED[relative] as readonly string[]).includes(sha(readFileSync(fd))) ? "ours" : "not_ours";
  } catch { return "not_ours"; } finally { if (fd !== undefined) closeSync(fd); }
}

function realDir(home: string, ...parts: string[]): string | null {
  let path = home;
  for (const part of parts) {
    path = join(path, part);
    try { const meta = lstatSync(path); if (!meta.isDirectory() || meta.isSymbolicLink()) return null; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  }
  return path;
}

export function autonomyMarkers(home: string): boolean {
  // A job under the reserved name is a marker on its own: a failed Hermes removal keeps the teardown pending, so a
  // later stage retries it instead of leaving an orphan cron. Only a job whose name IS the reserved name counts: a
  // resident or agent job that merely mentions it (in its name or prompt) is not ours. An unreadable store is not a
  // marker here (it must not fail every stage of a box that never had autonomy); reconcile still refuses a store
  // that mentions the reserved name but cannot be parsed.
  let named = false;
  try { named = store(home).jobs.length > 0; } catch { named = false; }
  if (named) return true;
  const scripts = realDir(home, "scripts");
  const skill = realDir(home, "skills", "zzzbot");
  const state = realDir(home, "zzzbot");
  return Boolean((scripts && ownedFile(join(scripts, AUTONOMY_JOB_SCRIPT), AUTONOMY_FILES[0]) === "ours") ||
    (state && (() => { try { return lstatSync(join(state, "autonomy-run.lock")).isFile(); } catch { return false; } })()) ||
    (skill && AUTONOMY_FILES.some(relative => {
      const dir = realDir(skill, ...relative.split("/").slice(0, -1));
      return dir && ownedFile(join(dir, relative.split("/").at(-1)!), relative) === "ours";
    })));
}

export const AUTONOMY_STATE_FILES = ["autonomy-run.lock", "autonomy-backoff.json"] as const;
export function removeAutonomyState(home: string): void {
  const state = realDir(home, "zzzbot");
  if (!state) return;
  // The reserved names are the runner's own: whatever sits there (a regular file, a FIFO, a socket, a symlink, which
  // unlink removes without following) goes. Only a non-empty directory is left, never emptied: it is not a file the
  // runner could have made.
  for (const name of AUTONOMY_STATE_FILES) {
    const path = join(state, name);
    try { if (lstatSync(path).isDirectory()) rmdirSync(path); else unlinkSync(path); }
    catch (error) { if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error; }
  }
}

export function removeAutonomyFiles(home: string): void {
  const skill = realDir(home, "skills", "zzzbot");
  if (!skill) return;
  for (const relative of AUTONOMY_FILES) {
    const dir = realDir(skill, ...relative.split("/").slice(0, -1));
    if (dir) { const path = join(dir, relative.split("/").at(-1)!); if (ownedFile(path, relative) === "ours") unlinkSync(path); }
  }
}

export function removeAutonomyShim(home: string): void {
  const dir=realDir(home,"scripts");
  if (!dir) return;
  const path=join(dir,AUTONOMY_JOB_SCRIPT);
  if (ownedFile(path,AUTONOMY_FILES[0])==="ours") unlinkSync(path);
}

function store(home: string) {
  const folder = realDir(home, "cron");
  if (!folder) return { jobs: [] as Record<string, unknown>[] };
  const path = join(folder, "jobs.json");
  let raw: string;
  let fd: number | undefined;
  try {
    const meta=lstatSync(path);
    if (!meta.isFile() || meta.isSymbolicLink() || meta.size>1024*1024) throw new Error("zzz_autonomy_jobs_shape");
    fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const actual=fstatSync(fd);
    if (!actual.isFile() || actual.ino!==meta.ino || actual.dev!==meta.dev) throw new Error("zzz_autonomy_jobs_shape");
    raw = readFileSync(fd,"utf8");
  }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { jobs: [] as Record<string, unknown>[] }; throw error; }
  finally { if (fd!==undefined) closeSync(fd); }
  // The substring test only decides whether an UNPARSABLE store is refused (it may hide our job); a parsed store's
  // jobs are matched by exact name below.
  const mentioned = /Edge (?:—|\\u2014) zzz event autonomy/.test(raw);
  const parsed = parseHermesJobs(raw);
  if (!parsed) { if (mentioned) throw new Error("zzz_autonomy_jobs_unreadable"); return { jobs: [] as Record<string, unknown>[] }; }
  // Every job under the reserved name is the installer's, whatever its prompt or toolsets (an older release's
  // prompt, or a resident edit): install updates it in place, teardown removes it. verifyAutonomyJob still demands
  // the exact current shape before a stage succeeds.
  const jobs=parsed.filter((job): job is Record<string, unknown> => !!job && typeof job === "object" &&
    job.name === AUTONOMY_JOB_NAME);
  return {jobs};
}

export function autonomySchedule(token: string): string {
  if (!TOKEN.test(token)) throw new Error("zzz_autonomy_bridge_token");
  const phase = createHash("sha256").update(token).digest()[0] % 5;
  return `${phase}-59/5 * * * *`;
}

/**
 * v2.2.0 item 4 (lead L35683; release L34172/L34181/L34199 (c)): the runner job's schedule is the bridge token's
 * phase, and the cp issues village-bridge.json only to a box with an ACTIVE app (village-bridge.js, 409
 * village_apps_not_active), which needs a good stage first. So a box with NOTHING at village-bridge.json (lstat ENOENT,
 * not even a dangling link) stages the runner job DEFERRED: no job and no shim (one left by an earlier stage is removed,
 * as on teardown), while the gate and the runner's skill files stage as usual, so the receipt is the same bytes and the
 * other apps apply. The next stage after the credential lands installs the job; verify accepts exactly that deferred
 * state while the file is absent. Anything else at that name (a symlink, a non-file, oversize, unreadable, bad JSON or
 * a bad token) still throws, as before: no new leniency for a bad credential.
 */
export function autonomyBridgeAbsent(home: string): boolean {
  try { lstatSync(join(home, "village-bridge.json")); return false; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return true; throw error; }
}

function bridgeToken(home: string): string {
  const path = join(home, "village-bridge.json");
  const meta = lstatSync(path);
  if (!meta.isFile() || meta.isSymbolicLink() || meta.size > 2048) throw new Error("zzz_autonomy_bridge_config");
  let fd: number | undefined;
  let data: unknown;
  try {
    fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const actual=fstatSync(fd);
    if (!actual.isFile() || actual.ino!==meta.ino || actual.dev!==meta.dev) throw new Error("zzz_autonomy_bridge_config");
    data=JSON.parse(readFileSync(fd,"utf8"));
  } finally { if (fd!==undefined) closeSync(fd); }
  const token = data && typeof data === "object" ? (data as {token?: unknown}).token : null;
  if (typeof token !== "string" || !TOKEN.test(token)) throw new Error("zzz_autonomy_bridge_config");
  return token;
}

function confirmed(job: Record<string, unknown>, prompt: string, policyOn = true): boolean {
  const sch = job.schedule as {kind?: unknown;expr?: unknown} | undefined;
  const repeat = job.repeat as {times?: unknown} | undefined;
  const empty = (value: unknown) => value == null || value === "" || (Array.isArray(value) && value.length === 0);
  return typeof job.id === "string" && ID.test(job.id) && job.name === AUTONOMY_JOB_NAME &&
    job.script === AUTONOMY_JOB_SCRIPT && job.prompt === prompt && (policyOn ? typeof job.enabled === "boolean" : job.enabled === false) && job.no_agent === true &&
    JSON.stringify(job.enabled_toolsets) === '["no_mcp"]' && job.deliver === "local" && job.failure_deliver === "local" &&
    !job.workdir && empty(job.skills) && empty(job.skill) && empty(job.context_from) && !job.monitor_script && !job.monitor_url &&
    sch?.kind === "cron" && typeof sch.expr === "string" && AUTONOMY_EXPR.test(sch.expr) && repeat?.times === null;
}

export function verifyAutonomyJob(home: string, installed: boolean, script: Buffer | null): void {
  const jobs = store(home).jobs;
  const dir = realDir(home, "scripts");
  const shim = dir ? join(dir, AUTONOMY_JOB_SCRIPT) : null;
  // Deferred (no village-bridge.json): exactly the teardown's end state, no job and no shim of ours.
  if (!installed || autonomyBridgeAbsent(home)) {
    if (jobs.length || (shim && ownedFile(shim, AUTONOMY_FILES[0]) === "ours")) throw new Error("zzz_autonomy_removal_pending");
    return;
  }
  const prompt = source(AUTONOMY_FILES[1]).toString("utf8").trimEnd();
  if (jobs.length !== 1 || !confirmed(jobs[0], prompt, zzzTickerAllowed(home, "zzz_event_autonomy")) ||
      !shim || !script || ownedFile(shim, AUTONOMY_FILES[0]) !== "ours" || !readFileSync(shim).equals(script))
    throw new Error("zzz_autonomy_job_not_confirmed");
}

export function reconcileAutonomyJob(home: string, installed: boolean): void {
  const current = store(home), jobs=current.jobs;
  // Deferred (autonomyBridgeAbsent): the teardown below, so no job runs without its credential; the files stay staged.
  if (!installed || autonomyBridgeAbsent(home)) {
    if (jobs.length) {
      const bin = hermesBin();
      if (!hermesAvailable(bin, 15000, hermesExecEnv())) throw new Error("zzz_autonomy_hermes_missing");
      const python = jobPython(bin);
      // Two passes: a transient Hermes failure on the first is retried once here, and any job still left keeps the
      // markers (and the files) in place so the next stage retries again.
      for (let pass = 0; pass < 2 && store(home).jobs.length; pass++) {
        for (const job of store(home).jobs) {
          if (typeof job.id !== "string" || !ID.test(job.id)) throw new Error("zzz_autonomy_job_invalid");
          try { jobApi(python, home, {action:"remove",id:job.id,name:AUTONOMY_JOB_NAME}); } catch { /* checked below */ }
        }
      }
      if (store(home).jobs.length) throw new Error("zzz_autonomy_removal_pending");
    }
    removeAutonomyShim(home);
    return;
  }
  if (jobs.length > 1) throw new Error("zzz_autonomy_duplicate_job");
  const id = jobs[0]?.id;
  if (jobs.length && (typeof id !== "string" || !ID.test(id))) throw new Error("zzz_autonomy_job_invalid");
  const bin = hermesBin();
  if (!hermesAvailable(bin, 15000, hermesExecEnv())) throw new Error("zzz_autonomy_hermes_missing");
  const python = jobPython(bin);
  const prompt = source(AUTONOMY_FILES[1]).toString("utf8").trimEnd();
  const script = source(AUTONOMY_FILES[0]);
  const schedule = autonomySchedule(bridgeToken(home));
  const dir = realDir(home, "scripts");
  if (!dir) {
    try { lstatSync(join(home,"scripts")); throw new Error("zzz_autonomy_scripts_invalid"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code!=="ENOENT") throw error; }
  }
  const scripts = join(home, "scripts");
  mkdirSync(scripts, {recursive:true,mode:0o700});
  const shim = join(scripts, AUTONOMY_JOB_SCRIPT);
  if (ownedFile(shim, AUTONOMY_FILES[0]) === "not_ours") throw new Error("zzz_autonomy_shim_not_ours");
  replaceFileNoFollow(scripts, AUTONOMY_JOB_SCRIPT, script);
  // A confirmed job on any phase is left as it is (lead L41427): no Hermes call, no re-phase. Only an absent or
  // unconfirmed job is installed, on the current token's phase; and one an install that was cut off left paused is
  // finished (zzzJobRuns).
  const cutOff = jobs[0]?.enabled === false && zzzJobRuns(jobs[0]);
  if (cutOff || !(jobs.length === 1 && confirmed(jobs[0], prompt, zzzTickerAllowed(home, "zzz_event_autonomy"))))
    jobApi(python, home, {action:"install",...(id?{id}:{}),name:AUTONOMY_JOB_NAME,prompt,
      script:AUTONOMY_JOB_SCRIPT,schedule,toolsets:["no_mcp"],post_village:true,accepted_schedules:[0,1,2,3,4].map((phase)=>`${phase}-59/5 * * * *`),updating_reason:ZZZ_UPDATING_REASON,
      keep_paused:!zzzTickerAllowed(home,"zzz_event_autonomy") || !zzzJobRuns(jobs[0])});
  verifyAutonomyJob(home,true,script);
}
