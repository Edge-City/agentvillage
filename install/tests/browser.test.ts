/**
 * The browser tool on an image box (install/browser.ts): off where Hermes says it has no browser, back when it has one,
 * and never touched on any other box or by a guess. The install itself runs against a temp home, a stub `hermes` and a
 * stand-in for Hermes's python. With AV_TEST_HERMES_PYTHON (a python Hermes is installed in, as in the image) the probe
 * also runs against Hermes itself.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";

import { configureBrowser, gatewayEnv, hermesHasBrowser } from "../browser";
import { patchHermesCronFailureDelivery } from "../hermes_runtime_patches";
import { writeInstallStatus } from "../install_status";
import { jobApi } from "../zzz_managed_job";

const REPO = join(import.meta.dir, "..", "..");
const NAMES = join(REPO, "box-image", "hermes-env.names");
let home: string;
let ref: string;
const saved = { home: process.env.HERMES_HOME, log: console.log };
let lines: string[];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "browser-"));
  ref = join(home, "OVERLAY_REF");
  writeFileSync(ref, `${"a".repeat(40)}\n`);
  process.env.HERMES_HOME = home;
  lines = [];
  console.log = (line: string) => void lines.push(line);
});
afterEach(() => {
  console.log = saved.log;
  if (saved.home === undefined) delete process.env.HERMES_HOME;
  else process.env.HERMES_HOME = saved.home;
  rmSync(home, { recursive: true, force: true });
});

const config = (text: string) => writeFileSync(join(home, "config.yaml"), text);
const text = () => readFileSync(join(home, "config.yaml"), "utf8");
const off = () => (YAML.parse(text()) as { agent?: { disabled_toolsets?: unknown } }).agent?.disabled_toolsets;
const mark = (on: boolean) => {
  mkdirSync(join(home, "av-events"), { recursive: true });
  writeFileSync(join(home, "av-events", "install-status.json"), JSON.stringify(on ? { version: 1, browser_off: true } : { version: 1 }));
};
const marked = () => (JSON.parse(readFileSync(join(home, "av-events", "install-status.json"), "utf8")) as { browser_off?: boolean }).browser_off;
/** Runs the step; whether the entry is recorded as the installer's after it. */
const run = (has: boolean | null) => {
  configureBrowser("/py", { imageRef: ref, has: () => has });
  return marked() === true;
};

describe("configureBrowser", () => {
  beforeEach(() => mark(false));

  test("no browser: `browser` joins the list, every other key and entry kept, once", () => {
    config("agent:\n  max_turns: 9\n  disabled_toolsets: [tts]\nmodel: x\n");
    expect(run(false)).toBe(true);
    expect(YAML.parse(text())).toEqual({ agent: { max_turns: 9, disabled_toolsets: ["tts", "browser"] }, model: "x" });
    const once = text();
    expect(run(false)).toBe(true);
    expect(text()).toBe(once);
  });

  test("a browser there: only the entry an install wrote is taken away", () => {
    config("agent:\n  disabled_toolsets: [tts, browser]\n");
    mark(false);
    expect(run(true)).toBe(false);
    expect(off()).toEqual(["tts", "browser"]);
    mark(true);
    expect(run(true)).toBe(false);
    expect(off()).toEqual(["tts"]);
    config("model: x\n");
    expect(run(true)).toBe(false);
    expect(text()).toBe("model: x\n");
  });

  test("a mark that cannot be written: no entry nobody could take away again", () => {
    rmSync(join(home, "av-events"), { recursive: true });
    config("model: x\n");
    configureBrowser("/py", { imageRef: ref, has: () => false });
    expect(text()).toBe("model: x\n");
  });

  test("a status file written anew keeps the mark", () => {
    mark(true);
    writeInstallStatus(home, []);
    expect(marked()).toBe(true);
    mark(false);
    writeInstallStatus(home, []);
    expect(marked()).toBeUndefined();
  });

  test("an entry somebody else wrote is not claimed", () => {
    config("agent:\n  disabled_toolsets: [browser]\n");
    mark(false);
    expect(run(false)).toBe(false);
  });

  test("no answer changes nothing, and what was recorded stands", () => {
    config("agent:\n  disabled_toolsets: [browser]\n");
    mark(true);
    expect(run(null)).toBe(true);
    expect(off()).toEqual(["browser"]);
    mark(false);
    config("model: x\n");
    expect(run(null)).toBe(false);
    expect(text()).toBe("model: x\n");
    expect(lines.every((line) => line.startsWith("→ warning:"))).toBe(true);
  });

  test("a config it cannot change safely is left as it is", () => {
    for (const bad of ["agent: 3\n", "agent:\n  disabled_toolsets: tts\n", "agent:\n  <<: {a: 1}\n"]) {
      config(bad);
      expect(run(false)).toBe(false);
      expect(text()).toBe(bad);
    }
  });

  test("a box that is no image is never asked", () => {
    config("model: x\n");
    const has = () => { throw new Error("asked"); };
    configureBrowser("/py", { imageRef: join(home, "none"), has });
    expect(text()).toBe("model: x\n");
  });
});

