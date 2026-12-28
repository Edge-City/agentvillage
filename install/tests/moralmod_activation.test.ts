/**
 * ov#282: interrupted activation recovers on retry. The actual pinned plugin checkout and synthetic
 * verified releases, with controlled failures at each of activateMoralmod's atomic replacements.
 * A retry recognizes only the exact loader generated from the verified release it is handed (or the
 * loader active.json records, or the plugin's own file); the managed marker alone never authorizes
 * customized bytes.
 */
import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { activateMoralmod, residentConfiguration, retireManagedAssets } from "../moralmod_host";
import { INDEX_PLUGIN_REVISION, installMoralmodRelease } from "../moralmod_release";
import { NEGOTIATOR_SEED, negotiatorPath } from "../install_index_plugin";

// The pinned plugin checkout, as moralmod_arm_pin.test.ts finds it (CI: AV_INDEX_PLUGIN_TEST_DIR).
const plugin = resolve(process.env.AV_INDEX_PLUGIN_TEST_DIR ?? resolve(import.meta.dir, "../../../index-hermes-plugin"));
const havePlugin =
  fs.existsSync(plugin) && Bun.spawnSync(["git", "cat-file", "-e", `${INDEX_PLUGIN_REVISION}^{commit}`], { cwd: plugin }).exitCode === 0;
const hash = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const rename = fs.renameSync;

function fixture() {
  const home = fs.mkdtempSync(join(tmpdir(), "mm-activation-"));
  try {
    fs.mkdirSync(join(home, "plugins"));
    const dest = join(home, "plugins", "index-network");
    for (const args of [["git", "clone", "--quiet", plugin, dest], ["git", "-C", dest, "checkout", "--quiet", INDEX_PLUGIN_REVISION]]) {
      if (Bun.spawnSync(args).exitCode) throw Error("Missing pinned Index plugin test checkout; set AV_INDEX_PLUGIN_TEST_DIR");
    }
    fs.mkdirSync(join(home, "index"));
    fs.writeFileSync(negotiatorPath(home), NEGOTIATOR_SEED);
    const configPath = join(home, "config.json");
    fs.writeFileSync(configPath, JSON.stringify({
      DECISION_SERVICE_URL: "http://127.0.0.1:1", DECISION_EXPERIMENT_ID: crypto.randomUUID(),
      DECISION_INPUT_KIND: "synthetic", DECISION_RUNTIME_REVISION: "test-only",
      VILLAGE_CONTROL_PLANE_URL: "http://127.0.0.1:2", VILLAGE_SUBJECT_REF: "mm_" + "a".repeat(32),
      VILLAGE_INSTALLATION_CREDENTIAL: "test-only-resident-credential".repeat(2),
    }), { mode: 0o600 });
    const config = residentConfiguration(configPath);
    // A self-consistent synthetic release, installed under its own pin (the test seam).
    const release = (version: string) => {
      const source = join(home, "source-" + version);
      fs.mkdirSync(source);
      const files = Object.fromEntries(["negotiator-core.js", "negotiator-runtime.js", "INDEX-LICENSE"].map(name => {
        const body = `Synthetic activation fixture ${version}: ${name}\n`;
        fs.writeFileSync(join(source, name), body);
        return [name, hash(body)];
      }));
      const manifest = JSON.stringify({ schema: "moralmod-negotiator-release-1", hook_version: "moralmod-lifecycle-2",
        hermes_plugin_revision: INDEX_PLUGIN_REVISION, bun_version: "1.4.2", files });
      fs.writeFileSync(join(source, "release.json"), manifest);
      return installMoralmodRelease(home, source, hash(manifest));
    };
    return { home, config, release, paths: {
      config: join(home, "index", "moralmod", "resident.json"),
      runtime: join(dest, "runtime", "dist", "negotiator.js"),
      hook: negotiatorPath(home), receipt: join(home, "index", "moralmod", "active.json"),
    } };
  } catch (error) { fs.rmSync(home, { recursive: true, force: true }); throw error; }
}

for (const phase of ["before", "after"] as const) {
  for (const target of ["config", "runtime", "hook", "receipt"] as const) {
    test.skipIf(!havePlugin)(`first activation interrupted ${phase} the ${target} replacement completes on retry`, () => {
      const f = fixture(), release = f.release("one");
      const interrupted = spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (String(to) === f.paths[target] && phase === "before") throw Error("controlled activation interruption");
        rename(from, to);
        if (String(to) === f.paths[target] && phase === "after") throw Error("controlled activation interruption");
      });
      try {
        expect(() => activateMoralmod(f.home, release, f.config)).toThrow("controlled activation interruption");
        interrupted.mockRestore();
        activateMoralmod(f.home, release, f.config);
        activateMoralmod(f.home, release, f.config);
        const receipt = JSON.parse(fs.readFileSync(f.paths.receipt, "utf8"));
        expect(receipt).toMatchObject({ installed: true, ready: false, release_digest: release.releaseDigest,
          plugin_revision: INDEX_PLUGIN_REVISION, entry_sha256: hash(fs.readFileSync(f.paths.runtime)) });
        expect(fs.statSync(f.paths.config).mode & 0o777).toBe(0o600);
        expect(JSON.parse(fs.readFileSync(f.paths.config, "utf8"))).toEqual(f.config);
      } finally { interrupted.mockRestore(); fs.rmSync(f.home, { recursive: true, force: true }); }
    });
  }
}

