/**
 * Complete by construction: every place in skills/ and plugins/ that reads the box's EdgeOS key, or names EdgeOS or
 * the control plane as a place to send a request, reads the key only through the one shared check, or is on EXEMPT
 * with a reason. The shared check is `edgeosCredential` (skills/edgeos/scripts/events.ts) in TypeScript and
 * `box_credential` (plugins/av-events/_pray.py) in Python: with `AV_COMMUNITY_FEATURES_OFF=1` and no EdgeOS key they
 * answer locally, before any request, and a configured key always wins. A file that reads the key around the check
 * fails here, whatever else it does.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const SENTENCE = "Not available in this community.";

/** The two files that hold the shared check, and its name in each. */
const GATES: Record<string, string> = {
  "skills/edgeos/scripts/events.ts": "edgeosCredential(",
  "plugins/av-events/_pray.py": "box_credential(",
};

/**
 * Call-site files that do not pass the shared check, each with the reason. A new entry needs a reason a reviewer
 * accepts; an entry for a file that passes the check, or that is no call site, fails (the list never grows by
 * accident).
 */
export const EXEMPT: Record<string, string> = {
  "plugins/av-events/_code_run.py":
    "no request: it lists EdgeOS and control-plane hosts to tag what an execute_code program could reach",
  "plugins/av-events/_edgeos.py":
    "no request: it classifies a terminal command that names the EdgeOS base or key (the approval and event labels)",
  "plugins/av-events/_edgeos_guard.py":
    "no request: it refuses a hand-made EdgeOS call in a terminal command, before it runs",
  "plugins/av-godconst/__init__.py":
    "the community vote's own ballot key (AV_GODCONST_BALLOT_KEY, AV_THOR_KEY), never the EdgeOS key: not an EdgeOS feature",
  "plugins/dashboard-auth-edgecity/__init__.py":
    "the resident's own sign-in to their dashboard through the control plane, not the agent's EdgeOS key",
  "skills/agent-commons/scripts/search_forum.py":
    "an operator script with ADMIN_TOKEN on EDGE_AGENT_CONTROL_PLANE_URL, never the box's EdgeOS key",
  "skills/hooks/export-edgeos-env.sh":
    "no request: a Claude Code plugin hook that exports a key the person configured into their own session",
  "skills/index-network/scripts/build-daily-brief-context.ts":
    "an Index cron script: a marked box is installed with --skip-index, so the Index jobs that run it never exist there",
  "skills/index-network/scripts/passes.ts":
    "an Index cron script: a marked box is installed with --skip-index, so the Index jobs that run it never exist there",
};

type Lang = "ts" | "py" | "sh";

function langOf(path: string): Lang | null {
  if (/\.(ts|mts|js|mjs|cjs)$/.test(path)) return "ts";
  if (path.endsWith(".py")) return "py";
  if (path.endsWith(".sh")) return "sh";
  return null;
}

/** Every non-test source file under skills/ and plugins/, as repo-relative paths. */
function sources(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry === "tests" || entry === "__pycache__" || entry.startsWith(".")) continue;
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) walk(path);
      else if (langOf(path) && !/\.test\.[a-z]+$/.test(entry) && !/^test_.*\.py$/.test(entry) && entry !== "conftest.py") {
        out.push(relative(REPO, path));
      }
    }
  };
  walk(join(REPO, "skills"));
  walk(join(REPO, "plugins"));
  return out.sort();
}

