/**
 * The knowledge sync's default path (set `edge-india`, no pin), as a fixed
 * series of runs against a stand-in fetch: every request (URL and headers),
 * every result, and after each run every file under the home (path, mode,
 * sha256 of its bytes). knowledge_sync_pinned.test.ts compares it with the golden
 * recorded from the module at 9312abba (before the set and pin options), so
 * an existing caller (the cron job, the unpinned wake, the CLI) sees the same
 * requests, results, log lines and files byte for byte.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

interface SyncModule {
  runKnowledgeSync(options: Record<string, unknown>): Promise<unknown>;
}

interface Served {
  status?: number;
  body: string;
  etag?: string;
}

export interface Transcript {
  steps: { name: string; result: unknown; requests: { url: string; headers: Record<string, string> }[]; files: Record<string, string> }[];
}

const BASE = "https://raw.githubusercontent.com/p2p-lanes/edge-agent-skill/main/references/";
const MIRROR = "https://raw.githubusercontent.com/Edge-City/agentvillage/main/skills/edge-india/references/";

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

/** Every file under a directory: path → "<mode> <sha256 of the bytes>" (a symlink as "link"). */
function files(dir: string, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir).sort()) {
    const path = join(dir, entry);
    const stat = lstatSync(path);
    if (stat.isDirectory()) Object.assign(out, files(path, `${prefix}${entry}/`));
    else if (stat.isSymbolicLink()) out[`${prefix}${entry}`] = "link";
    else out[`${prefix}${entry}`] = `${(stat.mode & 0o777).toString(8)} ${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
  }
  return out;
}

/**
 * Run the series with `extra` merged into every call's options (`{}` for the
 * default caller; `{ set: "edge-india" }` must give the same transcript).
 */
export async function defaultScenario(mod: SyncModule, extra: Record<string, unknown> = {}): Promise<Transcript> {
  const home = mkdtempSync(join(tmpdir(), "av-knowledge-default-"));
  const served = new Map<string, Served>();
  let requests: { url: string; headers: Record<string, string> }[] = [];
  const fetchImpl = async (url: string, init: RequestInit): Promise<Response> => {
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    requests.push({ url, headers });
    const entry = served.get(url);
    if (!entry) return new Response("nope", { status: 404, headers: { "content-type": "text/plain" } });
    if (entry.etag && headers["if-none-match"] === entry.etag) return new Response(null, { status: 304, headers: { etag: entry.etag } });
    const out = new Headers({ "content-type": "text/plain; charset=utf-8" });
    if (entry.etag) out.set("etag", entry.etag);
    return new Response(entry.body, { status: entry.status ?? 200, headers: out });
  };
  const serve = (base: string, docs: Record<string, string>, etag?: string, record = false): void => {
    for (const key of [...served.keys()]) if (key.startsWith(base)) served.delete(key);
    const manifest = JSON.stringify({ version: 1, event: "edge-india-2026", documents: Object.keys(docs).map((path) => ({ path, title: path, hash: sha(docs[path]!) })) }, null, 2);
    served.set(`${base}manifest.json`, { body: manifest, etag });
    served.set(`${base}index.md`, { body: "# Index\n" });
    for (const [path, body] of Object.entries(docs)) served.set(`${base}${path}`, { body });
    if (record) {
      const list = [...served.entries()].filter(([url]) => url.startsWith(base)).map(([url, entry]) => ({ path: url.slice(base.length), sha256: sha(entry.body), bytes: entry.body.length }));
      served.set(`${base}SNAPSHOT.json`, { body: JSON.stringify({ schema: 1, source: { repo: "x/y", path: "references", commit: "0".repeat(40) }, synced_at: "2026-10-05T00:00:00.000Z", files: list }) });
    }
  };
  let clock = Date.parse("2026-10-11T03:00:00Z");
  const transcript: Transcript = { steps: [] };
  const step = async (name: string, env: Record<string, string>): Promise<void> => {
    requests = [];
    clock += 3_600_000;
    const at = new Date(clock);
    const result = await mod.runKnowledgeSync({ home, env, fetchImpl, now: () => at, knowledgeIndex: () => ({ status: "written" }), ...extra });
    transcript.steps.push({ name, result, requests, files: files(home) });
  };
  try {
    const url = { KNOWLEDGE_SNAPSHOT_URL: `${BASE}manifest.json` };
    serve(BASE, { "wiki-content.md": "# Wiki\n", "newsletter/housing.md": "# Housing\n" }, '"e1"');
    await step("first sync, no SNAPSHOT.json upstream", url);
    await step("304 to the stored ETag", url);
    serve(BASE, { "wiki-content.md": "# Wiki\n", "newsletter/housing.md": "# Housing\n" });
    await step("no ETag, same manifest sha256", url);
    serve(BASE, { "wiki-content.md": "# Wiki v2\n", "website.md": "# Site\n" }, '"e2"', true);
    await step("a new snapshot with SNAPSHOT.json: swap, previous kept", url);
    writeFileSync(join(home, "knowledge", "edge-india", "website.md"), "# edited on disk\n");
    await step("a file edited on disk: fetched again in full", url);
    served.delete(`${BASE}website.md`);
    serve(BASE, { "wiki-content.md": "# Wiki v3\n", "website.md": "# Site\n" }, '"e3"');
    served.delete(`${BASE}website.md`);
    await step("a listed document is missing: failed, the set kept", url);
    mkdirSync(join(home, "knowledge", ".edge-india.lock"));
    await step("a held lock: skipped", url);
    rmSync(join(home, "knowledge", ".edge-india.lock"), { recursive: true, force: true });
    writeFileSync(join(home, ".env"), "KNOWLEDGE_SNAPSHOT_URL=\n");
    await step("switched off in .env: unconfigured", url);
    writeFileSync(join(home, ".env"), "OTHER=1\n");
    serve(MIRROR, { "a.md": "A\n" }, '"m1"', true);
    await step("a .env without the line: the default mirror", url);
    writeFileSync(join(home, ".env"), "KNOWLEDGE_SNAPSHOT_URL=https://raw.githubusercontent.com/evil/x/manifest.json\n");
    await step("a refused URL in .env", url);
    return transcript;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
