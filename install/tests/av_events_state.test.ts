import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "bun:test";

import { DIGEST_CRON_SPECS } from "../install_index";
import { ZZZ_JOB_NAME } from "../zzz_job_registry";
import { removeWipeUserState, resetSteps } from "../reset";

const SEED = join(import.meta.dir, "..", "..", "plugins", "av-events", "cron_job_names.json");

test("the av-events cron job-name seed is exactly the installer's cron names", () => {
  // cron.run reports a job's name only if it is in this seed; a drift either
  // way loses a name or lets through one the installer never creates.
  const seed = JSON.parse(readFileSync(SEED, "utf8")) as { version: string; names: string[] };
  expect(seed.version).toBe("cron_job_names_v4");
  expect([...seed.names].sort()).toEqual([...DIGEST_CRON_SPECS.map((spec) => spec.name), ZZZ_JOB_NAME].sort());
  // K1: the knowledge sync is named (seed v2), so its cron.run rows count as installer jobs.
  expect(seed.names).toContain("Edge — knowledge sync");
  // DATA-430: the hourly pending alert is named (seed v3).
  expect(seed.names).toContain("Edge — pending opportunity");
  expect(seed.names).toContain(ZZZ_JOB_NAME);
});

test("reset --wipe-user removes av-events state (snapshot state included) and the memory tool's files", () => {
  const home = mkdtempSync(join(tmpdir(), "agentvillage-avstate-"));
  const state = join(home, "av-events");
  mkdirSync(join(state, "buffer"), { recursive: true });
  mkdirSync(join(home, "memories"), { recursive: true });
  writeFileSync(join(state, "hash.key"), "0".repeat(64));
  writeFileSync(join(state, "edgeos_actions.json"), "{}");
  writeFileSync(join(state, "backup.json"), "{}");
  writeFileSync(join(state, "restore.json"), '{"status":"restored"}');
  writeFileSync(join(state, "installed-overlay-ref"), `${"0".repeat(40)}\n`); // the v3 install's receipt goes too
  writeFileSync(join(home, "memories", "USER.md"), "previous user");
  writeFileSync(join(home, "memories", "MEMORY.md"), "agent memory");
  writeFileSync(join(home, "config.yaml"), "keep: true\n");

  expect(removeWipeUserState(home)).toEqual([
    state,
    join(home, "memories", "USER.md"),
    join(home, "memories", "MEMORY.md"),
  ]);
  expect(existsSync(state)).toBe(false);
  expect(existsSync(join(home, "memories", "USER.md"))).toBe(false);
  expect(existsSync(join(home, "memories", "MEMORY.md"))).toBe(false);
  expect(existsSync(join(home, "config.yaml"))).toBe(true);
  expect(removeWipeUserState(home)).toEqual([]);
});

test("reset --wipe-user removes user state only after the gateway stops", () => {
  const names = resetSteps(true).map(([name]) => name);
  expect(names.indexOf("stopGateway")).toBeGreaterThan(-1);
  expect(names.indexOf("removeWipeUserState")).toBeGreaterThan(names.indexOf("stopGateway"));
  expect(names.indexOf("removeWipeUserState")).toBeGreaterThan(names.indexOf("resetRecall"));
  expect(names[names.length - 1]).toBe("restartGateway");
});

test("a plain reset keeps user state and never stops the gateway", () => {
  const names = resetSteps(false).map(([name]) => name);
  expect(names).not.toContain("removeWipeUserState");
  expect(names).not.toContain("stopGateway");
  expect(names[names.length - 1]).toBe("restartGateway");
});

test("reset --wipe-user removes knowledge/agentvillage, keeps edge-india and knowledge-prev, and regenerates knowledge/index.md", () => {
  const home = mkdtempSync(join(tmpdir(), "agentvillage-avstate-"));
  const put = (rel: string, body: string) => {
    mkdirSync(join(home, rel, ".."), { recursive: true });
    writeFileSync(join(home, rel), body);
  };
  put("knowledge/agentvillage/note-1.md", "previous user\n");
  put("knowledge/edge-india/index.md", "# Edge India\n");
  put("knowledge-prev/edge-india/index.md", "# previous\n");
  put("knowledge/index.md", "stale\n");

  expect(removeWipeUserState(home)).toEqual([join(home, "knowledge", "agentvillage")]);
  expect(existsSync(join(home, "knowledge", "agentvillage"))).toBe(false);
  expect(existsSync(join(home, "knowledge", "edge-india", "index.md"))).toBe(true);
  expect(existsSync(join(home, "knowledge-prev", "edge-india", "index.md"))).toBe(true);
  const index = readFileSync(join(home, "knowledge", "index.md"), "utf8");
  expect(index).toContain("- edge-india: 1 file");
  expect(index).not.toContain("agentvillage");
});