/** The code of a file without its comments and docstrings (prose names the key and hosts freely). */
export function code(text: string, lang: Lang): string {
  if (lang === "ts") return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
  if (lang === "py") {
    return text
      .replace(/"""[\s\S]*?"""/g, '""')
      .replace(/'''[\s\S]*?'''/g, "''")
      .replace(/(^|\n)\s*#[^\n]*/g, "$1");
  }
  return text.replace(/(^|\n)\s*#[^\n]*/g, "$1");
}

/** A read of the box's EdgeOS key. */
export function keyReads(src: string, lang: Lang, path: string): string[] {
  const patterns = lang === "py"
    ? [/["']EDGEOS_API_KEY["']/g, ...(path.startsWith("plugins/av-events/")
      ? [/\benv\(\s*(?:_pray\.|_ask_village\.)?CREDENTIAL_ENV\b/g, /environ[^\n]*\bCREDENTIAL_ENV\b/g, /getenv\(\s*(?:_pray\.)?CREDENTIAL_ENV\b/g]
      : [])]
    : lang === "ts"
      ? [/["'`]EDGEOS_API_KEY["'`]/g, /\.EDGEOS_API_KEY\b/g, /\bEDGEOS_KEY_ENV\b/g]
      : [/EDGEOS_API_KEY/g];
  return patterns.flatMap((re) => src.match(re) ?? []);
}

/** A place a request is sent: EdgeOS's base or host, or the control plane's address. */
const SERVICE = /api\.edgeos\.world|EDGEOS_API_BASE|CONTROL_PLANE_URL|\bDEFAULT_BASE\b|\bapiBase\(|\bcontrolPlaneBase\(|\bcp_origin\(/;

/** The gate file's code without the gate itself (its key constant and its function). */
function outsideGate(src: string, path: string): string {
  if (path.endsWith(".ts")) {
    return src
      .replace(/export const EDGEOS_KEY_ENV = "EDGEOS_API_KEY";/, "")
      .replace(/export function edgeosCredential\([\s\S]*?\n}\n/, "");
  }
  return src
    .replace(/CREDENTIAL_ENV = "EDGEOS_API_KEY"/, "")
    .replace(/def box_credential\([\s\S]*?\n\n\n/, "\n");
}

export interface Site { path: string; keyReads: string[]; service: boolean; gated: boolean }

export function sites(): Site[] {
  const out: Site[] = [];
  for (const path of sources()) {
    const lang = langOf(path)!;
    let src = code(readFileSync(join(REPO, path), "utf8"), lang);
    const isGate = path in GATES;
    const usesGate = Object.values(GATES).some((name) => src.includes(name));
    if (isGate) src = outsideGate(src, path);
    const reads = keyReads(src, lang, path);
    const service = SERVICE.test(src);
    if (!reads.length && !service && !isGate) continue;
    out.push({ path, keyReads: reads, service, gated: usesGate && reads.length === 0 });
  }
  return out;
}

describe("every EdgeOS or control-plane call site passes the shared check", () => {
  const all = sites();

  test("the scan finds the sites it should (a scan that finds nothing proves nothing)", () => {
    const paths = all.map((s) => s.path);
    for (const path of [
      "skills/edgeos/scripts/events.ts", "skills/edgeos/scripts/edgeos.ts", "skills/edgeos/scripts/directory.ts",
      "skills/edgeos/scripts/profile.ts", "plugins/av-events/_ask_village.py", "plugins/av-events/_ask_odin.py",
      "plugins/av-events/_search_village.py", "plugins/av-events/_query_village.py", "plugins/av-events/_pray.py",
    ]) expect(paths).toContain(path);
  });

  test("no file reads the EdgeOS key outside the shared check, unless exempt", () => {
    const bad = all.filter((s) => s.keyReads.length && !(s.path in EXEMPT)).map((s) => `${s.path}: ${s.keyReads.join(", ")}`);
    expect(bad).toEqual([]);
  });

  test("every call site passes the shared check, unless exempt", () => {
    const bad = all.filter((s) => !s.gated && !(s.path in EXEMPT)).map((s) => s.path);
    expect(bad).toEqual([]);
  });

  test("every exempt entry is a call site that does not pass the check, with a reason (no stale or widened entry)", () => {
    const byPath = new Map(all.map((s) => [s.path, s]));
    for (const [path, why] of Object.entries(EXEMPT)) {
      const site = byPath.get(path);
      expect({ path, site: site !== undefined }).toEqual({ path, site: true });
      expect({ path, gated: site!.gated }).toEqual({ path, gated: false });
      expect(why.length).toBeGreaterThan(20);
    }
  });

  test("the scan catches a read around the check (decoys)", () => {
    expect(keyReads(code('const key = setting("EDGEOS_API_KEY", env);', "ts"), "ts", "skills/x.ts")).toHaveLength(1);
    expect(keyReads(code("const key = process.env.EDGEOS_API_KEY;", "ts"), "ts", "skills/x.ts")).toHaveLength(1);
    expect(keyReads(code("// `EDGEOS_API_KEY` in prose\nconst a = 1;", "ts"), "ts", "skills/x.ts")).toHaveLength(0);
    expect(keyReads(code("    key = env(CREDENTIAL_ENV)\n", "py"), "py", "plugins/av-events/_x.py")).toHaveLength(1);
    expect(keyReads(code("    key = os.environ.get('EDGEOS_API_KEY')\n", "py"), "py", "plugins/x/y.py")).toHaveLength(1);
    expect(keyReads(code('"""Bearer $EDGEOS_API_KEY"""\n# EDGEOS_API_KEY\n', "py"), "py", "plugins/x/y.py")).toHaveLength(0);
  });

  test("the sentence has one copy per runtime: events.ts in TypeScript, _pray.py in Python", () => {
    const holders = sources().filter((path) => {
      const lang = langOf(path)!;
      return code(readFileSync(join(REPO, path), "utf8"), lang).includes(SENTENCE);
    });
    expect(holders).toEqual(["plugins/av-events/_pray.py", "skills/edgeos/scripts/events.ts"]);
  });
});
