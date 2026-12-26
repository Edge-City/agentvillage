/**
 * G1: the app's address on the box comes from one setting, `AV_APP_URL` (install/app_url.ts). Unset, every file the
 * installer stages is the shipped bytes (Edge City's deployment unchanged); set, every staged file names the new
 * address and none names `agents.edgecity.live`; a value that is not a bare https origin installs nothing.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, test } from "bun:test";

import {
  APP_URL_ENV,
  APP_URL_INVALID_LINE,
  AppUrlInvalid,
  DEFAULT_APP_URL,
  appUrlSetting,
  copyRendered,
  parseAppUrl,
  renderAppUrl,
  renderAppUrlText,
} from "../app_url";
import { EDGE_SKILL_NAMES } from "../paths";
import { shouldCopyPluginEntry } from "../plugin_copy";
import pins from "../../skills/index-network/scripts/post-village-runnable-pins.json";

const REPO = join(import.meta.dir, "..", "..");
const ORIGIN = "https://village.example.org";
const HOST = "village.example.org";
const OLD_FORMS = ["agents.edgecity.live", "agents\\.edgecity\\.live"];
const temps: string[] = [];

function temp(prefix: string): string {
  // The real path: macOS's tmpdir is under /var, a symlink, and the zzzbot runner refuses a .env with a linked parent
  // (as it should on a box, whose home has none).
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// ── The setting ─────────────────────────────────────────────────────────────

test("unset, blank and Edge City's own address are no render (null)", () => {
  for (const raw of [undefined, "", "   ", DEFAULT_APP_URL, `${DEFAULT_APP_URL}/`]) expect(parseAppUrl(raw)).toBeNull();
});

test("a bare https origin is taken, one trailing slash and outer spaces dropped", () => {
  expect(parseAppUrl(ORIGIN)).toEqual({ origin: ORIGIN, host: HOST });
  expect(parseAppUrl(` ${ORIGIN}/ `)).toEqual({ origin: ORIGIN, host: HOST });
  expect(parseAppUrl("https://a-b.c-d.example")).toEqual({ origin: "https://a-b.c-d.example", host: "a-b.c-d.example" });
  // A port, as the control plane's community record allows one in its app_origin.
  expect(parseAppUrl("https://village.example.org:8443")).toEqual({ origin: "https://village.example.org:8443", host: "village.example.org:8443" });
});

test("anything but a bare lowercase https origin is refused", () => {
  for (const raw of [
    "http://village.example.org", "village.example.org", "https://village.example.org/app", "https://village.example.org//",
    "https://village.example.org:443", "https://village.example.org:99999", "https://village.example.org:0",
    "https://village.example.org:", "https://village.example.org?x=1", "https://village.example.org#x",
    "https://user:pw@village.example.org", "https://Village.Example.org", "https://localhost", "https://-bad.example.org",
    "https://bad-.example.org", "https://village..example.org", "https://${HOST}", "https://village example.org",
    "'https://village.example.org'", "https://village.example.org\nX=1", "ftp://village.example.org",
  ]) {
    expect(() => parseAppUrl(raw)).toThrow(AppUrlInvalid);
  }
});

test("the process environment decides when the name is present there, even blank; else $HERMES_HOME/.env", () => {
  const fromDotenv = () => ORIGIN;
  expect(appUrlSetting({}, fromDotenv)).toEqual({ origin: ORIGIN, host: HOST });
  expect(appUrlSetting({ [APP_URL_ENV]: "" }, fromDotenv)).toBeNull();
  expect(appUrlSetting({ [APP_URL_ENV]: "https://other.example.org" }, fromDotenv)).toEqual({ origin: "https://other.example.org", host: "other.example.org" });
  expect(appUrlSetting({}, () => undefined)).toBeNull();
});

// ── The render ──────────────────────────────────────────────────────────────

test("each form of the address becomes the new one; every other byte is kept", () => {
  const app = parseAppUrl(ORIGIN)!;
  const text = [
    "Open https://agents.edgecity.live/rolodex?person=1 now.",
    '_PORTAL_HOST = "agents.edgecity.live"',
    'PERSON_URL = re.compile(r"(?:https://agents\\.edgecity\\.live)?/rolodex")',
    "**[agents.edgecity.live](https://agents.edgecity.live/)** — é ✓",
    "portal.edgecity.live and hello@edgecity.live stay.",
  ].join("\n");
  const want = [
    "Open https://village.example.org/rolodex?person=1 now.",
    '_PORTAL_HOST = "village.example.org"',
    'PERSON_URL = re.compile(r"(?:https://village\\.example\\.org)?/rolodex")',
    "**[village.example.org](https://village.example.org/)** — é ✓",
    "portal.edgecity.live and hello@edgecity.live stay.",
  ].join("\n");
  expect(renderAppUrl(Buffer.from(text, "utf8"), app).toString("utf8")).toBe(want);
  expect(renderAppUrlText(text, app)).toBe(want);
  // Non-text bytes beside a hit are kept exactly.
  const binary = Buffer.concat([Buffer.from([0, 0xff, 0xfe, 0x80]), Buffer.from("https://agents.edgecity.live"), Buffer.from([0xc3])]);
  expect(renderAppUrl(binary, app)).toEqual(Buffer.concat([Buffer.from([0, 0xff, 0xfe, 0x80]), Buffer.from(ORIGIN), Buffer.from([0xc3])]));
});

test("no setting, or a file that names no form, is the same Buffer (a plain copy)", () => {
  const hit = Buffer.from("https://agents.edgecity.live");
  expect(renderAppUrl(hit, null)).toBe(hit);
  const miss = Buffer.from("nothing here");
  expect(renderAppUrl(miss, parseAppUrl(ORIGIN))).toBe(miss);
  expect(renderAppUrlText("https://agents.edgecity.live", null)).toBe("https://agents.edgecity.live");
});

test("copyRendered: unset copies the bytes and mode; set renders and keeps the source's mode", () => {
  const dir = temp("g1-copy-");
  const source = join(dir, "run.sh");
  writeFileSync(source, "#!/bin/sh\necho https://agents.edgecity.live/signin\n");
  chmodSync(source, 0o750);
  copyRendered(source, join(dir, "unset.sh"), null);
  expect(readFileSync(join(dir, "unset.sh"))).toEqual(readFileSync(source));
  expect(statSync(join(dir, "unset.sh")).mode & 0o777).toBe(0o750);
  copyRendered(source, join(dir, "set.sh"), parseAppUrl(ORIGIN));
  expect(readFileSync(join(dir, "set.sh"), "utf8")).toBe(`#!/bin/sh\necho ${ORIGIN}/signin\n`);
  expect(statSync(join(dir, "set.sh")).mode & 0o777).toBe(0o750);
  // An existing target is overwritten, and takes the source's mode.
  writeFileSync(join(dir, "old.sh"), "stale");
  chmodSync(join(dir, "old.sh"), 0o600);
  copyRendered(source, join(dir, "old.sh"), parseAppUrl(ORIGIN));
  expect(readFileSync(join(dir, "old.sh"), "utf8")).toBe(`#!/bin/sh\necho ${ORIGIN}/signin\n`);
  expect(statSync(join(dir, "old.sh")).mode & 0o777).toBe(0o750);
});

test("an address that holds Edge City's host is rendered once, never over its own output", () => {
  const app = parseAppUrl("https://agents.edgecity.live.example.org")!;
  const source = 'a https://agents.edgecity.live/x b agents.edgecity.live c r"agents\\.edgecity\\.live"\n';
  const once = 'a https://agents.edgecity.live.example.org/x b agents.edgecity.live.example.org c r"agents\\.edgecity\\.live\\.example\\.org"\n';
  // Every way the installer renders: a template string, a file's bytes, and the copy itself.
  expect(renderAppUrlText(source, app)).toBe(once);
  expect(renderAppUrl(Buffer.from(source), app).toString("latin1")).toBe(once);
  const dir = temp("g1-once-");
  writeFileSync(join(dir, "SKILL.md"), source);
  copyRendered(join(dir, "SKILL.md"), join(dir, "out.md"), app);
  expect(readFileSync(join(dir, "out.md"), "utf8")).toBe(once);
});

test("no file a runtime pin covers names the address, so a rendered box keeps every pin", () => {
  const app = parseAppUrl(ORIGIN);
  // The runnable pins, the policy reader (POLICY_READER_SHA256) and the vendored approval shim (VENDORED_SHIM_SHA256).
  const pinned = [...Object.keys(pins.files), "plugins/village-bridge/_post_village_policy.py", "skills/approval/scripts/hermes-hook-shim.sh"];
  for (const relative of pinned) {
    const bytes = readFileSync(join(REPO, relative));
    expect({ relative, same: renderAppUrl(bytes, app) === bytes }).toEqual({ relative, same: true });
  }
});

// ── The installer, end to end ──────────────────────────────────────────────

function walk(dir: string, prefix = ""): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return walk(join(dir, entry.name), rel);
    return entry.isFile() ? [rel] : [];
  });
}

/** Every [source, target] the installer stages from this checkout for a resident: workspace, skills, plugins. */
function stagedPairs(home: string): [string, string][] {
  const pairs: [string, string][] = [];
  for (const name of readdirSync(join(REPO, "workspace"))) {
    const source = join(REPO, "workspace", name);
    if (statSync(source).isFile() && name.endsWith(".md")) pairs.push([source, join(home, name)]);
  }
  for (const skill of EDGE_SKILL_NAMES) {
    for (const rel of walk(join(REPO, "skills", skill))) pairs.push([join(REPO, "skills", skill, rel), join(home, "skills", skill, rel)]);
  }
  for (const plugin of readdirSync(join(REPO, "plugins"))) {
    const root = join(REPO, "plugins", plugin);
    if (!statSync(root).isDirectory()) continue;
    for (const rel of walk(root)) {
      const parts = rel.split("/");
      if (parts.some((part, i) => !shouldCopyPluginEntry(part, i < parts.length - 1))) continue;
      pairs.push([join(root, rel), join(home, "plugins", plugin, rel)]);
    }
  }
  return pairs;
}