test("reset --wipe-user removes a dangling symlink at knowledge/agentvillage too (refute S2)", () => {
  const home = mkdtempSync(join(tmpdir(), "agentvillage-avstate-"));
  mkdirSync(join(home, "knowledge"));
  const link = join(home, "knowledge", "agentvillage");
  symlinkSync(join(home, "gone"), link);
  expect(existsSync(link)).toBe(false); // dangling: existsSync says absent, lstat says present
  expect(removeWipeUserState(home)).toEqual([link]);
  expect(() => lstatSync(link)).toThrow();
});

/** A home with a previous user's files, and `reset.ts --wipe-user` run on it with a stand-in `hermes` on PATH (`script`: its body). */
function wipe(script: string, jobs: unknown[] | string, prepare: (home: string) => void = () => {}) {
  const home = mkdtempSync(join(tmpdir(), "agentvillage-wipe-"));
  const bin = join(home, "bin");
  for (const dir of ["bin", "cron", "memory"]) mkdirSync(join(home, dir));
  writeFileSync(join(home, "USER.md"), "previous user\n");
  writeFileSync(join(home, "MEMORY.md"), "agent memory\n");
  writeFileSync(join(home, "memory", "2026-12-01.md"), "a note\n");
  writeFileSync(join(home, "cron", "jobs.json"), typeof jobs === "string" ? jobs : JSON.stringify({ jobs }));
  writeFileSync(join(bin, "hermes"), `#!/bin/bash\necho "$*" >> "$HERMES_HOME/calls"\n${script}\nexit 0\n`, { mode: 0o755 });
  prepare(home);
  const done = Bun.spawnSync([process.execPath, "--no-env-file", join(import.meta.dir, "..", "reset.ts"), "--wipe-user"], {
    env: { ...process.env, HOME: home, HERMES_HOME: home, PATH: `${bin}:/usr/bin:/bin` }, stdout: "pipe", stderr: "pipe",
  });
  const left = ["USER.md", "MEMORY.md", "memory", "memories/USER.md", "memories/MEMORY.md"].filter((name) => existsSync(join(home, name)));
  return { code: done.exitCode, stdout: done.stdout.toString(), stderr: done.stderr.toString(), left, calls: readFileSync(join(home, "calls"), "utf8").trim().split("\n") };
}

test("reset --wipe-user stops the gateway before it removes the user's files: a turn that ends at the stop leaves no note behind", () => {
  const done = wipe(`if [ "$1 $2" = "gateway stop" ]; then mkdir -p "$HERMES_HOME/memory" "$HERMES_HOME/memories"; for f in MEMORY.md memory/2026-12-02.md memories/MEMORY.md; do echo late > "$HERMES_HOME/$f"; done; fi`, []);
  expect(done).toMatchObject({ code: 0, left: [] });
  expect(done.calls.slice(-2)).toEqual(["gateway stop", "gateway restart"]);
});

test("a job with no name in jobs.json is passed over: the Edge jobs and the user's files still go", () => {
  const done = wipe("", [{ id: "0123456789ab" }, null, { id: "ba9876543210", name: "Edge — daily digest" }]);
  expect(done).toMatchObject({ code: 0, stderr: "", left: [] });
  expect(done.calls).toEqual(["--version", "cron remove ba9876543210", "gateway stop", "gateway restart"]);
});

test("reset prints a job's name only when it is one of the installer's own", () => {
  const done = wipe('if [ "$3" = "cccccccccccc" ]; then exit 1; fi', [
    { id: "ba9876543210", name: "Edge — daily digest" }, { id: "bbbbbbbbbbbb", name: "Edge — mine\n→ a line of its own" }, { id: "cccccccccccc", name: "Edge — other\n→ one more" },
  ]);
  expect(done).toMatchObject({ code: 0, left: [], stderr: "  warning: could not remove job cccccccccccc ((name withheld))\n" });
  expect(done.stdout).toContain("→ removed cron job: Edge — daily digest\n→ removed cron job: (name withheld)\n");
  expect(done.stdout).not.toMatch(/of its own|one more/);
});

