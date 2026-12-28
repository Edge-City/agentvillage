/**
 * OV-249: the Index Hermes plugin (`index-network`), MoralMod's carrier, for
 * ON residents only (`AV_MORALMOD_ARM=on`), pinned at one reviewed commit,
 * never updated past it, never enabled or removed through Hermes (that would
 * clear an operator's `plugins.disabled` entry), enabled and disabled through
 * `writeConfig`; a failure is recorded and never fails the install. The step
 * runs against an injected runner, then once end to end through install.ts
 * against the stand-in Hermes (fake_hermes.ts, taught `plugins install`); the
 * MoralMod cases there run with the gate verified (gate_verified_preload.ts,
 * ov#277 refute S3), the condition the OV-249 post-hoc M1 broke.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";

import { APPROVAL_GATED_TOOLS } from "../install_approval";
import {
  INDEX_PLUGIN,
  INDEX_PLUGIN_REF,
  INDEX_PLUGIN_SOURCE,
  MORALMOD_ARM_ENV,
  MORNING_JOB,
  MORNING_LAUNCHER,
  NEGOTIATOR_SEED,
  SIDECAR_ANCHOR,
  SIDECAR_ANCHOR_PIN,
  SIDECAR_BUN_OPTIONS,
  SIDECAR_ENV_ALLOWLIST,
  SIDECAR_MARKER,
  SIDECAR_PATCHED,
  SIDECAR_PATCHED_V1,
  checkAnchorPin,
  indexPluginFailedLine,
  installIndexPlugin,
  installMetadataPath,
  negotiatorPath,
  patchInstalledSidecar,
  patchSidecarSource,
  recordIndexPluginStatus,
  sidecarPath,
} from "../install_index_plugin";
import { installStatusPath, writeInstallStatus } from "../install_status";
import { managedLoaderSource } from "../moralmod_host";
import { INDEX_PLUGIN_REVISION, MORALMOD_HOOK_VERSION } from "../moralmod_release";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const FAKE = join(import.meta.dir, "fake_hermes.ts");
const ENV_KEYS = ["HERMES_HOME", "HERMES_BIN", "INDEX_API_KEY", MORALMOD_ARM_ENV, "FAKE_HERMES_FAIL"];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

const FRESH = ["plugins", "install", INDEX_PLUGIN_SOURCE, "--ref", INDEX_PLUGIN_REF, "--no-enable"];
const FORCED = ["plugins", "install", INDEX_PLUGIN_SOURCE, "--force", "--ref", INDEX_PLUGIN_REF, "--no-enable"];
const ARGV = ["bun", "install.ts", "--index-api-key", "ix_plugin_test"];
const OTHER_REF = "42cf64fb".padEnd(40, "0");

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "av-index-plugin-"));
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.HERMES_HOME = home;
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

/** A runner that records each argv and, unless told to fail, does what Hermes's `plugins install` leaves on disk. */
function recorder(fail = false) {
  const calls: string[][] = [];
  const run = (args: string[]) => {
    calls.push(args);
    if (fail) throw new Error("hermes exited 1");
    if (args[0] === "plugins" && args[1] === "install") {
      const ref = args[args.indexOf("--ref") + 1]!;
      installedAt(ref, true);
    }
    if (args[0] === "cron" && args[1] === "remove") writeJobs(cronJobs().filter((job) => job.id !== args[2]));
  };
  return { calls, run };
}

type Job = { id: string; name: string; script?: string };
function cronJobs(): Job[] {
  const path = join(home, "cron", "jobs.json");
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")).jobs : [];
}
function writeJobs(jobs: Job[]): void {
  mkdirSync(join(home, "cron"), { recursive: true });
  writeFileSync(join(home, "cron", "jobs.json"), JSON.stringify({ jobs }, null, 2));
}
const launcher = () => join(home, "scripts", MORNING_LAUNCHER);
/** The plugin's `Index morning` job and launcher as morning.py creates them at REF, beside three jobs that are not it. */
function plantMorning(): void {
  mkdirSync(join(home, "scripts"), { recursive: true });
  writeFileSync(launcher(), "import runpy\n");
  writeJobs([
    { id: "aaaaaaaaaaaa", name: MORNING_JOB, script: launcher() },
    { id: "bbbbbbbbbbbb", name: "Edge — morning brief", script: "index-digest-send.py" },
    { id: "cccccccccccc", name: MORNING_JOB, script: "someone-else.py" },
    { id: "dddddddddddd", name: "Index morning (mine)", script: launcher() },
  ]);
}

/**
 * OV-249 A3: a stand-in for the plugin's sidecar.py at REF. Upstream's env builder (`:65-76`,
 * `UPSTREAM_CHILD_ENV`) and lines 161-173 of `Sidecar.start()` (the negotiator child's env) byte for
 * byte at their indent, in a module Python imports standalone: `child_env_for()` returns the env
 * instead of starting Bun. The anchor is `SIDECAR_ANCHOR` itself. The test "the stand-in is the real
 * sidecar.py's bytes" holds both copies to the pinned file when the plugin checkout is present.
 */
const UPSTREAM_CHILD_ENV = [
  '_CHILD_ENV_KEEP = {"PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "TZ"}',
  "",
  "",
  "def negotiator_child_env() -> dict[str, str]:",
  '    """Env for the Bun negotiator: a short allowlist, never the gateway\'s secrets."""',
  "    keep = set(_CHILD_ENV_KEEP)",
  '    extra = os.environ.get("INDEX_NEGOTIATOR_ENV_PASSTHROUGH", "")',
  '    keep |= {name.strip() for name in extra.split(",") if name.strip()}',
  '    keep.discard("INDEX_SESSION_TOKEN")',
  "    child = {key: value for key, value in os.environ.items() if key in keep}",
  '    child["BUN_OPTIONS"] = "--no-env-file"',
  "    return child",
  "",
].join("\n");
const SIDECAR_TOP = [
  '"""Stand-in for indexnetwork/hermes-plugin sidecar.py at INDEX_PLUGIN_REF (the child env, :65-76 and :161-173)."""',
  "",
  "import os",
  "from pathlib import Path",
  "from types import SimpleNamespace",
  "",
  "",
  "def api_origin():",
  '    return "https://index.example.test"',
  "",
  "",
  "",
].join("\n");
const SIDECAR_CLASS = [
  "",
  "",
  "class Sidecar:",
  "    def __init__(self):",
  '        self.bridge = SimpleNamespace(url="http://127.0.0.1:1", token="bridge-token")',
  '        self.state_path = Path("/home/hermes/.hermes/index-negotiator.json")',
  "",
  "    def child_env_for(self, agent_id, api_key):",
  "        for _ in (0,):",
  "            # Same process group as the gateway: a group signal reaches Bun too.",
  "            # The child authenticates with the API key. It does not read the",
  "            # device session, so that token stays in the gateway process.",
  "",
].join("\n");
const SIDECAR_HEAD = SIDECAR_TOP + UPSTREAM_CHILD_ENV + SIDECAR_CLASS;
const SIDECAR_TAIL = [
  "            child_env.update({",
  '                "INDEX_BRIDGE_URL": self.bridge.url,',
  '                "INDEX_BRIDGE_TOKEN": self.bridge.token,',
  '                "INDEX_API_URL": api_origin(),',
  '                "INDEX_API_KEY": api_key,',
  '                "INDEX_AGENT_ID": agent_id,',
  '                "INDEX_SUPERVISOR_PID": str(os.getpid()),',
  '                "INDEX_NEGOTIATOR_MODULE": str(self.state_path.parent / "index" / "negotiator.ts"),',
  "            })",
  "            return child_env",
  "",
].join("\n");
const SIDECAR_AT_REF = SIDECAR_HEAD + SIDECAR_ANCHOR + SIDECAR_TAIL;
/** sidecar.py as at the previous pin (eaec4fc0): no `negotiator_child_env()`, the two-line anchor it had. */
const PREVIOUS_ANCHOR = '            child_env = os.environ.copy()\n            child_env.pop("INDEX_SESSION_TOKEN", None)\n';
const SIDECAR_AT_PREVIOUS = SIDECAR_TOP + SIDECAR_CLASS + PREVIOUS_ANCHOR + SIDECAR_TAIL;
/** The live call sites of upstream's env builder in `source` (its `def` line is not one). */
const childEnvCalls = (source: string) => source.split("\n").filter((line) => line.includes("negotiator_child_env(") && !line.startsWith("def "));
/** The pinned plugin checkout (CI: AV_INDEX_PLUGIN_TEST_DIR); the real sidecar.py at REF, or null without one. */
const PLUGIN_CHECKOUT = process.env.AV_INDEX_PLUGIN_TEST_DIR;
const REAL_SIDECAR: string | null = (() => {
  if (!PLUGIN_CHECKOUT) return null;
  const show = Bun.spawnSync(["git", "show", `${INDEX_PLUGIN_REF}:sidecar.py`], { cwd: PLUGIN_CHECKOUT, stdout: "pipe", stderr: "pipe" });
  // Set but unusable is a failure (in the test below), never a silent skip.
  return show.exitCode === 0 ? show.stdout.toString() : "";
})();
const INDEX_CHILD_NAMES = [
  "INDEX_AGENT_ID",
  "INDEX_API_KEY",
  "INDEX_API_URL",
  "INDEX_BRIDGE_TOKEN",
  "INDEX_BRIDGE_URL",
  "INDEX_NEGOTIATOR_MODULE",
  "INDEX_SUPERVISOR_PID",
];

/** The tree and record Hermes leaves after an install at `revision` (sidecar.py as at REF, unpatched). */
function installedAt(revision: string, pinned: boolean, manifest = true): void {
  mkdirSync(join(home, "plugins", INDEX_PLUGIN), { recursive: true });
  if (manifest) writeFileSync(join(home, "plugins", INDEX_PLUGIN, "plugin.yaml"), `name: ${INDEX_PLUGIN}\n`);
  writeFileSync(sidecarPath(home), SIDECAR_AT_REF);
  const path = installMetadataPath(home);
  let prior = {};
  try {
    prior = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    // absent, or the unreadable-record case (real Hermes refuses that install; the step only decides the argv)
  }
  writeFileSync(path, JSON.stringify({ ...prior, [INDEX_PLUGIN]: { pinned, revision, source: "https://github.com/indexnetwork/hermes-plugin.git" } }, null, 2));
}

function config(text: string): void {
  writeFileSync(join(home, "config.yaml"), text);
}
function configText(): string {
  return existsSync(join(home, "config.yaml")) ? readFileSync(join(home, "config.yaml"), "utf8") : "";
}
function plugins(): { enabled?: string[]; disabled?: string[] } {
  return (YAML.parse(configText()) ?? {}).plugins ?? {};
}