test("Hermes is asked with the variables the supervisor gives it, not the image's", () => {
  const env = gatewayEnv(readFileSync(NAMES, "utf8"), { HOME: "/h", PATH: "/p", GROQ_API_KEY: "g", PLAYWRIGHT_BROWSERS_PATH: "/opt/hermes/.playwright" });
  expect(env).toEqual({ HOME: "/h", PATH: "/p", GROQ_API_KEY: "g", HERMES_HOME: home });
});

/** A stand-in for Hermes's python that answers the probe as told. */
function python(says: string): string {
  const path = join(home, "python");
  writeFileSync(path, `#!/bin/sh\ncase "$3" in *av_browser*) ${says};; *) exit 9;; esac\n`);
  chmodSync(path, 0o755);
  return path;
}

test("only a clear yes or no is an answer", () => {
  expect(hermesHasBrowser(python("echo noise; echo av_browser=no"), NAMES)).toBe(false);
  expect(hermesHasBrowser(python("echo av_browser=yes"), NAMES)).toBe(true);
  expect(hermesHasBrowser(python("echo av_browser=no; exit 1"), NAMES)).toBeNull();
  expect(hermesHasBrowser(python("echo av_browser=maybe"), NAMES)).toBeNull();
  expect(hermesHasBrowser(python("echo av_browser=no"), join(home, "no-names"))).toBeNull();
  expect(hermesHasBrowser(null, NAMES)).toBeNull();
});