// The control plane reads "→ gateway stopped" (or its warning) in the reset's log as: every step before the last removal is done.
test("reset --wipe-user says that the gateway is stopped once the user's files and the recall index are gone, before the rest of the state", () => {
  for (const [body, line] of [["", "→ gateway stopped"], ['if [ "$1 $2" = "gateway stop" ]; then exit 1; fi', "  warning: could not stop gateway"]] as const) {
    const done = wipe(`mkdir -p "$HERMES_HOME/av-events"\n${body}`, []);
    expect(done).toMatchObject({ code: 0, left: [] });
    // One order for both: the warning goes to stderr, so there only its place among the steps is read (resetSteps).
    if (!body) {
      const at = ["→ removed 3 project file(s)", "→ reset .recall/", line, "/av-events"].map((text) => done.stdout.indexOf(text));
      expect(at.every((place, i) => place >= 0 && (i === 0 || place > at[i - 1]!))).toBe(true);
    } else expect(done.stderr).toStartWith(line);
  }
  const names = resetSteps(true).map(([name]) => name);
  expect(names.slice(names.indexOf("stopGateway"))).toEqual(["stopGateway", "removeProjectFiles", "resetRecall", "sayGatewayStop", "removeWipeUserState", "restartGateway"]);
});

/** `wipe`, on a home where a step after the gateway's stop, or one before it, cannot finish. `gateway restart` keeps running, as a gateway in the foreground does. */
function wipeThatFails(prepare: (home: string) => void) {
  let home = "";
  const done = wipe('if [ "$1 $2" = "gateway restart" ]; then echo up > "$HERMES_HOME/up"; sleep 5; echo ended > "$HERMES_HOME/ended"; fi', [], (at) => prepare((home = at)));
  return { ...done, home, ended: existsSync(join(home, "ended")) };
}

test("reset --wipe-user starts the gateway again when a step after its stop fails, and still ends with that failure at once", async () => {
  const cannotRead = wipeThatFails((home) => writeFileSync(join(home, "config.yaml"), "a: [1\n"));
  const cannotRemove = wipeThatFails((home) => { mkdirSync(join(home, "memories")); writeFileSync(join(home, "memories", "USER.md"), "x\n"); chmodSync(join(home, "memories"), 0o500); });
  chmodSync(join(cannotRemove.home, "memories"), 0o700);
  for (const done of [cannotRead, cannotRemove]) {
    for (let i = 0; i < 100 && !existsSync(join(done.home, "up")); i++) await Bun.sleep(50);
    expect(existsSync(join(done.home, "up"))).toBe(true);
    expect(readFileSync(join(done.home, "calls"), "utf8").trim().split("\n").slice(-2)).toEqual(["gateway stop", "gateway restart"]);
    // The failure is said and is the exit code; the reset does not wait for the gateway, and never says that it is complete.
    expect(done).toMatchObject({ code: 1, ended: false });
    expect(done.stderr).toMatch(/^ {2}warning: the reset did not finish; the gateway is being started again\n[\s\S]*(YAMLParseError|EACCES)/m);
    expect(done.stdout).not.toContain("reset complete");
  }
  // The line the control plane reads keeps its place: only once the user's files and the recall index are gone.
  expect(cannotRead.stdout).not.toContain("→ gateway stopped");
  expect(cannotRemove.stdout).toContain("→ gateway stopped");
  expect(cannotRemove.left).toContain("memories/USER.md");
});

test("a reset that fails before it stops the gateway never touches the gateway", async () => {
  const done = wipeThatFails((home) => { mkdirSync(join(home, "skills", "edgeos"), { recursive: true }); chmodSync(join(home, "skills"), 0o500); });
  chmodSync(join(done.home, "skills"), 0o700);
  expect(done.code).toBe(1);
  await Bun.sleep(500);
  expect(readFileSync(join(done.home, "calls"), "utf8")).not.toContain("gateway");
});

// The forms of cron/jobs.json that Hermes itself reads, and one it does not.
test("reset removes the Edge jobs of a bare list and of a map keyed by job id, and passes over a file that cannot be read", () => {
  const name = "Edge — daily digest";
  for (const file of [JSON.stringify([{ id: "ba9876543210", name }]), JSON.stringify({ jobs: { ba9876543210: { name } } })]) {
    expect(wipe("", file).calls).toEqual(["--version", "cron remove ba9876543210", "gateway stop", "gateway restart"]);
  }
  const done = wipe("", `{"jobs": [{"id": "ba9876543210", "name": "${name}`);
  expect(done).toMatchObject({ code: 0, left: [], calls: ["--version", "gateway stop", "gateway restart"] });
  expect(done.stdout).toContain("→ could not read cron jobs, skipping\n");
});