/** The step, quietly; returns its result and the lines it printed. `gate`: this run's approval step verified the gate. */
function step(run: (args: string[]) => void, argv: string[] = ARGV, gate = true) {
  const lines: string[] = [];
  const log = console.log;
  const warn = console.warn;
  console.log = (...a: unknown[]) => lines.push(a.join(" "));
  console.warn = (...a: unknown[]) => lines.push(a.join(" "));
  try {
    return { ...installIndexPlugin(run, argv, gate), lines };
  } finally {
    console.log = log;
    console.warn = warn;
  }
}

const BASE = "plugins:\n  enabled:\n    - av-events\n    - index-links\n";

describe("the arm: only `on` installs", () => {
  test("arm absent: no Hermes call, not enabled, no seed, config.yaml not rewritten", () => {
    config(BASE);
    const { calls, run } = recorder();
    const result = step(run);
    expect(calls).toEqual([]);
    expect(result).toMatchObject({ state: "off", failed: null });
    expect(plugins().enabled).toEqual(["av-events", "index-links"]);
    expect(configText()).toBe(BASE);
    expect(existsSync(negotiatorPath(home))).toBe(false);
  });

  test("arm off, blank or any other word (`1`, `true`, `yes`, `onn`): no Hermes call, not enabled", () => {
    for (const value of ["off", "OFF", "", "  ", "1", "true", "yes", "onn", "o n"]) {
      config(BASE);
      process.env[MORALMOD_ARM_ENV] = value;
      const { calls, run } = recorder();
      expect([value, step(run).state]).toEqual([value, "off"]);
      expect([value, calls]).toEqual([value, []]);
      expect([value, plugins().enabled]).toEqual([value, ["av-events", "index-links"]]);
      expect([value, existsSync(negotiatorPath(home))]).toEqual([value, false]);
    }
  });

  test("`on` trimmed and in any case is ON; read from $HERMES_HOME/.env when the environment has none; .env wins over the environment", () => {
    for (const value of ["on", " ON ", "On"]) {
      rmSync(join(home, "plugins"), { recursive: true, force: true });
      process.env[MORALMOD_ARM_ENV] = value;
      const { calls, run } = recorder();
      expect([value, step(run).state]).toEqual([value, "installed"]);
      expect([value, calls]).toEqual([value, [FRESH]]);
    }
    rmSync(join(home, "plugins"), { recursive: true, force: true });
    delete process.env[MORALMOD_ARM_ENV];
    writeFileSync(join(home, ".env"), `INDEX_API_KEY=ix_x\n${MORALMOD_ARM_ENV}=on\n`);
    const fromFile = recorder();
    expect(step(fromFile.run).state).toBe("installed");
    expect(fromFile.calls).toEqual([FRESH]);
    // A create-time `off` in the install shell does not beat the control plane's later `.env` on.
    process.env[MORALMOD_ARM_ENV] = "off";
    const overridden = recorder();
    expect(step(overridden.run).state).toBe("pinned");
    expect(overridden.calls).toEqual([]);
  });

  test("refute S1: environment on, .env off -> OFF (the .env flip wins); .env blank -> OFF; .env silent -> the environment", () => {
    config(BASE);
    process.env[MORALMOD_ARM_ENV] = "on";
    writeFileSync(join(home, ".env"), `INDEX_API_KEY=ix_x\n${MORALMOD_ARM_ENV}=off\n`);
    const flipped = recorder();
    expect(step(flipped.run).state).toBe("off");
    expect(flipped.calls).toEqual([]);
    expect(plugins().enabled).toEqual(["av-events", "index-links"]);
    writeFileSync(join(home, ".env"), `INDEX_API_KEY=ix_x\n${MORALMOD_ARM_ENV}=\n`);
    expect(step(recorder().run).state).toBe("off");
    writeFileSync(join(home, ".env"), "INDEX_API_KEY=ix_x\n");
    expect(step(recorder().run).state).toBe("installed");
  });

  test("ON but --skip-index or no Index key (no flag, no INDEX_API_KEY, none in .env): skipped, no Hermes call", () => {
    process.env[MORALMOD_ARM_ENV] = "on";
    const skip = recorder();
    expect(step(skip.run, [...ARGV, "--skip-index"]).state).toBe("skipped");
    const nokey = recorder();
    expect(step(nokey.run, ["bun", "install.ts"]).state).toBe("skipped");
    expect([...skip.calls, ...nokey.calls]).toEqual([]);
    expect(existsSync(negotiatorPath(home))).toBe(false);
    process.env.INDEX_API_KEY = "ix_env";
    const fromEnv = recorder();
    expect(step(fromEnv.run, ["bun", "install.ts"]).state).toBe("installed");
  });
});

describe("pinned, never updated", () => {
  beforeEach(() => {
    process.env[MORALMOD_ARM_ENV] = "on";
  });

  test("ON, fresh: one `plugins install … --ref <REF> --no-enable`, enabled through config.yaml (other entries kept), seeded", () => {
    config(BASE);
    const { calls, run } = recorder();
    const result = step(run);
    expect(calls).toEqual([FRESH]);
    expect(result).toMatchObject({ state: "installed", failed: null });
    expect(plugins().enabled).toEqual(["av-events", "index-links", INDEX_PLUGIN]);
    expect(readFileSync(negotiatorPath(home), "utf8")).toBe(NEGOTIATOR_SEED);
  });

  test("ON, a re-roll already at REF: no Hermes call; enabled; a resident's negotiator left in place", () => {
    installedAt(INDEX_PLUGIN_REF, true);
    mkdirSync(join(home, "index"), { recursive: true });
    writeFileSync(negotiatorPath(home), "export default async (i, next) => next();\n");
    const { calls, run } = recorder();
    expect(step(run)).toMatchObject({ state: "pinned", failed: null });
    expect(calls).toEqual([]);
    expect(plugins().enabled).toEqual([INDEX_PLUGIN]);
    expect(readFileSync(negotiatorPath(home), "utf8")).toBe("export default async (i, next) => next();\n");
    // and again: still nothing, and config.yaml is not rewritten
    const before = configText();
    expect(step(run).state).toBe("pinned");
    expect(calls).toEqual([]);
    expect(configText()).toBe(before);
  });

  test("ON, another revision, an unpinned install at REF, no record, or no plugin.yaml: `plugins install … --force --ref <REF> --no-enable`", () => {
    const cases: Array<[string, () => void]> = [
      ["pinned at another revision", () => installedAt(OTHER_REF, true)],
      ["unpinned at REF", () => installedAt(INDEX_PLUGIN_REF, false)],
      ["unpinned at another revision", () => installedAt(OTHER_REF, false)],
      ["directory without a record", () => {
        mkdirSync(join(home, "plugins", INDEX_PLUGIN), { recursive: true });
        writeFileSync(join(home, "plugins", INDEX_PLUGIN, "plugin.yaml"), "name: index-network\n");
      }],
      ["half-installed: pinned at REF, no plugin.yaml", () => installedAt(INDEX_PLUGIN_REF, true, false)],
      ["unreadable record", () => {
        installedAt(INDEX_PLUGIN_REF, true);
        writeFileSync(installMetadataPath(home), "{not json");
      }],
    ];
    for (const [label, arrange] of cases) {
      rmSync(join(home, "plugins"), { recursive: true, force: true });
      arrange();
      const { calls, run } = recorder();
      expect([label, step(run).state]).toEqual([label, "installed"]);
      expect([label, calls]).toEqual([label, [FORCED]]);
    }
  });

  test("no `plugins update`, `enable` or `remove` on any path; every install carries --ref <REF> and --no-enable", () => {
    const seen: string[][] = [];
    const scenarios: Array<() => void> = [
      () => {},
      () => installedAt(INDEX_PLUGIN_REF, true),
      () => installedAt(OTHER_REF, true),
      () => installedAt(OTHER_REF, false),
      () => { process.env[MORALMOD_ARM_ENV] = "off"; },
      () => config("plugins:\n  disabled:\n    - index-network\n"),
    ];
    for (const arrange of scenarios) {
      rmSync(join(home, "plugins"), { recursive: true, force: true });
      rmSync(join(home, "config.yaml"), { force: true });
      process.env[MORALMOD_ARM_ENV] = "on";
      arrange();
      const { calls, run } = recorder();
      step(run);
      seen.push(...calls);
    }
    expect(seen.length).toBeGreaterThan(0);
    for (const argv of seen) {
      expect(argv.slice(0, 3)).toEqual(["plugins", "install", INDEX_PLUGIN_SOURCE]);
      expect(argv[argv.indexOf("--ref") + 1]).toBe(INDEX_PLUGIN_REF);
      expect(argv).toContain("--no-enable");
      expect(argv).not.toContain("--enable");
    }
  });

  test("INDEX_PLUGIN_REF is one full lowercase commit SHA", () => {
    expect(INDEX_PLUGIN_REF).toMatch(/^[0-9a-f]{40}$/);
  });

  test("refute N5: the pins move together: moralmod_release's INDEX_PLUGIN_REVISION and CI's plugin checkout are INDEX_PLUGIN_REF", () => {
    expect(INDEX_PLUGIN_REVISION).toBe(INDEX_PLUGIN_REF);
    const workflow = readFileSync(join(REPO_ROOT, ".github", "workflows", "test.yml"), "utf8");
    // Every checkout of the plugin: the bun suites' and the pytest job's (MM-INFER-VIS seam parity).
    const checkouts = [...workflow.matchAll(/repository: indexnetwork\/hermes-plugin\n\s+ref: ([0-9a-f]+)\n/g)].map((m) => m[1]);
    expect(checkouts.length).toBe(2);
    for (const ref of checkouts) expect(ref).toBe(INDEX_PLUGIN_REF);
  });
});

