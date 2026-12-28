/** The ZZZ cron's narrow provenance marker in av-events/installed_jobs.json. */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HERMES_JOB_ID_RE, installedJobsPath } from "../skills/index-network/scripts/message-labels";

export const ZZZ_JOB_NAME = "Edge — zzz pairs";
export const ZZZ_JOB_SCRIPT = "zzz_managed_runner.py";
const TOOLSETS = ["village", "no_mcp"];

/**
 * The reason on the pause an install puts on a running job while it updates it. The resume at the end clears it, and so
 * does any later pause (Hermes stores each pause's own reason), so a job that carries it was running when an install was
 * cut off half-way, and nobody has paused it since.
 */
export const ZZZ_UPDATING_REASON = "Updating this ZZZ job; it runs again when the update is done";

type Registry = { ids: string[]; zzzJobId?: string };
const emptyJobField = (value: unknown): boolean => value == null || value === ""
  || (Array.isArray(value) && value.length === 0);

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** Python json.loads(strict=False): raw control characters are allowed inside strings. Escape them for JSON.parse. */
function escapeControlsInStrings(raw: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (const char of raw) {
    const code = char.charCodeAt(0);
    if (inString && !escaped && code < 0x20) { out += "\\u" + code.toString(16).padStart(4, "0"); continue; }
    out += char;
    if (escaped) escaped = false;
    else if (inString && char === "\\") escaped = true;
    else if (char === '"') inString = !inString;
  }
  return out;
}

/**
 * The job list exactly as Hermes v2026.9.24 cron/jobs.py load_jobs() reads cron/jobs.json, or null where
 * Hermes itself refuses the store. utf-8-sig (a BOM is dropped), strict JSON then strict=False; the canonical
 * {"jobs": [...]}, an id-keyed {"jobs": {id: job}} map (flattened: the inline id wins, non-object entries skipped), an
 * object without "jobs" (no jobs), or a bare list. Any other shape is corruption. `canonical` is false for a form
 * load_jobs repairs (the map, the bare list, a strict=False parse): it saves the file in its own form when it holds jobs.
 */
export function readHermesJobs(raw: string): { jobs: Record<string, unknown>[]; canonical: boolean } | null {
  const text = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  let data: unknown;
  let strict = true;
  try { data = JSON.parse(text); } catch {
    strict = false;
    try { data = JSON.parse(escapeControlsInStrings(text)); } catch { return null; }
  }
  if (Array.isArray(data)) return { jobs: data, canonical: false };
  if (!isObject(data)) return null;
  if (!("jobs" in data)) return { jobs: [], canonical: strict };
  const list = data.jobs;
  if (Array.isArray(list)) return { jobs: list, canonical: strict };
  if (isObject(list))
    return {
      jobs: Object.entries(list).filter((entry): entry is [string, Record<string, unknown>] => isObject(entry[1])).map(([key, job]) => ({ ...job, id: job.id || key })),
      canonical: false,
    };
  return null;
}

/** The job list alone (readHermesJobs). */
export function parseHermesJobs(raw: string): Record<string, unknown>[] | null {
  return readHermesJobs(raw)?.jobs ?? null;
}

/** Installed owned shape, not runnable authorization: exact jobs may be paused or enabled. */
export function isExactZzzManagedJob(value: unknown): value is { id: string } {
  if (!value || typeof value !== "object") return false;
  const job = value as Record<string, unknown>;
  return typeof job.id === "string" && HERMES_JOB_ID_RE.test(job.id)
    && job.name === ZZZ_JOB_NAME && job.script === ZZZ_JOB_SCRIPT
    && typeof job.enabled === "boolean" && job.no_agent === true && !job.workdir
    && JSON.stringify(job.enabled_toolsets) === JSON.stringify(TOOLSETS)
    && job.deliver === "local" && job.failure_deliver === "local"
    && typeof job.schedule === "object" && job.schedule !== null
    && (job.schedule as { kind?: unknown; expr?: unknown }).kind === "cron"
    && (job.schedule as { expr?: unknown }).expr === "*/10 * * * *"
    && typeof job.repeat === "object" && job.repeat !== null
    && (job.repeat as { times?: unknown }).times === null
    && emptyJobField(job.skills) && emptyJobField(job.skill) && emptyJobField(job.context_from)
    && !job.monitor_script && !job.monitor_url;
}

export function readJobRegistry(home: string): Registry {
  const path = installedJobsPath(home);
  if (!existsSync(path)) return { ids: [] };
  const data: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!data || typeof data !== "object") throw new Error("zzz_registry_invalid");
  const record = data as Record<string, unknown>;
  // Older Index registries and some test fixtures contain non-Hermes IDs;
  // av-events filters those on read. Keep them untouched on a ZZZ update.
  if (!Array.isArray(record.ids) || !record.ids.every((id) => typeof id === "string"))
    throw new Error("zzz_registry_invalid");
  if (record.zzzJobId !== undefined && (typeof record.zzzJobId !== "string" || !HERMES_JOB_ID_RE.test(record.zzzJobId)))
    throw new Error("zzz_registry_invalid");
  return { ids: record.ids, ...(record.zzzJobId ? { zzzJobId: record.zzzJobId } : {}) };
}

export function writeJobRegistry(home: string, record: Registry): void {
  const dir = join(home, "av-events");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = installedJobsPath(home);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ ids: [...new Set(record.ids)].sort(), ...(record.zzzJobId ? { zzzJobId: record.zzzJobId } : {}) })}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

/** Call after Hermes confirms install/removal; preserve all unrelated recorded IDs. */
export function syncZzzInstalledJobId(home: string, id: string | null): void {
  if (id === null && !existsSync(installedJobsPath(home))) return;
  if (id !== null) {
    if (!HERMES_JOB_ID_RE.test(id)) throw new Error("zzz_job_invalid");
    const path = join(home, "cron", "jobs.json");
    const store: unknown = JSON.parse(readFileSync(path, "utf8"));
    const jobs = store && typeof store === "object" ? (store as { jobs?: unknown }).jobs : undefined;
    if (!Array.isArray(jobs) || jobs.filter((job) => job && typeof job === "object" && (job as { name?: unknown }).name === ZZZ_JOB_NAME).length !== 1
        || !jobs.some((job) => isExactZzzManagedJob(job) && job.id === id)) throw new Error("zzz_job_not_confirmed");
  }
  const current = readJobRegistry(home);
  const ids = current.ids.filter((existing) => existing !== current.zzzJobId);
  if (id !== null) ids.push(id);
  writeJobRegistry(home, { ids, ...(id !== null ? { zzzJobId: id } : {}) });
}