for (const target of ["config", "runtime", "hook", "receipt", "morning"] as const) {
  test.skipIf(!havePlugin)(`an activation whose ${target} cannot be put in place leaves no temporary file behind`, () => {
    const f = fixture(), release = f.release("one");
    const refused = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to) === (target === "morning" ? join(f.home, "plugins/index-network/morning.py") : f.paths[target])) throw Error("controlled rename refusal");
      rename(from, to);
    });
    try {
      expect(() => activateMoralmod(f.home, release, f.config)).toThrow("controlled rename refusal");
      expect(fs.readdirSync(f.home, { recursive: true }).map(String).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    } finally { refused.mockRestore(); fs.rmSync(f.home, { recursive: true, force: true }); }
  });
}

const LEFT = "resident.json.0b7a4c0e-3d8f-4c55-9a0e-2f1d6b9c7e11.tmp";

test.skipIf(!havePlugin)("an activation removes a temporary resident config an ended run left, a minute old or more, and nothing else", () => {
  const f = fixture(), release = f.release("one"), root = join(f.home, "index", "moralmod");
  try {
    const young = LEFT.replace("0b7a", "1c8b"), others = [young, "resident.json.bak", "resident.json.tmp", "notes.tmp"];
    for (const name of [LEFT, ...others]) fs.writeFileSync(join(root, name), "{}", { mode: 0o600 });
    const then = new Date(Date.now() - 61_000);
    for (const name of [LEFT, ...others.slice(1)]) fs.utimesSync(join(root, name), then, then);
    activateMoralmod(f.home, release, f.config);
    expect(fs.existsSync(join(root, LEFT))).toBe(false);
    for (const name of others) expect({ name, there: fs.existsSync(join(root, name)) }).toEqual({ name, there: true });
  } finally { fs.rmSync(f.home, { recursive: true, force: true }); }
});

test("a box without MoralMod keeps no temporary resident config either, whatever its age; a link at that name goes, its target stays", () => {
  const home = fs.mkdtempSync(join(tmpdir(), "mm-retire-")), root = join(home, "index", "moralmod");
  try {
    fs.mkdirSync(root, { recursive: true });
    const link = LEFT.replace("0b7a", "2d9c"), target = join(home, "own.txt");
    fs.writeFileSync(join(root, LEFT), "{}", { mode: 0o600 });
    fs.writeFileSync(target, "own\n");
    fs.symlinkSync(target, join(root, link));
    fs.writeFileSync(join(root, "resident.json.bak"), "own\n");
    expect(retireManagedAssets(home)).toEqual({ loader: null, cleaned: ["a temporary resident.json", "a temporary resident.json"], left: [] });
    expect(fs.readdirSync(root)).toEqual(["resident.json.bak"]);
    expect(fs.readFileSync(target, "utf8")).toBe("own\n");
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("a temporary resident config that goes away while they are looked for leaves the others to be removed", () => {
  const home = fs.mkdtempSync(join(tmpdir(), "mm-retire-")), root = join(home, "index", "moralmod");
  const names = ["0b7a", "1c8b", "2d9c"].map((start) => LEFT.replace("0b7a", start));
  const listed = fs.readdirSync;
  try {
    fs.mkdirSync(root, { recursive: true });
    for (const gone of names) {
      for (const name of names) fs.writeFileSync(join(root, name), "{}", { mode: 0o600 });
      // Listed, and gone before it is looked at.
      const spy = spyOn(fs, "readdirSync").mockImplementation(((path: fs.PathLike, ...rest: unknown[]) => {
        const found = (listed as (...args: unknown[]) => unknown)(path, ...rest);
        if (path === root) fs.rmSync(join(root, gone), { force: true });
        return found;
      }) as typeof fs.readdirSync);
      try {
        expect(retireManagedAssets(home)).toEqual({ loader: null, cleaned: ["a temporary resident.json", "a temporary resident.json"], left: [] });
      } finally { spy.mockRestore(); }
      expect(fs.readdirSync(root)).toEqual([]);
    }
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test.skipIf(!havePlugin)("an interrupted verified release upgrade recovers with the previous ownership receipt", () => {
  const f = fixture(), first = f.release("one"), next = f.release("two");
  try {
    activateMoralmod(f.home, first, f.config);
    const interrupted = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      rename(from, to);
      if (String(to) === f.paths.runtime) throw Error("controlled upgrade interruption");
    });
    try { expect(() => activateMoralmod(f.home, next, f.config)).toThrow("controlled upgrade interruption"); }
    finally { interrupted.mockRestore(); }
    expect(JSON.parse(fs.readFileSync(f.paths.receipt, "utf8")).release_digest).toBe(first.releaseDigest);
    activateMoralmod(f.home, next, f.config);
    const receipt = JSON.parse(fs.readFileSync(f.paths.receipt, "utf8"));
    expect(receipt.release_digest).toBe(next.releaseDigest);
    expect(receipt.entry_sha256).toBe(hash(fs.readFileSync(f.paths.runtime)));
  } finally { fs.rmSync(f.home, { recursive: true, force: true }); }
});

test.skipIf(!havePlugin)("the managed marker does not authorize modified loader bytes, with or without a receipt", () => {
  const f = fixture(), release = f.release("one");
  try {
    activateMoralmod(f.home, release, f.config);
    const customized = fs.readFileSync(f.paths.runtime, "utf8") + "\n// resident customization\n";
    fs.writeFileSync(f.paths.runtime, customized);
    expect(() => activateMoralmod(f.home, release, f.config)).toThrow("Managed plugin runtime was modified");
    fs.rmSync(f.paths.receipt);
    expect(() => activateMoralmod(f.home, release, f.config)).toThrow("Unowned plugin runtime was modified");
    expect(fs.readFileSync(f.paths.runtime, "utf8")).toBe(customized);
    expect(fs.existsSync(f.paths.receipt)).toBe(false);
  } finally { fs.rmSync(f.home, { recursive: true, force: true }); }
});