describe("the operator's off switches", () => {
  test("ON with index-network in plugins.disabled: no Hermes call, one warning, stays disabled, not enabled, config.yaml not rewritten, no seed", () => {
    process.env[MORALMOD_ARM_ENV] = "on";
    const text = "plugins:\n  enabled:\n    - av-events\n  disabled:\n    - index-network\n";
    config(text);
    const { calls, run } = recorder();
    const result = step(run);
    expect(calls).toEqual([]);
    expect(result).toMatchObject({ state: "disabled", failed: null });
    expect(result.lines).toEqual([`→ warning: ${INDEX_PLUGIN} is in plugins.disabled; the installer leaves it off`]);
    expect(configText()).toBe(text);
    expect(existsSync(negotiatorPath(home))).toBe(false);
  });

  test("on, then off: removed from plugins.enabled with no Hermes call; the tree, the record, the seed and other entries are left", () => {
    config(BASE);
    process.env[MORALMOD_ARM_ENV] = "on";
    const on = recorder();
    step(on.run);
    expect(plugins().enabled).toContain(INDEX_PLUGIN);
    process.env[MORALMOD_ARM_ENV] = "off";
    const off = recorder();
    const result = step(off.run);
    expect(off.calls).toEqual([]);
    expect(result.state).toBe("off");
    expect(plugins().enabled).toEqual(["av-events", "index-links"]);
    expect(existsSync(join(home, "plugins", INDEX_PLUGIN, "plugin.yaml"))).toBe(true);
    expect(existsSync(installMetadataPath(home))).toBe(true);
    expect(existsSync(negotiatorPath(home))).toBe(true);
    // on again: already at REF, so no Hermes call
    process.env[MORALMOD_ARM_ENV] = "on";
    const again = recorder();
    expect(step(again.run).state).toBe("pinned");
    expect(again.calls).toEqual([]);
    expect(plugins().enabled).toContain(INDEX_PLUGIN);
  });

  test("refute S2: OFF after ON removes the plugin's `Index morning` job (cron remove <id>) and its launcher; jobs that are not it stay", () => {
    config(BASE);
    process.env[MORALMOD_ARM_ENV] = "on";
    step(recorder().run);
    plantMorning();
    // ON leaves both to the plugin
    const on = recorder();
    expect(step(on.run).state).toBe("pinned");
    expect(on.calls).toEqual([]);
    expect(cronJobs().map((job) => job.id)).toEqual(["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc", "dddddddddddd"]);
    expect(existsSync(launcher())).toBe(true);
    process.env[MORALMOD_ARM_ENV] = "off";
    const off = recorder();
    expect(step(off.run)).toMatchObject({ state: "off", failed: null });
    expect(off.calls).toEqual([["cron", "remove", "aaaaaaaaaaaa"]]);
    expect(cronJobs().map((job) => job.id)).toEqual(["bbbbbbbbbbbb", "cccccccccccc", "dddddddddddd"]);
    expect(existsSync(launcher())).toBe(false);
    // and the next OFF roll: nothing left to do
    const again = recorder();
    expect(step(again.run)).toMatchObject({ state: "off", failed: null });
    expect(again.calls).toEqual([]);
  });

  test("refute S2: OFF on a box that never had them is a no-op (no Hermes call, jobs.json and scripts/ untouched)", () => {
    writeJobs([{ id: "bbbbbbbbbbbb", name: "Edge — morning brief", script: "index-digest-send.py" }]);
    const before = readFileSync(join(home, "cron", "jobs.json"), "utf8");
    const { calls, run } = recorder();
    expect(step(run)).toMatchObject({ state: "off", failed: null });
    expect(calls).toEqual([]);
    expect(readFileSync(join(home, "cron", "jobs.json"), "utf8")).toBe(before);
    expect(existsSync(join(home, "scripts"))).toBe(false);
  });

  test("OFF with a jobs file that cannot be read: no Hermes call, and the step does not say the job is gone (failed=hermes)", () => {
    plantMorning();
    writeFileSync(join(home, "cron", "jobs.json"), '{"jobs": [{"id": "aaaaaaaaaaaa"');
    const { calls, run } = recorder();
    expect(step(run)).toMatchObject({ state: "off", failed: "hermes" });
    expect(calls).toEqual([]);
    expect(existsSync(launcher())).toBe(false);
  });

  test("refute S2: a failed or ineffective cron remove is failed=hermes, and the launcher is still deleted", () => {
    plantMorning();
    expect(step(recorder(true).run)).toMatchObject({ state: "off", failed: "hermes" });
    expect(existsSync(launcher())).toBe(false);
    plantMorning();
    const calls: string[][] = [];
    expect(step((args) => { calls.push(args); }).failed).toBe("hermes");
    expect(calls).toEqual([["cron", "remove", "aaaaaaaaaaaa"]]);
    expect(existsSync(launcher())).toBe(false);
  });

  test("off with index-network in both lists: dropped from enabled, kept in disabled", () => {
    config("plugins:\n  enabled:\n    - index-network\n  disabled:\n    - index-network\n");
    step(recorder().run);
    expect(plugins()).toEqual({ enabled: [], disabled: [INDEX_PLUGIN] });
  });
});

describe("OV-249 (B): ON only behind a gate this run verified", () => {
  const WITHHELD = "→ index-network plugin: withheld: the approval gate was not installed and live-checked on this run";

  test("arm on, gate not verified, fresh box: no Hermes call, not enabled, no seed, config.yaml not rewritten, failed=gate, one line", () => {
    config(BASE);
    process.env[MORALMOD_ARM_ENV] = "on";
    const { calls, run } = recorder();
    const result = step(run, ARGV, false);
    expect(calls).toEqual([]);
    expect(result).toMatchObject({ state: "withheld", failed: "gate" });
    expect(result.lines).toEqual([WITHHELD]);
    expect(configText()).toBe(BASE);
    expect(existsSync(negotiatorPath(home))).toBe(false);
    expect(existsSync(join(home, "plugins", INDEX_PLUGIN))).toBe(false);
  });

  test("arm on, enabled behind a verified gate, then a run whose gate is not verified: dropped from plugins.enabled, the morning job and launcher removed; verified again: enabled with no Hermes call", () => {
    config(BASE);
    process.env[MORALMOD_ARM_ENV] = "on";
    expect(step(recorder().run).state).toBe("installed");
    expect(plugins().enabled).toContain(INDEX_PLUGIN);
    plantMorning();
    const withheld = recorder();
    const result = step(withheld.run, ARGV, false);
    expect(result).toMatchObject({ state: "withheld", failed: "gate" });
    expect(result.lines[0]).toBe(`${WITHHELD}; removed from plugins.enabled`);
    expect(withheld.calls).toEqual([["cron", "remove", "aaaaaaaaaaaa"]]);
    expect(plugins().enabled).toEqual(["av-events", "index-links"]);
    expect(existsSync(launcher())).toBe(false);
    const again = recorder();
    expect(step(again.run, ARGV, true).state).toBe("pinned");
    expect(again.calls).toEqual([]);
    expect(plugins().enabled).toContain(INDEX_PLUGIN);
  });

  test("withheld comes before --skip-index, a missing key and plugins.disabled: an earlier enabled entry never survives an unverified gate", () => {
    process.env[MORALMOD_ARM_ENV] = "on";
    for (const argv of [[...ARGV, "--skip-index"], ["bun", "install.ts"]]) {
      config("plugins:\n  enabled:\n    - av-events\n    - index-network\n");
      expect([argv, step(recorder().run, argv, false).state]).toEqual([argv, "withheld"]);
      expect([argv, plugins().enabled]).toEqual([argv, ["av-events"]]);
    }
    config("plugins:\n  enabled:\n    - index-network\n  disabled:\n    - index-network\n");
    expect(step(recorder().run, ARGV, false)).toMatchObject({ state: "withheld", failed: "gate" });
    expect(plugins()).toEqual({ enabled: [], disabled: [INDEX_PLUGIN] });
  });

  test("withheld with an unreadable config.yaml is failed=config (the plugin may still be listed); a failed cron remove stays gate", () => {
    process.env[MORALMOD_ARM_ENV] = "on";
    config("plugins: [unclosed\n");
    expect(step(recorder().run, ARGV, false)).toMatchObject({ state: "withheld", failed: "config" });
    config(BASE);
    plantMorning();
    expect(step(recorder(true).run, ARGV, false)).toMatchObject({ state: "withheld", failed: "gate" });
    expect(existsSync(launcher())).toBe(false);
  });

  test("arm off ignores the gate: OFF either way; arm on with a verified gate installs", () => {
    config(BASE);
    expect(step(recorder().run, ARGV, true)).toMatchObject({ state: "off", failed: null });
    expect(step(recorder().run, ARGV, false)).toMatchObject({ state: "off", failed: null });
    process.env[MORALMOD_ARM_ENV] = "on";
    const { calls, run } = recorder();
    expect(step(run, ARGV, true)).toMatchObject({ state: "installed", failed: null });
    expect(calls).toEqual([FRESH]);
    expect(plugins().enabled).toEqual(["av-events", "index-links", INDEX_PLUGIN]);
  });

  test("the default is fail-closed: a caller that passes no gate gets withheld", () => {
    config(BASE);
    process.env[MORALMOD_ARM_ENV] = "on";
    const { calls, run } = recorder();
    const log = console.log;
    console.log = () => {};
    try {
      expect(installIndexPlugin(run, ARGV)).toMatchObject({ state: "withheld", failed: "gate" });
    } finally {
      console.log = log;
    }
    expect(calls).toEqual([]);
  });

  test("the line and the status field carry the word", () => {
    expect(indexPluginFailedLine("gate")).toBe("agentvillage-install: index_plugin_failed=gate");
  });
});