/** python3 -I with no AV_APP_URL in its environment (the box's value is the one in its .env). */
function pythonRun(code: string, args: string[]) {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env[APP_URL_ENV];
  const run = Bun.spawnSync({ cmd: ["python3", "-I", "-c", code, ...args], env, stdout: "pipe", stderr: "pipe" });
  return { code: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString() };
}

function runInstall(home: string, env: Record<string, string> = {}, dotenv?: string) {
  const fakeHermes = join(home, "fake-hermes");
  writeFileSync(fakeHermes, "#!/bin/sh\nexit 127\n");
  chmodSync(fakeHermes, 0o755);
  if (dotenv !== undefined) writeFileSync(join(home, ".env"), dotenv);
  const base: Record<string, string | undefined> = { ...process.env, HOME: home, HERMES_HOME: home, HERMES_BIN: fakeHermes, ...env };
  if (!(APP_URL_ENV in env)) delete base[APP_URL_ENV];
  for (const key of ["AV_APPROVAL_ENABLED", "AV_RECALL_ENABLED", "AV_PROFILE"]) delete base[key];
  // Keyed, so every shipped file is staged (a --skip-index run leaves the Index skill's SKILL.md out and the AGENTS.md
  // line that lists it, install/skip_index.ts); --skip-crons: no Hermes call.
  const run = Bun.spawnSync({
    cmd: ["bun", join(REPO, "install", "install.ts"), "--no-restart", "--skip-crons", "--index-api-key", "ix_app_url_test"],
    cwd: REPO,
    env: base,
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString() };
}

test("unset: every staged workspace, skill and plugin file is the shipped bytes, and no app_url line", () => {
  const home = temp("g1-unset-");
  const run = runInstall(home);
  expect({ code: run.code, stderr: run.code === 0 ? "" : run.stderr }).toEqual({ code: 0, stderr: "" });
  expect(run.stdout).not.toContain("agentvillage-install: app_url");
  const pairs = stagedPairs(home);
  let named = 0;
  for (const [source, target] of pairs) {
    const want = readFileSync(source);
    if (want.includes("agents.edgecity.live")) named++;
    expect({ target, same: existsSync(target) && readFileSync(target).equals(want) }).toEqual({ target, same: true });
  }
  // The address is really in what was staged: the test compares the files that carry it.
  expect(named).toBeGreaterThan(30);
}, 120_000);

test("set in $HERMES_HOME/.env (the control plane's path): every staged file is rendered, none names agents.edgecity.live", () => {
  const home = temp("g1-set-");
  const run = runInstall(home, {}, `${APP_URL_ENV}=${ORIGIN}\n`);
  expect({ code: run.code, stderr: run.code === 0 ? "" : run.stderr }).toEqual({ code: 0, stderr: "" });
  expect(run.stdout.split("\n")).toContain(`agentvillage-install: app_url=${ORIGIN}`);
  const app = parseAppUrl(ORIGIN);
  let rendered = 0;
  for (const [source, target] of stagedPairs(home)) {
    const want = renderAppUrl(readFileSync(source), app);
    const got = existsSync(target) ? readFileSync(target) : null;
    expect({ target, same: got !== null && got.equals(want) }).toEqual({ target, same: true });
    const text = got!.toString("latin1");
    for (const old of OLD_FORMS) expect({ target, old, found: text.includes(old) }).toEqual({ target, old, found: false });
    if (!readFileSync(source).equals(want)) {
      rendered++;
      expect(text).toContain(HOST);
    }
  }
  expect(rendered).toBeGreaterThan(30);
  // The places a resident or the app relies on, by name.
  expect(readFileSync(join(home, "SOUL.md"), "utf8")).toContain(`${ORIGIN}/rolodex?person=<userId>`);
  expect(readFileSync(join(home, "AGENTS.md"), "utf8")).toContain(`${ORIGIN}/mosaic`);
  expect(readFileSync(join(home, "plugins", "index-links", "__init__.py"), "utf8")).toContain(`_PORTAL_HOST = "${HOST}"`);
  expect(readFileSync(join(home, "plugins", "av-vote", "__init__.py"), "utf8")).toContain(`DEFAULT_ORIGIN = "${ORIGIN}"`);
  expect(readFileSync(join(home, "plugins", "village-bridge", "__init__.py"), "utf8")).toContain(
    'PERSON_URL = re.compile(r"(?:https://village\\.example\\.org)?/rolodex\\?person=[0-9a-f-]{36}")',
  );
  expect(readFileSync(join(home, "skills", "index-network", "scripts", "proactive-text.ts"), "utf8")).toContain(`export const APP_WEB = "${ORIGIN}";`);
  // The zzzbot runner's skill read (SKILL_SHIPPED) takes each rendered skill on this box: the installer's real render
  // fed to the runner's real check, with the address read from .env as the box holds it.
  const runner = join(REPO, "skills", "zzzbot", "scripts", "zzz_autonomy_runner.py");
  const readBack = pythonRun(
    "import importlib.machinery,importlib.util,sys\nfrom pathlib import Path\n"
    + "l=importlib.machinery.SourceFileLoader('r',sys.argv[1]);s=importlib.util.spec_from_loader('r',l);m=importlib.util.module_from_spec(s);l.exec_module(m)\n"
    + "for n in m.SKILL_SHIPPED: m._shipped(Path(sys.argv[2]),n); print(n)",
    [runner, home],
  );
  expect(readBack).toEqual({ code: 0, stdout: "edgeos\nedge-india\nindex-network\n", stderr: "" });
  expect(readFileSync(join(home, "skills", "edgeos", "SKILL.md"), "utf8")).toContain(HOST);
  // Every rendered Python plugin still compiles.
  const py = walk(join(home, "plugins")).filter((rel) => rel.endsWith(".py")).map((rel) => join(home, "plugins", rel));
  const compiled = Bun.spawnSync({ cmd: ["python3", "-I", "-c", "import ast,sys\nfor p in sys.argv[1:]: ast.parse(open(p,encoding='utf-8').read(),p)", ...py], stdout: "pipe", stderr: "pipe" });
  expect({ code: compiled.exitCode, stderr: compiled.stderr.toString() }).toEqual({ code: 0, stderr: "" });
}, 120_000);

test("set in the process environment renders the same way; present but blank there wins over .env (unset)", () => {
  const set = temp("g1-env-");
  const run = runInstall(set, { [APP_URL_ENV]: `${ORIGIN}/` });
  expect(run.code).toBe(0);
  expect(readFileSync(join(set, "skills", "rolodex", "SKILL.md"), "utf8")).toContain(`${ORIGIN}/rolodex`);
  expect(readFileSync(join(set, "skills", "rolodex", "SKILL.md"), "utf8")).not.toContain("agents.edgecity.live");

  const blank = temp("g1-blank-");
  const kept = runInstall(blank, { [APP_URL_ENV]: "" }, `${APP_URL_ENV}=${ORIGIN}\n`);
  expect(kept.code).toBe(0);
  expect(kept.stdout).not.toContain("agentvillage-install: app_url");
  expect(readFileSync(join(blank, "skills", "rolodex", "SKILL.md"))).toEqual(readFileSync(join(REPO, "skills", "rolodex", "SKILL.md")));
}, 120_000);

test("a value that is not a bare https origin installs nothing and exits 1 with one line, the value unprinted", () => {
  const home = temp("g1-invalid-");
  const run = runInstall(home, {}, `${APP_URL_ENV}=http://secret-ish.example.org/path\n`);
  expect(run.code).toBe(1);
  expect(run.stdout.split("\n")).toContain(APP_URL_INVALID_LINE);
  expect(run.stdout + run.stderr).not.toContain("secret-ish");
  // It stops before the first step, not by a later throw: no step's output at all.
  expect(run.stdout).not.toContain("Edge Hermes installer");
  expect(run.stderr).toContain("nothing installed");
  for (const name of ["SOUL.md", "AGENTS.md", "skills", "plugins", "config.yaml"]) expect({ name, there: existsSync(join(home, name)) }).toEqual({ name, there: false });
}, 120_000);

test("ODIN's SOUL.md template is rendered before the constitution is spliced in, never the constitution", async () => {
  const { installProfileIdentity } = await import("../profile");
  const workspace = temp("g1-odin-src-");
  const home = temp("g1-odin-home-");
  mkdirSync(join(workspace, "odin"));
  writeFileSync(join(workspace, "odin", "SOUL.md"), "See https://agents.edgecity.live.\n{{CONSTITUTION}}\n");
  writeFileSync(join(workspace, "odin", "AGENTS.md"), "agents.edgecity.live\n");
  writeFileSync(join(home, "constitution.md"), "Quote: https://agents.edgecity.live stays as adopted.\n");
  installProfileIdentity(workspace, home, "odin", false, parseAppUrl(ORIGIN));
  expect(readFileSync(join(home, "SOUL.md"), "utf8")).toBe(`See ${ORIGIN}.\nQuote: https://agents.edgecity.live stays as adopted.\n`);
  expect(readFileSync(join(home, "AGENTS.md"), "utf8")).toBe(`${HOST}\n`);
});