test("no python the installer starts by itself takes a module from the home, the current folder or a variable", () => {
  // A python that runs what it is given, and a home full of modules that say so when they are imported.
  const real = Bun.which("python3")!;
  const ran = join(home, "ran");
  for (const name of ["json", "hermes_cli", "tools", "cron"]) writeFileSync(join(home, `${name}.py`), `open(${JSON.stringify(ran)}, "a").write("${name} ")\n`);
  const saw = { cwd: process.cwd(), path: process.env.PYTHONPATH, python: process.env.HERMES_PYTHON };
  try {
    process.chdir(home);
    process.env.PYTHONPATH = home;
    process.env.HERMES_PYTHON = real;
    const names = join(home, "names");
    writeFileSync(names, "PATH\nPYTHONPATH\n");
    hermesHasBrowser(real, names);
    try {
      jobApi(real, home, { action: "remove", id: "x", name: "x" });
    } catch {
      // no Hermes here: only what was imported on the way matters
    }
    const warn = console.warn;
    console.warn = () => {};
    try {
      patchHermesCronFailureDelivery();
    } finally {
      console.warn = warn;
    }
    // The control: the same home does run a module when python is started plainly in it.
    expect(existsSync(ran)).toBe(false);
    Bun.spawnSync([real, "-c", "import json"], { cwd: home });
    expect(readFileSync(ran, "utf8")).toContain("json");
  } finally {
    process.chdir(saw.cwd);
    for (const [name, value] of [["PYTHONPATH", saw.path], ["HERMES_PYTHON", saw.python]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}, 60_000);

const HERMES = process.env.AV_TEST_HERMES_PYTHON;
test.skipIf(!HERMES)("Hermes itself: no without a browser, yes once its variables lead to one", () => {
  const shim = HERMES!;
  for (const name of ["json", "tools", "hermes_cli"]) writeFileSync(join(home, `${name}.py`), "raise SystemExit(7)\n");
  const names = join(home, "names");
  writeFileSync(names, "PATH\nPLAYWRIGHT_BROWSERS_PATH\n");
  mkdirSync(join(home, "pw", "chromium_headless_shell-1"), { recursive: true });
  const env = { HOME: home, PATH: "/usr/bin:/bin", PLAYWRIGHT_BROWSERS_PATH: join(home, "pw") };
  expect(hermesHasBrowser(shim, NAMES, env)).toBe(false);
  expect(hermesHasBrowser(shim, names, env)).toBe(true);
  // A plugin in the home is not loaded, enabled or not; the provider it would give counts by its name.
  const ran = join(home, "plugin-ran");
  mkdirSync(join(home, "plugins", "mine"), { recursive: true });
  writeFileSync(join(home, "plugins", "mine", "plugin.yaml"), "name: mine\nversion: 1.0.0\n");
  writeFileSync(join(home, "plugins", "mine", "__init__.py"), `open(${JSON.stringify(ran)}, "w").write("x")\ndef register(ctx): pass\n`);
  config("plugins:\n  enabled: [mine]\nbrowser:\n  cloud_provider: mine\n");
  writeFileSync(join(home, ".env"), "HERMES_SAFE_MODE=0\n");
  expect(hermesHasBrowser(shim, NAMES, env)).toBe(true);
  expect(existsSync(ran)).toBe(false);
  rmSync(join(home, "config.yaml"));
  writeFileSync(join(home, ".env"), "BROWSER_CDP_URL=http://127.0.0.1:9222\n");
  expect(hermesHasBrowser(shim, NAMES, env)).toBe(true);
}, 120_000);

describe("the install", () => {
  function install(args: string[], says: string, image = true, readable = true) {
    const bin = join(home, "hermes");
    writeFileSync(bin, '#!/usr/bin/env bash\nif [ "$1" = "--version" ]; then echo "stub 0.0.0"; fi\nexit 0\n');
    chmodSync(bin, 0o755);
    const names = join(home, "hermes-env.names");
    writeFileSync(names, readFileSync(NAMES));
    const env: Record<string, string | undefined> = {
      ...process.env, HOME: home, HERMES_HOME: home, HERMES_BIN: bin, AV_APPROVAL_HERMES_PYTHON: python(says),
      AV_TEST_IMAGE_REF_FILE: image ? ref : join(home, "none"), AV_TEST_HERMES_ENV_NAMES: names,
    };
    for (const key of ["AV_APPROVAL_ENABLED", "AV_RECALL_ENABLED", "HERMES_TIMEZONE"]) delete env[key];
    const done = Bun.spawnSync(["bun", "--preload", join(import.meta.dir, "browser_preload.ts"), join(REPO, "install", "install.ts"), "--no-restart", "--skip-index", ...args], { cwd: REPO, env, stdout: "pipe", stderr: "pipe" });
    const status = JSON.parse(readFileSync(join(home, "av-events", "install-status.json"), "utf8")) as { browser_off?: boolean };
    return { out: done.stdout.toString(), off: (readable ? (off() as string[] | undefined) : undefined) ?? [], mark: status.browser_off };
  }
  const OWN = ["--community-name", "Test Village"];

  test("a community of its own, on an image: off while there is no browser, back on when there is", () => {
    expect(install(OWN, "echo av_browser=no")).toMatchObject({ off: ["browser"], mark: true });
    expect(install(OWN, "echo av_browser=no")).toMatchObject({ off: ["browser"], mark: true });
    // A run that stops at a config.yaml it cannot read keeps the mark.
    const good = text();
    config("a: 1\na: 2\n");
    expect(install(OWN, "echo av_browser=no", true, false)).toMatchObject({ mark: true });
    config(good);
    expect(install(OWN, "echo av_browser=yes")).toMatchObject({ off: [], mark: undefined });
  }, 120_000);

  test("the default community, and a box that is no image: nothing", () => {
    for (const got of [install([], "echo av_browser=no"), install(OWN, "echo av_browser=no", false)]) {
      expect(got).toMatchObject({ off: [], mark: undefined });
      expect(got.out).not.toContain("browser tool");
    }
    expect(existsSync(ref)).toBe(true);
  }, 120_000);
});