describe("OV-249 (A3): the negotiator sidecar's env is an allowlist, or the plugin is not enabled", () => {
  const PATCHED_AT_REF = SIDECAR_HEAD + SIDECAR_PATCHED + SIDECAR_TAIL;
  const V1_AT_PREVIOUS = SIDECAR_TOP + SIDECAR_CLASS + SIDECAR_PATCHED_V1 + SIDECAR_TAIL;
  const PATCHED_AT_PREVIOUS = SIDECAR_TOP + SIDECAR_CLASS + SIDECAR_PATCHED + SIDECAR_TAIL;
  const PYTHON = Bun.which("python3");
  /** The interpreter itself (a pyenv shim needs the caller's PATH), so the child env can be exactly the one given. */
  const python = (): string => {
    expect(PYTHON).not.toBeNull();
    const out = Bun.spawnSync([PYTHON!, "-I", "-c", "import sys; print(sys.executable)"], { stdout: "pipe" });
    return out.stdout.toString().trim();
  };
  const readSidecar = () => readFileSync(sidecarPath(home), "utf8");
  const sidecarLines = (lines: string[]) => lines.filter((line) => line.includes("sidecar"));
  const ENABLED = "plugins:\n  enabled:\n    - av-events\n    - index-network\n";

  /**
   * Import `file` standalone (python3 -I, the script outside the fixture's directory) and return the
   * child env `child_env_for()` builds when the gateway's environment is `env`.
   */
  function childEnv(file: string, env: Record<string, string>): Record<string, string> {
    const scripts = mkdtempSync(join(tmpdir(), "av-sidecar-run-"));
    try {
      const script = join(scripts, "child_env.py");
      writeFileSync(script, [
        "import importlib.util, json, sys",
        'spec = importlib.util.spec_from_file_location("sidecar_under_test", sys.argv[1])',
        "module = importlib.util.module_from_spec(spec)",
        "spec.loader.exec_module(module)",
        'print(json.dumps(module.Sidecar().child_env_for("agent-1", "ix_key")))',
        "",
      ].join("\n"));
      const run = Bun.spawnSync([python(), "-I", script, file], { env, stdout: "pipe", stderr: "pipe", cwd: scripts });
      expect(run.exitCode).toBe(0);
      return JSON.parse(run.stdout.toString()) as Record<string, string>;
    } finally {
      rmSync(scripts, { recursive: true, force: true });
    }
  }

  beforeEach(() => {
    process.env[MORALMOD_ARM_ENV] = "on";
  });

  test("the anchor is paired with the pin: bumping INDEX_PLUGIN_REF fails here until the anchor is re-taken from the new ref and its sha256 moved", () => {
    expect(SIDECAR_ANCHOR_PIN.ref).toBe(INDEX_PLUGIN_REF);
    expect(createHash("sha256").update(SIDECAR_ANCHOR).digest("hex")).toBe(SIDECAR_ANCHOR_PIN.sha256);
    expect(SIDECAR_ANCHOR_PIN.sha256).toBe("7a8db4b9d74f5aad5a3811ef1a70704f204f9de0828a73a68ff66fc6a8e10b9f");
    expect(SIDECAR_ANCHOR).toBe("            child_env = negotiator_child_env()\n");
  });

  test("refute S1: the patched source never calls negotiator_child_env(), so INDEX_NEGOTIATOR_ENV_PASSTHROUGH is never consulted", () => {
    expect(childEnvCalls(SIDECAR_AT_REF)).toEqual(["            child_env = negotiator_child_env()"]);
    const result = patchSidecarSource(SIDECAR_AT_REF);
    expect(result).toEqual({ source: PATCHED_AT_REF, changed: true });
    expect(childEnvCalls(PATCHED_AT_REF)).toEqual([]);
    // Still defined (upstream's code, untouched), only no longer called.
    expect(PATCHED_AT_REF).toContain("def negotiator_child_env() -> dict[str, str]:\n");
    expect(SIDECAR_PATCHED).not.toContain("INDEX_NEGOTIATOR_ENV_PASSTHROUGH");
    expect(SIDECAR_PATCHED).not.toContain("negotiator_child_env");
  });

  test.skipIf(PLUGIN_CHECKOUT === undefined)("the stand-in is the real sidecar.py's bytes at REF; the real file has the anchor once and, patched, no call to negotiator_child_env()", () => {
    const real = REAL_SIDECAR!;
    expect(real).not.toBe("");
    expect(real.split(SIDECAR_ANCHOR)).toHaveLength(2);
    expect(real).toContain(UPSTREAM_CHILD_ENV);
    const comments = SIDECAR_CLASS.slice(SIDECAR_CLASS.indexOf("            # Same process group"));
    expect(real).toContain(comments + SIDECAR_ANCHOR + SIDECAR_TAIL.replace("            return child_env\n", ""));
    const result = patchSidecarSource(real);
    if (!("source" in result)) throw new Error(`not patched: ${result.reason}`);
    expect(result.changed).toBe(true);
    expect(childEnvCalls(result.source)).toEqual([]);
    expect(result.source).toBe(real.replace(SIDECAR_ANCHOR, SIDECAR_PATCHED));
    expect(result.source).toContain(SIDECAR_PATCHED + "            child_env.update({\n");
    expect(patchSidecarSource(result.source)).toEqual({ source: result.source, changed: false });
  });

  test("unpatched at REF: patched in place (mode kept), the allowlist then the plugin's INDEX_* lines, marked once; enabled; a second run writes nothing", () => {
    config(BASE);
    installedAt(INDEX_PLUGIN_REF, true);
    chmodSync(sidecarPath(home), 0o640);
    const { calls, run } = recorder();
    const result = step(run);
    expect(calls).toEqual([]);
    expect(result).toMatchObject({ state: "pinned", failed: null });
    expect(plugins().enabled).toEqual(["av-events", "index-links", INDEX_PLUGIN]);
    expect(readSidecar()).toBe(PATCHED_AT_REF);
    expect(statSync(sidecarPath(home)).mode & 0o7777).toBe(0o640);
    const patched = readSidecar();
    expect(childEnvCalls(patched)).toEqual([]);
    expect(patched.split(SIDECAR_MARKER)).toHaveLength(2);
    expect(patched).toContain(
      '            child_env = {name: os.environ[name] for name in ("PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "TZ", "AV_MORALMOD_ARM") if name in os.environ}\n' +
        '            child_env["BUN_OPTIONS"] = "--no-env-file"\n' +
        "            child_env.update({\n",
    );
    expect(SIDECAR_ENV_ALLOWLIST).toEqual(["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "TZ", "AV_MORALMOD_ARM"]);
    expect(SIDECAR_ENV_ALLOWLIST).not.toContain("INDEX_SESSION_TOKEN");
    // Set, never copied: a gateway's own BUN_OPTIONS (an --env-file, say) does not reach the child.
    expect(SIDECAR_ENV_ALLOWLIST).not.toContain("BUN_OPTIONS");
    expect(sidecarLines(result.lines)).toEqual([`→ index-network plugin: sidecar.py env allowlisted (${sidecarPath(home)})`]);
    // Idempotent: the same bytes, the same inode (no temp-and-rename), no line.
    const ino = statSync(sidecarPath(home)).ino;
    const again = step(recorder().run);
    expect(again).toMatchObject({ state: "pinned", failed: null });
    expect(readSidecar()).toBe(PATCHED_AT_REF);
    expect(statSync(sidecarPath(home)).ino).toBe(ino);
    expect(sidecarLines(again.lines)).toEqual([]);
    expect(plugins().enabled).toContain(INDEX_PLUGIN);
  });

  test("pin bump: a box patched at the previous pin is reinstalled with --force, and the fresh sidecar.py at REF is patched before it is enabled; a failed bump keeps the previous patched tree", () => {
    const previousPatched = PATCHED_AT_PREVIOUS;
    expect(patchSidecarSource(SIDECAR_AT_PREVIOUS)).toEqual({ reason: "anchor missing" });
    config(ENABLED);
    installedAt(OTHER_REF, true);
    writeFileSync(sidecarPath(home), previousPatched);
    const { calls, run } = recorder();
    expect(step(run)).toMatchObject({ state: "installed", failed: null });
    expect(calls).toEqual([FORCED]);
    expect(readSidecar()).toBe(PATCHED_AT_REF);
    expect(childEnvCalls(readSidecar())).toEqual([]);
    expect(plugins().enabled).toEqual(["av-events", INDEX_PLUGIN]);
    // Hermes fails the bump and keeps the previous tree: already allowlisted, it stays enabled.
    installedAt(OTHER_REF, true);
    writeFileSync(sidecarPath(home), previousPatched);
    const failing = recorder(true);
    expect(step(failing.run)).toMatchObject({ state: "failed", failed: "hermes" });
    expect(failing.calls).toEqual([FORCED]);
    expect(readSidecar()).toBe(previousPatched);
    expect(plugins().enabled).toEqual(["av-events", INDEX_PLUGIN]);
  });

  test("a fresh install is patched before it is enabled", () => {
    config(BASE);
    const { calls, run } = recorder();
    expect(step(run)).toMatchObject({ state: "installed", failed: null });
    expect(calls).toEqual([FRESH]);
    expect(readSidecar()).toBe(PATCHED_AT_REF);
    expect(plugins().enabled).toContain(INDEX_PLUGIN);
  });

  test("already patched: unchanged bytes and inode, enabled", () => {
    config(BASE);
    installedAt(INDEX_PLUGIN_REF, true);
    writeFileSync(sidecarPath(home), PATCHED_AT_REF);
    const ino = statSync(sidecarPath(home)).ino;
    const result = step(recorder().run);
    expect(result).toMatchObject({ state: "pinned", failed: null });
    expect(readSidecar()).toBe(PATCHED_AT_REF);
    expect(statSync(sidecarPath(home)).ino).toBe(ino);
    expect(sidecarLines(result.lines)).toEqual([]);
    expect(plugins().enabled).toContain(INDEX_PLUGIN);
  });

  const BROKEN: Array<[string, string | null, string]> = [
    ["anchor absent", SIDECAR_HEAD + SIDECAR_TAIL, "anchor missing"],
    ["anchor altered (dict(os.environ))", SIDECAR_AT_REF.replace("child_env = negotiator_child_env()", "child_env = dict(os.environ)"), "anchor missing"],
    ["the previous pin's file (eaec4fc0's two-line anchor, unpatched)", SIDECAR_AT_PREVIOUS, "anchor missing"],
    ["anchor re-indented", SIDECAR_AT_REF.replace(SIDECAR_ANCHOR, SIDECAR_ANCHOR.replaceAll("            child_env", "        child_env")), "anchor missing"],
    ["anchor twice", SIDECAR_HEAD + SIDECAR_ANCHOR + SIDECAR_ANCHOR + SIDECAR_TAIL, "anchor ambiguous"],
    ["the marker over an altered line", PATCHED_AT_REF.replace('"AV_MORALMOD_ARM")', '"TZ", "TELEGRAM_BOT_TOKEN")'), "a partial or altered patch"],
    ["patched and the anchor both", SIDECAR_HEAD + SIDECAR_PATCHED + SIDECAR_ANCHOR + SIDECAR_TAIL, "a partial or altered patch"],
    ["patched twice", SIDECAR_HEAD + SIDECAR_PATCHED + SIDECAR_PATCHED + SIDECAR_TAIL, "a partial or altered patch"],
    ["the first patch (V1) twice", SIDECAR_HEAD + SIDECAR_PATCHED_V1 + SIDECAR_PATCHED_V1 + SIDECAR_TAIL, "a partial or altered patch"],
    ["V1 then an altered Bun line", SIDECAR_HEAD + SIDECAR_PATCHED_V1 + '            child_env["BUN_OPTIONS"] = ""\n' + SIDECAR_TAIL, "a partial or altered patch"],
    ["V1 and the anchor both", SIDECAR_HEAD + SIDECAR_PATCHED_V1 + SIDECAR_ANCHOR + SIDECAR_TAIL, "a partial or altered patch"],
    ["V1 and the current block both", SIDECAR_HEAD + SIDECAR_PATCHED_V1 + SIDECAR_PATCHED + SIDECAR_TAIL, "a partial or altered patch"],
    ["sidecar.py missing", null, "missing"],
  ];
  for (const [label, body, reason] of BROKEN) {
    test(`${label}: not enabled (an earlier entry dropped), the morning job and launcher removed, the file untouched, failed=sidecar, one line naming the reason`, () => {
      config(ENABLED);
      installedAt(INDEX_PLUGIN_REF, true);
      if (body === null) rmSync(sidecarPath(home));
      else writeFileSync(sidecarPath(home), body);
      plantMorning();
      const { calls, run } = recorder();
      const result = step(run);
      expect(result).toMatchObject({ state: "failed", failed: "sidecar" });
      expect(plugins().enabled).toEqual(["av-events"]);
      expect(calls).toEqual([["cron", "remove", "aaaaaaaaaaaa"]]);
      expect(existsSync(launcher())).toBe(false);
      expect(cronJobs().map((job) => job.id)).toEqual(["bbbbbbbbbbbb", "cccccccccccc", "dddddddddddd"]);
      if (body === null) expect(existsSync(sidecarPath(home))).toBe(false);
      else expect(readSidecar()).toBe(body);
      expect(sidecarLines(result.lines)).toEqual([
        `  warning: index-network plugin: not enabled, sidecar.py env not allowlisted (${reason}); removed from plugins.enabled`,
      ]);
      expect(result.lines.join("\n")).not.toContain("child_env");
      expect(existsSync(negotiatorPath(home))).toBe(false);
      expect(readdirSync(join(home, "plugins", INDEX_PLUGIN)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    });
  }

  test("a write that fails (read-only plugin directory): not enabled, failed=sidecar, the file and directory as they were", () => {
    config(BASE);
    installedAt(INDEX_PLUGIN_REF, true);
    const dir = join(home, "plugins", INDEX_PLUGIN);
    chmodSync(dir, 0o555);
    try {
      const result = step(recorder().run);
      expect(result).toMatchObject({ state: "failed", failed: "sidecar" });
      expect(sidecarLines(result.lines)).toEqual(["  warning: index-network plugin: not enabled, sidecar.py env not allowlisted (write failed)"]);
      expect(readdirSync(dir).sort()).toEqual(["plugin.yaml", "sidecar.py"]);
    } finally {
      chmodSync(dir, 0o755);
    }
    expect(readSidecar()).toBe(SIDECAR_AT_REF);
    expect(plugins().enabled).toEqual(["av-events", "index-links"]);
  });

  test("OFF and withheld never read or patch sidecar.py", () => {
    for (const [arm, gate] of [["off", true], ["on", false]] as const) {
      config(ENABLED);
      installedAt(INDEX_PLUGIN_REF, true);
      writeFileSync(sidecarPath(home), SIDECAR_HEAD + SIDECAR_TAIL);
      process.env[MORALMOD_ARM_ENV] = arm;
      const result = step(recorder().run, ARGV, gate);
      expect([arm, result.failed]).toEqual([arm, arm === "off" ? null : "gate"]);
      expect(readSidecar()).toBe(SIDECAR_HEAD + SIDECAR_TAIL);
      expect(sidecarLines(result.lines)).toEqual([]);
    }
  });

  test("patchSidecarSource: at REF patched once; patched is a no-op; the V1 block is brought to the current one; nothing else is accepted", () => {
    expect(patchSidecarSource(SIDECAR_AT_REF)).toEqual({ source: PATCHED_AT_REF, changed: true });
    expect(patchSidecarSource(PATCHED_AT_REF)).toEqual({ source: PATCHED_AT_REF, changed: false });
    // V1 was only ever written into files of earlier pins, which had no BUN_OPTIONS of their own; at REF
    // upstream's negotiator_child_env() names BUN_OPTIONS, so a V1 block in a REF file is refused.
    expect(patchSidecarSource(V1_AT_PREVIOUS)).toEqual({ source: PATCHED_AT_PREVIOUS, changed: true });
    expect(patchSidecarSource(SIDECAR_HEAD + SIDECAR_PATCHED_V1 + SIDECAR_TAIL)).toEqual({ reason: "a partial or altered patch" });
    for (const [, body, reason] of BROKEN) if (body !== null) expect(patchSidecarSource(body)).toEqual({ reason });
  });

  test("the run-time pin guard: a pin taken at another ref, or whose sha256 is not the anchor's, refuses even a file at REF", () => {
    expect(checkAnchorPin(SIDECAR_ANCHOR_PIN, INDEX_PLUGIN_REF, SIDECAR_ANCHOR)).toBeNull();
    expect(checkAnchorPin(SIDECAR_ANCHOR_PIN, OTHER_REF, SIDECAR_ANCHOR)).toBe("the anchor was not re-taken at INDEX_PLUGIN_REF");
    expect(checkAnchorPin(SIDECAR_ANCHOR_PIN, INDEX_PLUGIN_REF, SIDECAR_ANCHOR.replace("env()", "env( )"))).toBe("the anchor is not the pinned one");
    expect(SIDECAR_ANCHOR.replace("env()", "env( )")).not.toBe(SIDECAR_ANCHOR);
    // Through patchSidecarSource itself, so the guard cannot be dropped from it unnoticed.
    expect(patchSidecarSource(SIDECAR_AT_REF, { ref: OTHER_REF, sha256: SIDECAR_ANCHOR_PIN.sha256 })).toEqual({ reason: "the anchor was not re-taken at INDEX_PLUGIN_REF" });
    expect(patchSidecarSource(SIDECAR_AT_REF, { ref: INDEX_PLUGIN_REF, sha256: "0".repeat(64) })).toEqual({ reason: "the anchor is not the pinned one" });
    expect(patchSidecarSource(PATCHED_AT_REF, { ref: OTHER_REF, sha256: SIDECAR_ANCHOR_PIN.sha256 })).toEqual({ reason: "the anchor was not re-taken at INDEX_PLUGIN_REF" });
  });

  test("V1 → current: a sidecar.py the first A3 patch (d1395502) wrote gains the Bun line in place (mode kept), stays enabled; a second run writes nothing", () => {
    // d1395502's block, byte for byte: the allowlist with no BUN_OPTIONS line.
    expect(SIDECAR_PATCHED_V1).toBe(
      "            # agentvillage OV-249 A3: env allowlist (installer patch: no gateway secret reaches the child)\n" +
        '            child_env = {name: os.environ[name] for name in ("PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "TZ") if name in os.environ}\n',
    );
    expect(SIDECAR_PATCHED.startsWith(SIDECAR_PATCHED_V1)).toBe(false);
    expect(SIDECAR_PATCHED).toContain('            child_env["BUN_OPTIONS"] = "--no-env-file"\n');
    config(ENABLED);
    installedAt(INDEX_PLUGIN_REF, true);
    // A file of an earlier pin (V1 never met a REF file), with the record at REF so no Hermes call runs.
    writeFileSync(sidecarPath(home), V1_AT_PREVIOUS);
    chmodSync(sidecarPath(home), 0o640);
    const ino = statSync(sidecarPath(home)).ino;
    const result = step(recorder().run);
    expect(result).toMatchObject({ state: "pinned", failed: null });
    expect(readSidecar()).toBe(PATCHED_AT_PREVIOUS);
    expect(statSync(sidecarPath(home)).ino).not.toBe(ino);
    expect(statSync(sidecarPath(home)).mode & 0o7777).toBe(0o640);
    expect(sidecarLines(result.lines)).toEqual([`→ index-network plugin: sidecar.py env allowlisted (${sidecarPath(home)})`]);
    expect(plugins().enabled).toEqual(["av-events", INDEX_PLUGIN]);
    const after = statSync(sidecarPath(home)).ino;
    const again = step(recorder().run);
    expect(again).toMatchObject({ state: "pinned", failed: null });
    expect(statSync(sidecarPath(home)).ino).toBe(after);
    expect(sidecarLines(again.lines)).toEqual([]);
  });

  test("a symlinked sidecar.py: not a regular file, fail closed, the link and its target untouched", () => {
    config(ENABLED);
    installedAt(INDEX_PLUGIN_REF, true);
    const target = join(home, "elsewhere.py");
    writeFileSync(target, SIDECAR_AT_REF);
    rmSync(sidecarPath(home));
    symlinkSync(target, sidecarPath(home));
    const result = step(recorder().run);
    expect(result).toMatchObject({ state: "failed", failed: "sidecar" });
    expect(sidecarLines(result.lines)).toEqual([
      "  warning: index-network plugin: not enabled, sidecar.py env not allowlisted (not a regular file); removed from plugins.enabled",
    ]);
    expect(lstatSync(sidecarPath(home)).isSymbolicLink()).toBe(true);
    expect(readlinkSync(sidecarPath(home))).toBe(target);
    expect(readFileSync(target, "utf8")).toBe(SIDECAR_AT_REF);
    expect(plugins().enabled).toEqual(["av-events"]);
  });

  test("refute N1: a symlink planted at the temp path is refused (exclusive create), never written through; fail closed, the link left", () => {
    config(ENABLED);
    installedAt(INDEX_PLUGIN_REF, true);
    const outside = join(home, "outside.txt");
    writeFileSync(outside, "outside\n");
    const tmp = `${sidecarPath(home)}.av-${process.pid}.tmp`;
    symlinkSync(outside, tmp);
    const result = step(recorder().run);
    expect(result).toMatchObject({ state: "failed", failed: "sidecar" });
    expect(sidecarLines(result.lines)).toEqual([
      "  warning: index-network plugin: not enabled, sidecar.py env not allowlisted (write failed); removed from plugins.enabled",
    ]);
    expect(readFileSync(outside, "utf8")).toBe("outside\n");
    expect(lstatSync(sidecarPath(home)).isFile()).toBe(true);
    expect(readSidecar()).toBe(SIDECAR_AT_REF);
    expect(lstatSync(tmp).isSymbolicLink()).toBe(true);
    expect(plugins().enabled).toEqual(["av-events"]);
  });

  test("refute N1: a directory planted at the temp path: no throw, fail closed, the directory and what is in it left", () => {
    config(ENABLED);
    installedAt(INDEX_PLUGIN_REF, true);
    const tmp = `${sidecarPath(home)}.av-${process.pid}.tmp`;
    mkdirSync(tmp);
    writeFileSync(join(tmp, "keep"), "keep\n");
    const result = step(recorder().run);
    expect(result).toMatchObject({ state: "failed", failed: "sidecar" });
    expect(sidecarLines(result.lines)).toEqual([
      "  warning: index-network plugin: not enabled, sidecar.py env not allowlisted (write failed); removed from plugins.enabled",
    ]);
    expect(readFileSync(join(tmp, "keep"), "utf8")).toBe("keep\n");
    expect(readSidecar()).toBe(SIDECAR_AT_REF);
    expect(plugins().enabled).toEqual(["av-events"]);
  });

  test("the re-read check: a read-back that differs, or fails, is a reason (the plugin is not enabled)", () => {
    installedAt(INDEX_PLUGIN_REF, true);
    expect(patchInstalledSidecar(home, () => SIDECAR_AT_REF)).toEqual({ reason: "re-read differs" });
    writeFileSync(sidecarPath(home), SIDECAR_AT_REF);
    expect(
      patchInstalledSidecar(home, () => {
        throw new Error("EIO");
      }),
    ).toEqual({ reason: "re-read failed" });
    writeFileSync(sidecarPath(home), SIDECAR_AT_REF);
    expect(patchInstalledSidecar(home)).toBe("patched");
    expect(patchInstalledSidecar(home)).toBe("already");
  });

  describe("refute S2: the skipped route (--skip-index, or no Index key)", () => {
    const SKIPS: Array<[string, string[]]> = [
      ["--skip-index", [...ARGV, "--skip-index"]],
      ["no Index key", ["bun", "install.ts"]],
    ];
    for (const [label, argv] of SKIPS) {
      test(`${label}, enabled by an earlier run, sidecar.py reinstalled unpatched: patched, still enabled, skipped, no Hermes call`, () => {
        config(ENABLED);
        installedAt(INDEX_PLUGIN_REF, true);
        const { calls, run } = recorder();
        const result = step(run, argv);
        expect(result).toMatchObject({ state: "skipped", failed: null });
        expect(calls).toEqual([]);
        expect(readSidecar()).toBe(PATCHED_AT_REF);
        expect(plugins().enabled).toEqual(["av-events", INDEX_PLUGIN]);
        expect(sidecarLines(result.lines)).toEqual([`→ index-network plugin: sidecar.py env allowlisted (${sidecarPath(home)})`]);
        expect(existsSync(negotiatorPath(home))).toBe(false);
        // Already patched: nothing written, no line.
        const ino = statSync(sidecarPath(home)).ino;
        const again = step(recorder().run, argv);
        expect(again).toMatchObject({ state: "skipped", failed: null });
        expect(statSync(sidecarPath(home)).ino).toBe(ino);
        expect(sidecarLines(again.lines)).toEqual([]);
      });

      test(`${label}, enabled by an earlier run, anchor missing: dropped from plugins.enabled, the morning job removed, failed=sidecar, the file untouched`, () => {
        config(ENABLED);
        installedAt(INDEX_PLUGIN_REF, true);
        writeFileSync(sidecarPath(home), SIDECAR_HEAD + SIDECAR_TAIL);
        plantMorning();
        const { calls, run } = recorder();
        const result = step(run, argv);
        expect(result).toMatchObject({ state: "failed", failed: "sidecar" });
        expect(plugins().enabled).toEqual(["av-events"]);
        expect(calls).toEqual([["cron", "remove", "aaaaaaaaaaaa"]]);
        expect(existsSync(launcher())).toBe(false);
        expect(readSidecar()).toBe(SIDECAR_HEAD + SIDECAR_TAIL);
        expect(sidecarLines(result.lines)).toEqual([
          "  warning: index-network plugin: not enabled, sidecar.py env not allowlisted (anchor missing); removed from plugins.enabled",
        ]);
        expect(existsSync(negotiatorPath(home))).toBe(false);
      });

      test(`${label}, not enabled: sidecar.py not read or written (bytes, inode, mtime), config.yaml not rewritten, no Hermes call`, () => {
        config(BASE);
        installedAt(INDEX_PLUGIN_REF, true);
        const before = statSync(sidecarPath(home));
        const cfg = configText();
        const { calls, run } = recorder();
        const result = step(run, argv);
        expect(result).toMatchObject({ state: "skipped", failed: null });
        expect(calls).toEqual([]);
        expect(readSidecar()).toBe(SIDECAR_AT_REF);
        const after = statSync(sidecarPath(home));
        expect([after.ino, after.mtimeMs]).toEqual([before.ino, before.mtimeMs]);
        expect(configText()).toBe(cfg);
        expect(sidecarLines(result.lines)).toEqual([]);
      });
    }
  });

  test("the patched file is valid Python (ast.parse)", () => {
    config(BASE);
    installedAt(INDEX_PLUGIN_REF, true);
    step(recorder().run);
    const parse = Bun.spawnSync([python(), "-I", "-c", "import ast,sys; ast.parse(open(sys.argv[1]).read())", sidecarPath(home)], { stderr: "pipe" });
    expect(parse.stderr.toString()).toBe("");
    expect(parse.exitCode).toBe(0);
  });

  test("behaviour: the patched env builder hands the child no secret name (TELEGRAM_BOT_TOKEN, a model key, INDEX_SESSION_TOKEN) whatever INDEX_NEGOTIATOR_ENV_PASSTHROUGH lists, keeps AV_MORALMOD_ARM, and sets BUN_OPTIONS=--no-env-file (Bun loads no .env* from the gateway's cwd); the unpatched one leaks what the passthrough lists (refute S1)", () => {
    config(BASE);
    installedAt(INDEX_PLUGIN_REF, true);
    const unpatched = join(home, "unpatched_sidecar.py");
    writeFileSync(unpatched, SIDECAR_AT_REF);
    step(recorder().run);
    const gateway = {
      PATH: "/usr/bin:/bin",
      HOME: "/home/hermes",
      LANG: "C.UTF-8",
      TZ: "Asia/Kolkata",
      AV_MORALMOD_ARM: "on",
      TELEGRAM_BOT_TOKEN: "x",
      OPENROUTER_API_KEY: "x",
      INDEX_SESSION_TOKEN: "x",
      AV_APPROVAL_TOKEN_FILE: "/run/x",
      // refute S1: upstream widens its list by this gateway-env knob; the patched file never reads it.
      INDEX_NEGOTIATOR_ENV_PASSTHROUGH: "TELEGRAM_BOT_TOKEN,OPENROUTER_API_KEY,INDEX_SESSION_TOKEN",
      // The gateway's own Bun options (an env file, say) are not what the child gets.
      BUN_OPTIONS: "--env-file=/home/hermes/.hermes/.env",
    };
    // Control: at REF the passthrough leak is real, so the check below can see it.
    const leaked = Object.keys(childEnv(unpatched, gateway));
    expect(leaked).toContain("TELEGRAM_BOT_TOKEN");
    expect(leaked).toContain("OPENROUTER_API_KEY");
    expect(leaked).not.toContain("INDEX_SESSION_TOKEN");
    // And without the knob upstream's own list drops the arm, which the overlay's list keeps.
    const noKnob: Record<string, string> = { ...gateway };
    delete noKnob.INDEX_NEGOTIATOR_ENV_PASSTHROUGH;
    expect(Object.keys(childEnv(unpatched, noKnob))).not.toContain("AV_MORALMOD_ARM");
    const env = childEnv(sidecarPath(home), gateway);
    const names = Object.keys(env).sort();
    expect(names).not.toContain("TELEGRAM_BOT_TOKEN");
    expect(names).not.toContain("OPENROUTER_API_KEY");
    expect(names).not.toContain("AV_APPROVAL_TOKEN_FILE");
    expect(names).not.toContain("INDEX_SESSION_TOKEN");
    expect(names).not.toContain("INDEX_NEGOTIATOR_ENV_PASSTHROUGH");
    expect(names).toEqual([...INDEX_CHILD_NAMES, "AV_MORALMOD_ARM", "BUN_OPTIONS", "HOME", "LANG", "PATH", "TZ"].sort());
    expect(Object.keys(childEnv(sidecarPath(home), noKnob)).sort()).toEqual(names);
    expect(env.BUN_OPTIONS).toBe("--no-env-file");
    expect(SIDECAR_BUN_OPTIONS).toBe("--no-env-file");
    // A gateway with no BUN_OPTIONS at all: the child still gets it.
    const bare: Record<string, string> = { ...gateway };
    delete bare.BUN_OPTIONS;
    expect(childEnv(sidecarPath(home), bare).BUN_OPTIONS).toBe("--no-env-file");
  });

  test("the line and the status field carry the word", () => {
    expect(indexPluginFailedLine("sidecar")).toBe("agentvillage-install: index_plugin_failed=sidecar");
    writeInstallStatus(home, []);
    expect(recordIndexPluginStatus(home, "sidecar")).toBe(true);
    expect(JSON.parse(readFileSync(installStatusPath(home), "utf8")).index_plugin_failed).toBe("sidecar");
  });
});

describe("writes and failures", () => {
  test("config.yaml goes through writeConfig: YAML 1.1 words stay quoted, the hooks block is untouched", () => {
    process.env[MORALMOD_ARM_ENV] = "on";
    const hooks = { pre_tool_call: [{ matcher: "terminal", command: "/x/shim" }] };
    config(YAML.stringify({ hooks, display: { platforms: { telegram: { tool_progress: "off" } } }, plugins: { enabled: ["av-events"] } }).replace("tool_progress: off", 'tool_progress: "off"'));
    step(recorder().run);
    expect(configText()).toContain('tool_progress: "off"');
    expect(YAML.parse(configText()).hooks).toEqual(hooks);
    process.env[MORALMOD_ARM_ENV] = "off";
    step(recorder().run);
    expect(configText()).toContain('tool_progress: "off"');
    expect(YAML.parse(configText()).hooks).toEqual(hooks);
  });

  test("Hermes fails on a fresh box: failed=hermes, the seed is still written, not enabled (nothing to load)", () => {
    process.env[MORALMOD_ARM_ENV] = "on";
    config(BASE);
    const { calls, run } = recorder(true);
    const result = step(run);
    expect(calls).toEqual([FRESH]);
    expect(result).toMatchObject({ state: "failed", failed: "hermes" });
    expect(readFileSync(negotiatorPath(home), "utf8")).toBe(NEGOTIATOR_SEED);
    expect(plugins().enabled).toEqual(["av-events", "index-links"]);
  });

  test("Hermes fails moving an older tree to REF: failed=hermes, the tree Hermes kept stays enabled", () => {
    process.env[MORALMOD_ARM_ENV] = "on";
    installedAt(OTHER_REF, true);
    const { calls, run } = recorder(true);
    expect(step(run)).toMatchObject({ state: "failed", failed: "hermes" });
    expect(calls).toEqual([FORCED]);
    expect(plugins().enabled).toEqual([INDEX_PLUGIN]);
  });

  test("refute N1: a failed or timed-out install removes the temporary clones it left; another plugin's, Hermes's metadata files and other names stay", () => {
    process.env[MORALMOD_ARM_ENV] = "on";
    const plugins_ = join(home, "plugins");
    const clone = (name: string, manifest?: string) => {
      mkdirSync(join(plugins_, name, "plugin"), { recursive: true });
      if (manifest) writeFileSync(join(plugins_, name, "plugin", "plugin.yaml"), `name: ${manifest}\n`);
    };
    clone(".install-zzzz9999", "other-plugin"); // another install's, there before the call
    writeFileSync(join(plugins_, ".install-metadata.json"), "{}\n");
    writeFileSync(join(plugins_, ".install-metadata.json.lock"), "");
    const calls: string[][] = [];
    const killed = (args: string[]) => {
      calls.push(args);
      clone(".install-abcd_123", INDEX_PLUGIN); // killed after checkout
      clone(".install-efgh5678"); // killed mid-clone
      const err = new Error("hermes-timeout");
      err.name = "HermesTimeout";
      throw err;
    };
    expect(step(killed)).toMatchObject({ state: "failed", failed: "hermes" });
    expect(calls).toEqual([FRESH]);
    const left = readdirSync(plugins_).sort();
    expect(left).toEqual([".install-metadata.json", ".install-metadata.json.lock", ".install-zzzz9999"]);
  });

  test("refute N1: an index-network clone a killed earlier run left is removed on an ON roll, with no Hermes call when pinned; a name off Hermes's pattern stays", () => {
    process.env[MORALMOD_ARM_ENV] = "on";
    installedAt(INDEX_PLUGIN_REF, true);
    for (const name of [".install-old_0001", ".install-toolongname1"]) {
      mkdirSync(join(home, "plugins", name, "plugin"), { recursive: true });
      writeFileSync(join(home, "plugins", name, "plugin", "plugin.yaml"), `name: ${INDEX_PLUGIN}\n`);
    }
    const { calls, run } = recorder();
    expect(step(run).state).toBe("pinned");
    expect(calls).toEqual([]);
    expect(existsSync(join(home, "plugins", ".install-old_0001"))).toBe(false);
    expect(existsSync(join(home, "plugins", ".install-toolongname1"))).toBe(true);
  });

  test("an unreadable config.yaml: failed=config and no Hermes call, ON or OFF", () => {
    config("plugins: [unclosed\n");
    process.env[MORALMOD_ARM_ENV] = "on";
    const on = recorder();
    expect(step(on.run)).toMatchObject({ failed: "config" });
    process.env[MORALMOD_ARM_ENV] = "off";
    const off = recorder();
    expect(step(off.run)).toMatchObject({ failed: "config" });
    expect([...on.calls, ...off.calls]).toEqual([]);
  });

  test("the status file gains index_plugin_failed (null when clean), keeps cron_failed, 0600; a missing file is left alone; the line is fixed", () => {
    expect(recordIndexPluginStatus(home, "hermes")).toBe(false);
    expect(existsSync(installStatusPath(home))).toBe(false);
    const at = new Date("2026-10-10T00:00:00Z");
    writeInstallStatus(home, ["Edge — morning brief"], at);
    expect(recordIndexPluginStatus(home, "hermes")).toBe(true);
    expect(JSON.parse(readFileSync(installStatusPath(home), "utf8"))).toEqual({
      version: 1, at: at.toISOString(), cron_failed: ["Edge — morning brief"], index_plugin_failed: "hermes",
    });
    expect(statSync(installStatusPath(home)).mode & 0o777).toBe(0o600);
    writeInstallStatus(home, [], at);
    expect(recordIndexPluginStatus(home, null)).toBe(true);
    expect(JSON.parse(readFileSync(installStatusPath(home), "utf8")).index_plugin_failed).toBeNull();
    expect(indexPluginFailedLine("hermes")).toBe("agentvillage-install: index_plugin_failed=hermes");
  });
});

describe("the tool surface at INDEX_PLUGIN_REF", () => {
  // provides_tools in plugin.yaml at INDEX_PLUGIN_REF, copied by hand
  // (`gh api repos/indexnetwork/hermes-plugin/contents/plugin.yaml?ref=<REF>`).
  // A pin bump re-copies it, re-sorts each name into READ or WRITE, and moves PINNED_AT.
  const PINNED_AT = "04d833b840541fedabe78cbdad306c18853d784a";
  const PROVIDES_TOOLS = [
    "index_read_intents",
    "index_research_profile",
    "index_create_intent",
    "index_update_intent",
    "index_add_intent_to_network",
    "index_list_intent_networks",
    "index_read_networks",
    "index_read_network_memberships",
    "index_update_network",
    "index_create_network",
    "index_join_network",
    "index_list_opportunities",
    "index_update_opportunity",
    "index_read_docs",
    "index_agent_me",
    "index_open_app",
  ];
  // Side effects on Index (POST/PATCH/PUT): each must be routed through the approval gate.
  const WRITE = [
    "index_create_intent",
    "index_update_intent",
    "index_add_intent_to_network",
    "index_create_network",
    "index_update_network",
    "index_join_network",
    "index_update_opportunity",
    "index_research_profile",
  ];
  // Reads, and index_open_app (opens a URL on the box: not an Index write; unrouted, as at review).
  const NOT_GATED = [
    "index_read_intents",
    "index_list_intent_networks",
    "index_read_networks",
    "index_read_network_memberships",
    "index_list_opportunities",
    "index_read_docs",
    "index_agent_me",
    "index_open_app",
  ];
  const gated = (tool: string) => APPROVAL_GATED_TOOLS.some((pattern) => new RegExp(`^(?:${pattern})$`).test(tool));

  test("the copy is of the pinned ref: bumping INDEX_PLUGIN_REF fails here until the list is re-copied", () => {
    expect(INDEX_PLUGIN_REF).toBe(PINNED_AT);
    expect(PROVIDES_TOOLS).toHaveLength(16);
  });

  test("every tool is sorted into WRITE or NOT_GATED, once", () => {
    expect([...WRITE, ...NOT_GATED].sort()).toEqual([...PROVIDES_TOOLS].sort());
  });

  // refute N5: the names register() registers at INDEX_PLUGIN_REF, in its order, copied by hand
  // (`gh api repos/indexnetwork/hermes-plugin/contents/__init__.py?ref=<REF>`, the ctx.register_tool loop).
  const REGISTERED = [
    "index_read_intents",
    "index_create_intent",
    "index_update_intent",
    "index_list_intent_networks",
    "index_add_intent_to_network",
    "index_read_networks",
    "index_read_network_memberships",
    "index_create_network",
    "index_update_network",
    "index_join_network",
    "index_list_opportunities",
    "index_update_opportunity",
    "index_research_profile",
    "index_read_docs",
    "index_agent_me",
    "index_open_app",
  ];

  test("refute N5: provides_tools is exactly what register() registers at the pin", () => {
    expect(INDEX_PLUGIN_REF).toBe(PINNED_AT);
    expect([...REGISTERED].sort()).toEqual([...PROVIDES_TOOLS].sort());
    expect(new Set(REGISTERED).size).toBe(REGISTERED.length);
  });

  test("every write tool is in APPROVAL_GATED_TOOLS", () => {
    expect(WRITE.filter((tool) => !gated(tool))).toEqual([]);
  });
});

describe("end to end: install.ts against the stand-in Hermes", () => {
  function hermes(): string {
    const bin = join(home, "hermes");
    writeFileSync(bin, `#!/usr/bin/env bash\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
    chmodSync(bin, 0o755);
    return bin;
  }
  /**
   * install.ts end to end. `verified`: under gate_verified_preload.ts, this run's approval verdict
   * reads verified (the step itself is install_approval.test.ts's). `args` replaces the Index key.
   */
  function install(env: Record<string, string>, opts: { verified?: boolean; args?: string[] } = {}): { code: number | null; out: string } {
    const preload = opts.verified ? ["--preload", join(import.meta.dir, "gate_verified_preload.ts")] : [];
    const run = Bun.spawnSync({
      cmd: ["bun", ...preload, join(REPO_ROOT, "install", "install.ts"), "--no-restart", "--skip-crons", ...(opts.args ?? ["--index-api-key", "ix_plugin_e2e"])],
      cwd: REPO_ROOT,
      env: { ...process.env, HOME: home, HERMES_HOME: home, HERMES_BIN: hermes(), AV_APPROVAL_ENABLED: "", AV_GATE_NONCE: "", ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: run.exitCode, out: run.stdout.toString() };
  }
  function pluginCalls(): string[][] {
    const path = join(home, "hermes-calls.jsonl");
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]).filter((a) => a[0] === "plugins");
  }
  const status = () => JSON.parse(readFileSync(installStatusPath(home), "utf8"));

  /** What an earlier verified roll left: index-network in plugins.enabled, the plugin's morning job and launcher. */
  function plantEnabled(): string {
    const doc = YAML.parse(configText()) ?? {};
    doc.plugins = { ...(doc.plugins ?? {}), enabled: [...(doc.plugins?.enabled ?? []), INDEX_PLUGIN] };
    writeFileSync(join(home, "config.yaml"), YAML.stringify(doc));
    const jobsPath = join(home, "cron", "jobs.json");
    const jobs = (existsSync(jobsPath) ? JSON.parse(readFileSync(jobsPath, "utf8")).jobs : []).filter((job: { id: string }) => !job.id.startsWith("e2e0"));
    jobs.push({ id: "e2e000000001", name: MORNING_JOB, script: join(home, "scripts", MORNING_LAUNCHER), no_agent: true });
    jobs.push({ id: "e2e000000002", name: "Edge — morning brief", script: "index-digest-send.py" });
    mkdirSync(join(home, "cron"), { recursive: true });
    writeFileSync(jobsPath, JSON.stringify({ jobs }));
    mkdirSync(join(home, "scripts"), { recursive: true });
    writeFileSync(join(home, "scripts", MORNING_LAUNCHER), "import runpy\n");
    rmSync(join(home, "hermes-calls.jsonl"), { force: true });
    return jobsPath;
  }
  function cronCalls(): string[][] {
    const path = join(home, "hermes-calls.jsonl");
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]).filter((a) => a[0] === "cron");
  }

  test("OV-249 (B): ON with the approval gate unset or off is withheld: no plugin install, an earlier enabled entry and the morning job removed, exit 0, the status file and one stdout line say gate", () => {
    expect(install({ [MORALMOD_ARM_ENV]: "off" }).code).toBe(0);
    for (const gate of ["", "0"]) {
      const jobsPath = plantEnabled();
      expect(plugins().enabled).toContain(INDEX_PLUGIN);
      const run = install({ [MORALMOD_ARM_ENV]: "on", AV_APPROVAL_ENABLED: gate });
      expect([gate, run.code]).toEqual([gate, 0]);
      expect([gate, pluginCalls()]).toEqual([gate, []]);
      expect([gate, cronCalls()]).toEqual([gate, [["cron", "remove", "e2e000000001"]]]);
      expect(JSON.parse(readFileSync(jobsPath, "utf8")).jobs.map((job: { id: string }) => job.id)).toEqual(["e2e000000002"]);
      expect(existsSync(join(home, "scripts", MORNING_LAUNCHER))).toBe(false);
      expect([gate, plugins().enabled.includes(INDEX_PLUGIN)]).toEqual([gate, false]);
      expect(plugins().enabled).toContain("av-events");
      expect([gate, status().index_plugin_failed]).toEqual([gate, "gate"]);
      expect(run.out.split("\n").filter((l) => l.includes("index_plugin_failed"))).toEqual(["agentvillage-install: index_plugin_failed=gate"]);
      expect(run.out).toContain("→ index-network plugin: withheld: the approval gate was not installed and live-checked on this run; removed from plugins.enabled");
      expect(run.out).toContain("✓ installed");
      expect(existsSync(negotiatorPath(home))).toBe(false);
      expect(existsSync(join(home, "plugins", INDEX_PLUGIN))).toBe(false);
      expect(existsSync(installMetadataPath(home))).toBe(false);
    }
  }, 180_000);

  test("OFF removes it from plugins.enabled and the morning job; no line, index_plugin_failed null", () => {
    expect(install({ [MORALMOD_ARM_ENV]: "off" }).code).toBe(0);
    const jobsPath = plantEnabled();
    const off = install({ [MORALMOD_ARM_ENV]: "off" });
    expect(off.code).toBe(0);
    expect(cronCalls()).toEqual([["cron", "remove", "e2e000000001"]]);
    expect(JSON.parse(readFileSync(jobsPath, "utf8")).jobs.map((job: { id: string }) => job.id)).toEqual(["e2e000000002"]);
    expect(existsSync(join(home, "scripts", MORNING_LAUNCHER))).toBe(false);
    expect(pluginCalls()).toEqual([]);
    expect(plugins().enabled).not.toContain(INDEX_PLUGIN);
    expect(plugins().enabled).toContain("av-events");
    expect(status().index_plugin_failed).toBeNull();
    expect(off.out).not.toContain("index_plugin_failed");
  }, 120_000);

  /**
   * A self-consistent release (every file matches its own release.json, which is not the pinned one)
   * and a valid 0600 resident config in `supply`, as an operator hands them over; the install env
   * naming them, and the release.json's sha256.
   */
  function supplyRelease(supply: string): { env: Record<string, string>; digest: string } {
    const release = join(supply, "release");
    mkdirSync(release, { recursive: true });
    const content: Record<string, string> = {
      "negotiator-core.js": "export const hookVersion='moralmod-lifecycle-2';",
      "negotiator-runtime.js": "export async function startResident(){return {port:1,stop(){}}}",
      "INDEX-LICENSE": "fixture MIT license",
    };
    for (const [name, value] of Object.entries(content)) writeFileSync(join(release, name), value);
    const sha = (v: string) => createHash("sha256").update(v).digest("hex");
    const manifest = JSON.stringify({
      schema: "moralmod-negotiator-release-1",
      hook_version: MORALMOD_HOOK_VERSION,
      hermes_plugin_revision: INDEX_PLUGIN_REVISION,
      bun_version: "1.4.2",
      files: Object.fromEntries(Object.entries(content).map(([name, value]) => [name, sha(value)])),
    });
    writeFileSync(join(release, "release.json"), manifest);
    const resident = join(supply, "resident.json");
    writeFileSync(
      resident,
      JSON.stringify({
        DECISION_SERVICE_URL: "http://127.0.0.1:1",
        DECISION_EXPERIMENT_ID: "00000000-0000-4000-8000-000000000000",
        DECISION_INPUT_KIND: "synthetic",
        DECISION_RUNTIME_REVISION: "release-1",
        VILLAGE_CONTROL_PLANE_URL: "http://127.0.0.1:2",
        VILLAGE_SUBJECT_REF: "mm_" + "a".repeat(32),
        VILLAGE_INSTALLATION_CREDENTIAL: "r".repeat(32),
      }),
      { mode: 0o600 },
    );
    return { env: { MORALMOD_RELEASE_DIR: release, MORALMOD_RESIDENT_CONFIG: resident }, digest: sha(manifest) };
  }
  const loaderPath = () => join(home, "plugins", INDEX_PLUGIN, "runtime", "dist", "negotiator.js");
  const MANAGED_SEED = "// Managed MoralMod lifecycle 2; see index/moralmod/active.json.\n";
  /**
   * What an earlier managed ON run left (a #249 box): the plugin tree at REF with the loader for
   * `digest`'s release in negotiator.js and the managed morning.py, active.json naming it, the
   * managed seed. With `plantEnabled`, the plugin listed and its morning job.
   */
  function plantManaged(digest: string): string[] {
    const plugin = join(home, "plugins", INDEX_PLUGIN);
    mkdirSync(join(plugin, "runtime", "dist"), { recursive: true });
    writeFileSync(join(plugin, "plugin.yaml"), `name: ${INDEX_PLUGIN}\n`);
    writeFileSync(join(plugin, "morning.py"), 'SCHEDULE = "*/5 * * * *"\n');
    writeFileSync(installMetadataPath(home), JSON.stringify({ [INDEX_PLUGIN]: { pinned: true, revision: INDEX_PLUGIN_REF } }));
    writeFileSync(loaderPath(), managedLoaderSource(home, join(home, "index", "moralmod", digest)));
    mkdirSync(join(home, "index", "moralmod"), { recursive: true });
    writeFileSync(join(home, "index", "moralmod", "active.json"), JSON.stringify({ release_digest: digest }) + "\n");
    writeFileSync(negotiatorPath(home), MANAGED_SEED);
    return [join(plugin, "plugin.yaml"), join(plugin, "morning.py"), join(home, "index", "moralmod", "active.json"), negotiatorPath(home)];
  }
  const bytes = (paths: string[]) => paths.map((p) => [p, existsSync(p) ? readFileSync(p, "utf8") : null]);

  test("the control for the MoralMod cases below: under gate_verified_preload.ts, ON reaches the plugin install (no gate withhold)", () => {
    const run = install({ [MORALMOD_ARM_ENV]: "on" }, { verified: true });
    expect(run.code).toBe(0);
    expect(pluginCalls()).toEqual([FRESH]);
    expect(status().index_plugin_failed).not.toBe("gate");
    expect(run.out).not.toContain("withheld: the approval gate");
  }, 120_000);

  test("OV-249 post-hoc M1, the exact state (ov#277 refute S3): gate verified, MORALMOD_RELEASE_DIR and MORALMOD_RESIDENT_CONFIG in the install env, active.json and the managed loader on disk, the plugin listed, arm off or unset: OFF, no plugin call, dropped from plugins.enabled, the morning job removed, the managed loader, the marker and active.json removed (ov#284 refute M1), no release installed, the status file notes moralmod_arm_not_on", () => {
    const supply = mkdtempSync(join(tmpdir(), "av-mm-e2e-"));
    try {
      const { env: moralmod, digest } = supplyRelease(supply);
      expect(install({ [MORALMOD_ARM_ENV]: "off" }).code).toBe(0);
      for (const arm of ["off", ""]) {
        const jobsPath = plantEnabled();
        const [yaml, morning, active, hook] = plantManaged(digest);
        const kept = [yaml!, morning!];
        const before = bytes(kept);
        expect(plugins().enabled).toContain(INDEX_PLUGIN);
        const run = install({ [MORALMOD_ARM_ENV]: arm, ...moralmod }, { verified: true });
        expect([arm, run.code]).toEqual([arm, 0]);
        expect([arm, pluginCalls()]).toEqual([arm, []]);
        expect([arm, cronCalls()]).toEqual([arm, [["cron", "remove", "e2e000000001"]]]);
        expect(JSON.parse(readFileSync(jobsPath, "utf8")).jobs.map((job: { id: string }) => job.id)).toEqual(["e2e000000002"]);
        expect([arm, plugins().enabled.includes(INDEX_PLUGIN)]).toEqual([arm, false]);
        expect([arm, status().index_plugin_failed, status().index_plugin_note]).toEqual([arm, null, "moralmod_arm_not_on"]);
        expect(run.out).toContain("MoralMod release or resident config present, not activated: the managed negotiator runs only for ON; managed loader removed; MoralMod files cleaned up: index/negotiator.ts, active.json; removed from plugins.enabled");
        expect(run.out).not.toContain("index_plugin_failed");
        // The managed loader is not used: gone from the plugin's negotiator.js.
        expect([arm, existsSync(loaderPath())]).toEqual([arm, false]);
        // Nothing MoralMod written, and nothing managed left: no release, no active.json, no marker.
        expect(readdirSync(join(home, "index", "moralmod"))).toEqual([]);
        expect([arm, existsSync(active!), existsSync(hook!)]).toEqual([arm, false, false]);
        // A morning.py that is not the managed rewrite of the pinned file, and plugin.yaml, as they were.
        expect(bytes(kept)).toEqual(before);
      }
      // Without MoralMod files the note is absent.
      rmSync(join(home, "index", "moralmod"), { recursive: true, force: true });
      install({ [MORALMOD_ARM_ENV]: "off" }, { verified: true });
      expect("index_plugin_note" in status()).toBe(false);
    } finally {
      rmSync(supply, { recursive: true, force: true });
    }
  }, 180_000);

  test("ov#277 refute S1, probe P3 end to end: arm ON, gate verified, sentinel pin, MORALMOD_* at an unpinned bundle, the loader and active.json for release deadbeef on disk, --skip-index or no Index key: release_unpinned in the status file and the one line, dropped from plugins.enabled, the morning job removed, the loader and the marker taken out (ov#284 refute M2), no plugin call", () => {
    const supply = mkdtempSync(join(tmpdir(), "av-mm-e2e-"));
    try {
      const { env: moralmod } = supplyRelease(supply);
      expect(install({ [MORALMOD_ARM_ENV]: "off" }).code).toBe(0);
      for (const args of [["--skip-index"], []]) {
        const label = args.join(" ") || "no Index key";
        const jobsPath = plantEnabled();
        const [yaml, morning, active, hook] = plantManaged("deadbeef");
        const kept = [yaml!, morning!, active!];
        const before = bytes(kept);
        const run = install({ [MORALMOD_ARM_ENV]: "on", ...moralmod }, { verified: true, args });
        expect([label, run.code]).toEqual([label, 0]);
        expect([label, pluginCalls()]).toEqual([label, []]);
        expect([label, cronCalls()]).toEqual([label, [["cron", "remove", "e2e000000001"]]]);
        expect(JSON.parse(readFileSync(jobsPath, "utf8")).jobs.map((job: { id: string }) => job.id)).toEqual(["e2e000000002"]);
        expect([label, plugins().enabled.includes(INDEX_PLUGIN)]).toEqual([label, false]);
        expect([label, status().index_plugin_failed]).toEqual([label, "release_unpinned"]);
        expect(run.out.split("\n").filter((l) => l.includes("index_plugin_failed"))).toEqual(["agentvillage-install: index_plugin_failed=release_unpinned"]);
        expect([label, existsSync(loaderPath()), existsSync(hook!)]).toEqual([label, false, false]);
        expect(readdirSync(join(home, "index", "moralmod"))).toEqual(["active.json"]);
        expect(bytes(kept)).toEqual(before);
      }
    } finally {
      rmSync(supply, { recursive: true, force: true });
    }
  }, 180_000);
});
