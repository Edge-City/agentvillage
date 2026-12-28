import { afterEach, expect, setSystemTime, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REVIEWED_MINI_APPS } from "../install_miniapps";
import { AUTONOMY_FILES, AUTONOMY_GATE, AUTONOMY_JOB_NAME, AUTONOMY_JOB_SCRIPT,
  AUTONOMY_SHIPPED, autonomyMarkers, autonomySchedule, INSTALLER_ACCEPTS_ANY_SLOT, reconcileAutonomyJob } from "../zzz_autonomy_job";
import { withSymlinkPlantedAfterCheck } from "./plant_after_check";
import { OWNED_FILE_MAX_BYTES, ZZZ_UPDATING_REASON } from "../zzz_managed_job";
import { createHash } from "node:crypto";

const repo = join(import.meta.dir, "../..");
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root,{recursive:true,force:true}); });
const zzzbot = REVIEWED_MINI_APPS.find(app=>app.id==="zzzbot")!;
const autonomy = REVIEWED_MINI_APPS.find(app=>app.id===AUTONOMY_GATE)!;
const pair = REVIEWED_MINI_APPS.find(app=>app.id==="zzz-bridge")!;
const token = "avb_"+"a".repeat(43);
function box() {
  const home=mkdtempSync(join(tmpdir(),"av-zzz-autonomy-")); roots.push(home);
  const python=join(home,"venv/bin/python"), hermes=join(home,"bin/hermes");
  mkdirSync(join(home,"venv/bin"),{recursive:true});mkdirSync(join(home,"bin"));
  mkdirSync(join(home,"hermes_cli"));
  writeFileSync(join(home,"hermes_cli/main.py"),"# bound fake\n");
  writeFileSync(hermes,`#!/usr/bin/env bash\nunset PYTHONPATH\nunset PYTHONHOME\nexec "${python}" "${join(home,"hermes_cli/main.py")}" "$@"\n`);
  writeFileSync(python,`#!/usr/bin/env bash\nif [ "$1 $2" = "-I -c" ]; then\n shift 3\n exec "${process.execPath}" "${join(import.meta.dir,"fake_hermes_job_python.ts")}" "$@"\nfi\nshift\nexec "${process.execPath}" "${join(import.meta.dir,"fake_hermes.ts")}" "$@"\n`);
  chmodSync(hermes,0o755);chmodSync(python,0o755);
  writeFileSync(join(home,"village-bridge.json"),JSON.stringify({origin:"https://agents.edgecity.live",token,
    expiresAt:"2099-01-01T00:00:00Z"}));
  const stage=(apps: readonly unknown[],args:string[]=[],extraEnv:Record<string,string>={})=>spawnSync(process.execPath,
    ["--no-env-file","--no-install","install/install_miniapps.ts",...args],{cwd:repo,
      input:JSON.stringify({version:1,apps}),env:{...process.env,HERMES_HOME:home,HERMES_BIN:hermes,...extraEnv},encoding:"utf8"});
  const jobs=()=>JSON.parse(readFileSync(join(home,"cron/jobs.json"),"utf8")).jobs as Array<Record<string,unknown>>;
  return {home,stage,jobs};
}

/** Direct owner reconcile: no CLI projection-revocation cleanup obscures fail-paused ID retention. */
function reconcileOwner(home: string): void {
  const oldHome=process.env.HERMES_HOME, oldBin=process.env.HERMES_BIN;
  process.env.HERMES_HOME=home; process.env.HERMES_BIN=join(home,"bin/hermes");
  try { reconcileAutonomyJob(home,true); }
  finally {
    if(oldHome===undefined) delete process.env.HERMES_HOME; else process.env.HERMES_HOME=oldHome;
    if(oldBin===undefined) delete process.env.HERMES_BIN; else process.env.HERMES_BIN=oldBin;
  }
}

test("reviewed event gate is independent of the private-pair gate and owns one exact no-agent job",()=>{
  expect(autonomy).toEqual({id:AUTONOMY_GATE,version:"1.0.0",operations:[],skills:[]});
  const {home,stage,jobs}=box();
  const initial = stage([zzzbot]);
  expect(initial.status, initial.stderr).toBe(0);
  expect(existsSync(join(home,"cron/jobs.json"))).toBe(false);
  expect(stage([zzzbot,pair]).status).toBe(0);
  expect(jobs().map(job=>job.name)).toEqual(["Edge — zzz pairs"]);
  expect(stage([zzzbot,pair,autonomy]).status).toBe(0);
  expect(jobs().map(job=>job.name).sort()).toEqual(["Edge — zzz event autonomy","Edge — zzz pairs"]);
  const job=jobs().find(job=>job.name===AUTONOMY_JOB_NAME)!;
  expect(job).toMatchObject({script:AUTONOMY_JOB_SCRIPT,no_agent:true,enabled:false,enabled_toolsets:["no_mcp"],
    schedule:{kind:"cron",expr:autonomySchedule(token)}});
  expect(readFileSync(join(home,"scripts",AUTONOMY_JOB_SCRIPT))).toEqual(readFileSync(join(repo,"skills/zzzbot/scripts",AUTONOMY_JOB_SCRIPT)));
  expect(autonomyMarkers(home)).toBe(true);
  expect(stage([zzzbot,pair,autonomy],["--verify"]).status).toBe(0);
  expect(stage([zzzbot,pair]).status).toBe(0);
  expect(jobs().map(job=>job.name)).toEqual(["Edge — zzz pairs"]);
  expect(existsSync(join(home,"scripts",AUTONOMY_JOB_SCRIPT))).toBe(false);
  expect(autonomyMarkers(home)).toBe(false);
  expect(stage([zzzbot,pair],["--verify"]).status).toBe(0);
});

test("gate without zzzbot stages no job and malformed gate fails closed",()=>{
  const {home,stage}=box();
  expect(stage([autonomy]).status).toBe(0);
  expect(existsSync(join(home,"cron/jobs.json"))).toBe(false);
  expect(stage([zzzbot,{...autonomy,operations:["zzz.reply"]}]).status).toBe(1);
  expect(autonomyMarkers(home)).toBe(false);
});

test("every shipped runner fits the installer's 131,072-byte ownership cap",()=>{
  // ownedFile treats a file over OWNED_FILE_MAX_BYTES as not_ours: a runner past it would never upgrade or tear down on
  // a box (the stage refuses to write one: zzz_owned_file_cap.test.ts). 128 KiB since v2.2.0 (was 65,536; lead L35228).
  expect(OWNED_FILE_MAX_BYTES).toBe(131072);
  for (const relative of AUTONOMY_FILES) {
    const size=readFileSync(join(repo,"skills/zzzbot",relative)).length;
    expect(size).toBeLessThanOrEqual(OWNED_FILE_MAX_BYTES);
  }
  expect(readFileSync(join(repo,"skills/zzzbot/scripts",AUTONOMY_JOB_SCRIPT)).length).toBeLessThanOrEqual(OWNED_FILE_MAX_BYTES);
});

test("first shipped bytes are pinned and teardown preserves resident replacement",()=>{
  for (const relative of AUTONOMY_FILES) {
    const digest=createHash("sha256").update(readFileSync(join(repo,"skills/zzzbot",relative))).digest("hex");
    expect(AUTONOMY_SHIPPED[relative]).toContain(digest);
  }
  const {home,stage,jobs}=box();
  expect(stage([zzzbot,autonomy]).status).toBe(0);
  const shim=join(home,"scripts",AUTONOMY_JOB_SCRIPT);
  writeFileSync(shim,"resident replacement");
  expect(stage([zzzbot]).status).toBe(0);
  expect(jobs()).toEqual([]);
  expect(readFileSync(shim,"utf8")).toBe("resident replacement");
});

test("a box holding the previous runner bytes upgrades to the current bytes, then tears down cleanly",()=>{
  const previous=readFileSync(join(import.meta.dir,"fixtures/zzz_autonomy_runner.ov528.py.fixture"));
  const current=readFileSync(join(repo,"skills/zzzbot/scripts",AUTONOMY_JOB_SCRIPT));
  const digest=(bytes:Buffer)=>createHash("sha256").update(bytes).digest("hex");
  expect(digest(previous)).toBe("f25327ecfb2781969d511c23c1c1c4e5e93e829f9abae1384d3b582174b3061e");
  expect(previous.equals(current)).toBe(false);
  // v2.1.19/v2.1.20 boxes hold ov#526's bytes; topic tags (lead L30725) appended a third digest, every older one kept.
  const v2119=readFileSync(join(import.meta.dir,"fixtures/zzz_autonomy_runner.v2119.py.fixture"));
  expect(digest(v2119)).toBe("95b64ed6eef6d42897e7ad4f922266fbbf1320abeaeeee9f28e06ca9a1d51c9c");
  // v2.1.21 boxes hold the topic-tags bytes; zzzbot 1.1.0 by the exact ZZZBOT_ACCEPTED (RUNNER-ZZZBOT-110) appended a fourth digest.
  const v2121=readFileSync(join(import.meta.dir,"fixtures/zzz_autonomy_runner.v2121.py.fixture"));
  expect(digest(v2121)).toBe("f71f3c5d48c90ca8dcbdfa22a58c945dcf3d6e54640536ca30194722e0d97a32");
  expect(v2121.equals(current)).toBe(false);
  // ov#548's bytes (main before v2.1.22's tag); the stdlib-only model route (ov#550) appended a fifth digest.
  const ov548=readFileSync(join(import.meta.dir,"fixtures/zzz_autonomy_runner.ov548.py.fixture"));
  expect(digest(ov548)).toBe("cd566df9f69d257a4f75e0d59e331902381ff9bb61ed0e2945d1bedf6e7a3f78");
  expect(ov548.equals(current)).toBe(false);
  // ov#550's first head (8821169a, stdlib-only route); PyYAML first with the stdlib fallback (review-b S1) appended a sixth.
  const ov550=readFileSync(join(import.meta.dir,"fixtures/zzz_autonomy_runner.ov550-stdlib.py.fixture"));
  expect(digest(ov550)).toBe("5db8a0da4210b5145b55d713e0a97a5a0627332b1f6728c4bf30261432838e45");
  expect(ov550.equals(current)).toBe(false);
  // v2.1.22's bytes (ov#550's final head, the canary's runner); the config-key OpenRouter route (RUNNER-MODEL-RESOLVE) appended a seventh.
  const v2122=readFileSync(join(import.meta.dir,"fixtures/zzz_autonomy_runner.v2122.py.fixture"));
  expect(digest(v2122)).toBe("e6edc00f2b8f02ab87787f0592645fa134c6bbfa68de36a349f34c0f6113c498");
  expect(v2122.equals(current)).toBe(false);
  // ov#553's bytes (main before this change, the v2.1.23 rider); ODIN's seat_answer posted as given (data L32206) appended an eighth.
  const ov553=readFileSync(join(import.meta.dir,"fixtures/zzz_autonomy_runner.ov553.py.fixture"));
  expect(digest(ov553)).toBe("06607497360fc59bd9507eccab0a40280a321f9bab6bf6e31e6c574f1dee8ef5");
  expect(ov553.equals(current)).toBe(false);
  // v2.1.24-v2.1.26's bytes (ov#554, main before this change); owner_instruction (lead L34271) appended a ninth.
  const v2124=readFileSync(join(import.meta.dir,"fixtures/zzz_autonomy_runner.v2124.py.fixture"));
  expect(digest(v2124)).toBe("0fb7fbc2a1b652ce4d5ecbf64a292c0af0879d436942d2962599642b06c24450");
  expect(v2124.equals(current)).toBe(false);
  // ov#579's bytes (main 1ebf9377, owner_instruction); village_knowledge (lead L34507) + the app's versioned instructions
  // block (lead L34695) + the seat cap and 120 turns (lead L34728 + L34801) appended a tenth (ov#582 + #584 + #585 merged).
  const ov579=readFileSync(join(import.meta.dir,"fixtures/zzz_autonomy_runner.ov579.py.fixture"));
  expect(digest(ov579)).toBe("135a21654534a6afa2096d59f99444a9e673e52e756586134fa4fb050db35a6a");
  expect(ov579.equals(current)).toBe(false);
  // v2.1.27's bytes (main 2b51685e, the fleet before v2.2.0); the full agent turn, ON by default (lead L34283 + L35716;
  // ov#580), appended an eleventh.
  const v2127=readFileSync(join(import.meta.dir,"fixtures/zzz_autonomy_runner.v2127.py.fixture"));
  expect(digest(v2127)).toBe("72aa8562ddb0b3b70c828dc30aafa8914bc9a3471e0c8aea2390acf172af9488");
  expect(v2127.equals(current)).toBe(false);
  // v2.2.0-v2.2.2's bytes (main 8d2017b2); any-slot acceptance (lead L41427) appended a twelfth.
  const v222=readFileSync(join(import.meta.dir,"fixtures/zzz_autonomy_runner.v222.py.fixture"));
  expect(digest(v222)).toBe("84fd99eae798c4f5447392781557565f4cc03e4ef2361f5bacb59815877caf59");
  expect(v222.equals(current)).toBe(false);
  expect(AUTONOMY_SHIPPED[AUTONOMY_FILES[0]]).toEqual([digest(previous),digest(v2119),digest(v2121),digest(ov548),digest(ov550),digest(v2122),digest(ov553),digest(v2124),digest(ov579),digest(v2127),digest(v222),"a99f640dc63014d7ffa9ec5ea5da7b5f2ded90da4edd8b203ca9294aaeb51317","287b31467c14c2d5a478617f13f4330241d61e32a6ee7cb7a860789875dd5c8d","8c3ec8dc765e46213fe0b5ee5bf4c28b348750162309d950cd7e22229778894e","a4ee9ccde9fa06c48cd0920fb6bc8873e09c71ddb4cd0b722278f90a7e85ccd3","24554bdf84635fcfd6334e6f9679a5fe41ce3c4fa9fb577fb8c927ce1912495f","f7f7f0f6c15f6fdb8bcf43f65bdec8444babdf9ab3ceea730e67bf50968a729f","844100e93036d5a2bf8fa8cd6b3c520854e777deebd1d838ba6e41e0bd09dbe6","d67f361c3bc83771ce294c4fa233c1bc9ec8b706337c55bd2deb4fc88ac549b9",digest(current)]);
  const {home,stage,jobs}=box();
  expect(stage([zzzbot,autonomy]).status).toBe(0);
  const shim=join(home,"scripts",AUTONOMY_JOB_SCRIPT);
  const skillCopy=join(home,"skills/zzzbot/scripts",AUTONOMY_JOB_SCRIPT);
  // The box as v2.1.22 left it (the canary): v2.1.22's bytes in the shim and the staged skill copy.
  writeFileSync(shim,v2122,{mode:0o700});
  if (existsSync(skillCopy)) writeFileSync(skillCopy,v2122);
  expect(autonomyMarkers(home)).toBe(true);
  expect(stage([zzzbot,autonomy]).status).toBe(0);
  expect(readFileSync(shim).equals(current)).toBe(true);
  expect(jobs().map(job=>job.name)).toEqual([AUTONOMY_JOB_NAME]);
  expect(stage([zzzbot,autonomy],["--verify"]).status).toBe(0);
  // The same upgrade from the first shipped bytes.
  writeFileSync(shim,previous,{mode:0o700});
  if (existsSync(skillCopy)) writeFileSync(skillCopy,previous);
  expect(autonomyMarkers(home)).toBe(true);
  expect(stage([zzzbot,autonomy]).status).toBe(0);
  expect(readFileSync(shim).equals(current)).toBe(true);
  expect(jobs().map(job=>job.name)).toEqual([AUTONOMY_JOB_NAME]);
  // The same upgrade from the v2.1.19 bytes (what every box runs today).
  writeFileSync(shim,v2119,{mode:0o700});
  if (existsSync(skillCopy)) writeFileSync(skillCopy,v2119);
  expect(stage([zzzbot,autonomy]).status).toBe(0);
  expect(readFileSync(shim).equals(current)).toBe(true);
  expect(stage([zzzbot,autonomy],["--verify"]).status).toBe(0);
  // And from the v2.1.21 bytes (the fleet at v2.1.22's cut), ov#548's, ov#550's first head, ov#553's, v2.1.24's, ov#579's,
  // v2.1.27's and v2.2.0-v2.2.2's.
  for (const older of [v2121,ov548,ov550,ov553,v2124,ov579,v2127,v222]) {
    writeFileSync(shim,older,{mode:0o700});
    if (existsSync(skillCopy)) writeFileSync(skillCopy,older);
    expect(stage([zzzbot,autonomy]).status).toBe(0);
    expect(readFileSync(shim).equals(current)).toBe(true);
  }
  // Teardown straight from the previous bytes also removes the shim and the job.
  writeFileSync(shim,previous,{mode:0o700});
  expect(stage([zzzbot]).status).toBe(0);
  expect(jobs()).toEqual([]);
  expect(existsSync(shim)).toBe(false);
  expect(autonomyMarkers(home)).toBe(false);
  expect(stage([zzzbot],["--verify"]).status).toBe(0);
});

// A-93 contract for cp (review-b cp#555 S1): cp tells from a box's runner bytes whether it accepts any slot by grepping
// one literal line; a later edit must not drop it silently.
test("the any-slot marker lines are in the shipped bytes, and v2.2.2's runner has none",()=>{
  const line="RUNNER_ACCEPTS_ANY_SLOT = True  # A-93: the job check accepts any of the five phases; cp greps this line\n";
  const runner=readFileSync(join(repo,"skills/zzzbot/scripts",AUTONOMY_JOB_SCRIPT),"utf8");
  expect(runner.split("\n").filter(l=>l+"\n"===line)).toHaveLength(1);
  expect(readFileSync(join(import.meta.dir,"fixtures/zzz_autonomy_runner.v222.py.fixture"),"utf8")).not.toContain("RUNNER_ACCEPTS_ANY_SLOT");
  expect(INSTALLER_ACCEPTS_ANY_SLOT).toBe(true);
  expect(readFileSync(join(repo,"install/zzz_autonomy_job.ts"),"utf8").split("\n"))
    .toContain("export const INSTALLER_ACCEPTS_ANY_SLOT = true;");
});

// A-93 (lead L41427 on review-a L41367): the job's phase is the bridge token's at install, but a token rotation with no
// re-stage left the job on the old phase, and the strict phase check failed every tick. The installer (and the runner)
// now accept any of the five phases: verify passes a job on another phase, a stage over it leaves it as it is with no
// Hermes job call, and only an absent or unconfirmed job is installed, on the current token's phase.
test("any of the five phases stay unchanged; unsupported schedules fail paused without ID rotation",()=>{
  const {home,stage,jobs}=box();
  expect(stage([zzzbot,autonomy]).status).toBe(0);
  const own=autonomySchedule(token);
  expect(own).toBe("4-59/5 * * * *");
  expect(jobs()).toHaveLength(1);
  expect(jobs()[0]).toMatchObject({name:AUTONOMY_JOB_NAME,schedule:{kind:"cron",expr:own}});
  const id=jobs()[0].id;
  // Count the fake Hermes job-API calls (python -c JOB_API); the hermes CLI probe is not one.
  const calls=join(home,"job-api-calls");
  writeFileSync(join(home,"venv/bin/python"),`#!/usr/bin/env bash\nif [ "$1 $2" = "-I -c" ]; then\n echo call >> "${calls}"\n shift 3\n exec "${process.execPath}" "${join(import.meta.dir,"fake_hermes_job_python.ts")}" "$@"\nfi\nshift\nexec "${process.execPath}" "${join(import.meta.dir,"fake_hermes.ts")}" "$@"\n`);
  const count=()=>existsSync(calls)?readFileSync(calls,"utf8").split("\n").filter(Boolean).length:0;
  const store=join(home,"cron/jobs.json");
  const setExpr=(expr:unknown)=>{
    const doc=JSON.parse(readFileSync(store,"utf8"));
    doc.jobs[0].schedule={...doc.jobs[0].schedule,expr};
    writeFileSync(store,JSON.stringify(doc));
  };
  for (const slot of [0,1,2,3]) {
    const expr=`${slot}-59/5 * * * *`;
    setExpr(expr);
    expect(stage([zzzbot,autonomy],["--verify"]).status).toBe(0);
    expect(stage([zzzbot,autonomy]).status).toBe(0);
    expect(jobs()).toHaveLength(1);
    expect(jobs()[0]).toMatchObject({id,schedule:{kind:"cron",expr}});
    expect(stage([zzzbot,autonomy],["--verify"]).status).toBe(0);
  }
  expect(count()).toBe(0);
  // The rotation itself: a new token wanting slot 0 over a job left on slot 3.
  const rotated="avb_"+"b".repeat(43);
  expect(autonomySchedule(rotated)).toBe("0-59/5 * * * *");
  writeFileSync(join(home,"village-bridge.json"),JSON.stringify({origin:"https://agents.edgecity.live",token:rotated,
    expiresAt:"2099-01-01T00:00:00Z"}));
  expect(stage([zzzbot,autonomy],["--verify"]).status).toBe(0);
  expect(stage([zzzbot,autonomy]).status).toBe(0);
  expect(jobs()[0]).toMatchObject({id,schedule:{kind:"cron",expr:"3-59/5 * * * *"}});
  expect(count()).toBe(0);
  // Unsupported schedules fail paused in place through the owning reconciler; no delete/recreate or re-phase.
  for (const bad of ["5-59/5 * * * *","3-59/10 * * * *","3-59/5 * * *","x","3-59/5 * * * *\n",null]) {
    setExpr(bad);
    expect(stage([zzzbot,autonomy],["--verify"]).status).toBe(1);
    const before=count();
    expect(()=>reconcileOwner(home)).toThrow();
    expect(count()).toBe(before+1);
    expect(jobs()).toHaveLength(1); expect(jobs()[0]).toMatchObject({id,enabled:false,schedule:{kind:"cron",expr:bad}});
    expect(stage([zzzbot,autonomy],["--verify"]).status).toBe(1);
    setExpr("3-59/5 * * * *"); // independent next hostile fixture, never a production repair
  }
  expect(count()).toBe(6);
  const prompt=readFileSync(join(repo,"skills/zzzbot",AUTONOMY_FILES[1]),"utf8").trimEnd();
  // A legitimate paused state is valid and retained; supported stale prompt repair preserves its old phase and ID.
  expect(stage([zzzbot,autonomy],["--verify"]).status).toBe(0);
  expect(stage([zzzbot,autonomy]).status).toBe(0); expect(count()).toBe(6);
  const doc=JSON.parse(readFileSync(store,"utf8")); doc.jobs[0].prompt="another prompt"; writeFileSync(store,JSON.stringify(doc));
  expect(stage([zzzbot,autonomy],["--verify"]).status).toBe(1);
  expect(stage([zzzbot,autonomy]).status).toBe(0); expect(count()).toBe(7);
  expect(jobs()[0]).toMatchObject({id,enabled:false,prompt,schedule:{kind:"cron",expr:"3-59/5 * * * *"}});
  // Only this job's explicit current policy permits a pre-existing enabled state to remain enabled.
  mkdirSync(join(home,"av-events"),{recursive:true});
  const policy=join(home,"av-events/post-village-policy.json"); writeFileSync(policy,'{"version":1,"enabled":["zzz_event_autonomy"]}');
  const enabled=JSON.parse(readFileSync(store,"utf8")); enabled.jobs[0].enabled=true; writeFileSync(store,JSON.stringify(enabled));
  expect(stage([zzzbot,autonomy]).status).toBe(0); expect(count()).toBe(7); expect(jobs()[0]).toMatchObject({id,enabled:true,schedule:{expr:"3-59/5 * * * *"}});
  unlinkSync(policy); expect(stage([zzzbot,autonomy]).status).toBe(0); expect(count()).toBe(8);
  expect(jobs()[0]).toMatchObject({id,enabled:false,schedule:{expr:"3-59/5 * * * *"}}); expect(stage([zzzbot,autonomy],["--verify"]).status).toBe(0);
}, 60_000);

test("failed stage withdraws only the autonomy gate before tearing down its job",()=>{
  const {home,stage,jobs}=box();
  expect(stage([zzzbot,pair,autonomy]).status).toBe(0);
  expect(stage([zzzbot,pair,{...autonomy,skills:["unreviewed"]}]).status).toBe(1);
  expect(JSON.parse(readFileSync(join(home,"mini-apps.json"),"utf8")).apps.map((app:{id:string})=>app.id))
    .toEqual(["zzzbot","zzz-bridge"]);
  // The existing failClosedZzz also removes its pair job on any failed stage.
  expect(jobs()).toEqual([]);
  expect(existsSync(join(home,"scripts",AUTONOMY_JOB_SCRIPT))).toBe(false);
});

test("failed Hermes teardown withdraws the gate, keeps the teardown pending, and the next stage removes the job",()=>{
  const {home,stage,jobs}=box();
  expect(stage([zzzbot,autonomy]).status).toBe(0);
  const failing=join(home,"bin","fail-hermes");
  writeFileSync(failing,"#!/usr/bin/env bash\nexit 1\n");chmodSync(failing,0o755);
  expect(stage([zzzbot,{...autonomy,skills:["unreviewed"]}],[],{HERMES_BIN:failing}).status).toBe(1);
  expect(JSON.parse(readFileSync(join(home,"mini-apps.json"),"utf8")).apps.map((app:{id:string})=>app.id))
    .toEqual(["zzzbot"]);
  // The job is inert (the projection gate is gone) but not forgotten: it stays a marker, and its files stay while it
  // remains, so no stage can call the box clean.
  expect(jobs().map(job=>job.name)).toEqual([AUTONOMY_JOB_NAME]);
  expect(autonomyMarkers(home)).toBe(true);
  expect(existsSync(join(home,"scripts",AUTONOMY_JOB_SCRIPT))).toBe(true);
  expect(stage([zzzbot],["--verify"]).status).toBe(1);
  // The next normal stage retries the removal and finishes the teardown.
  expect(stage([zzzbot]).status).toBe(0);
  expect(jobs()).toEqual([]);
  expect(existsSync(join(home,"scripts",AUTONOMY_JOB_SCRIPT))).toBe(false);
  expect(autonomyMarkers(home)).toBe(false);
  expect(stage([zzzbot],["--verify"]).status).toBe(0);
});

test("supported prompt drift updates in place; unsafe tool scope fails paused until explicit projection revocation",()=>{
  const {home,stage,jobs}=box();
  expect(stage([zzzbot,autonomy]).status).toBe(0);
  const path=join(home,"cron/jobs.json");
  const drift=(change:Record<string,unknown>)=>{
    const doc=JSON.parse(readFileSync(path,"utf8"));
    doc.jobs=doc.jobs.map((job:Record<string,unknown>)=>job.name===AUTONOMY_JOB_NAME?{...job,...change}:job);
    writeFileSync(path,JSON.stringify(doc));
  };
  const id=jobs()[0].id;
  // A supported stale prompt updates without ID or schedule changes.
  drift({prompt:"an older prompt"});
  expect(stage([zzzbot,autonomy]).status).toBe(0);
  expect(jobs().filter(job=>job.name===AUTONOMY_JOB_NAME)).toHaveLength(1); expect(jobs()[0]).toMatchObject({id,enabled:false});
  expect(stage([zzzbot,autonomy],["--verify"]).status).toBe(0);
  // An unsafe toolset is never repaired by delete/recreate; fail paused through the owner first.
  drift({enabled:true,enabled_toolsets:["web"]});
  expect(()=>reconcileOwner(home)).toThrow();
  expect(jobs()).toHaveLength(1); expect(jobs()[0]).toMatchObject({id,enabled:false,enabled_toolsets:["web"]});
  // Only removal of participation authority then tears down that reserved job.
  expect(autonomyMarkers(home)).toBe(true);
  expect(stage([zzzbot]).status).toBe(0);
  expect(jobs()).toEqual([]);
  expect(stage([zzzbot],["--verify"]).status).toBe(0);
});

test("a dangling resident shim symlink never creates its outside target",()=>{
  const {home,stage}=box();
  mkdirSync(join(home,"scripts"));
  const target=join(home,"outside-target");
  symlinkSync(target,join(home,"scripts",AUTONOMY_JOB_SCRIPT));
  expect(stage([zzzbot,autonomy]).status).toBe(1);
  expect(existsSync(target)).toBe(false);
  expect(JSON.parse(readFileSync(join(home,"mini-apps.json"),"utf8")).apps.map((app:{id:string})=>app.id))
    .toEqual(["zzzbot"]);
});

test("v2.1.20: a symlink swapped in after the shim check is replaced, never followed (temp file + rename)",()=>{
  const {home,stage,jobs}=box();
  expect(stage([zzzbot,pair,autonomy]).status).toBe(0);
  const shim=join(home,"scripts",AUTONOMY_JOB_SCRIPT), outside=join(home,"outside-target");
  unlinkSync(shim);
  writeFileSync(outside,"resident outside file");
  const saved={HERMES_HOME:process.env.HERMES_HOME,HERMES_BIN:process.env.HERMES_BIN};
  process.env.HERMES_HOME=home; process.env.HERMES_BIN=join(home,"bin/hermes");
  try {
    // ownedFile(shim) sees no shim ("absent"); the symlink lands between that check and the write.
    expect(withSymlinkPlantedAfterCheck(shim,outside,()=>reconcileAutonomyJob(home,true)).planted).toBe(true);
  } finally {
    for (const [key,value] of Object.entries(saved)) { if (value===undefined) delete process.env[key]; else process.env[key]=value; }
  }
  expect(readFileSync(outside,"utf8")).toBe("resident outside file");
  const meta=lstatSync(shim);
  expect(meta.isFile()&&!meta.isSymbolicLink()).toBe(true);
  expect(meta.mode&0o777).toBe(0o700);
  expect(readFileSync(shim)).toEqual(readFileSync(join(repo,"skills/zzzbot/scripts",AUTONOMY_JOB_SCRIPT)));
  expect(readdirSync(join(home,"scripts")).filter(name=>name.endsWith(".tmp"))).toEqual([]);
  expect(jobs().filter(job=>job.name===AUTONOMY_JOB_NAME)).toHaveLength(1);
});

test("a resident job that only mentions the reserved name is not a marker; the real job still is",()=>{
  const {home,stage,jobs}=box();
  mkdirSync(join(home,"cron"),{recursive:true});
  const resident=[
    {id:"bbbbbbbbbbbb",name:"Daily digest",prompt:`Summarise what ${AUTONOMY_JOB_NAME} posted today.`,enabled:true},
    {id:"cccccccccccc",name:`${AUTONOMY_JOB_NAME} (my notes)`,prompt:"notes",enabled:true},
  ];
  // The escaped spelling (—) too: the substring test over the raw store must not decide the marker.
  writeFileSync(join(home,"cron/jobs.json"),JSON.stringify({jobs:resident}).replaceAll("—","\\u2014"));
  expect(autonomyMarkers(home)).toBe(false);
  expect(stage([zzzbot]).status).toBe(0);
  expect(stage([zzzbot],["--verify"]).status).toBe(0);
  expect(stage([zzzbot],["--verify"]).status).toBe(0);
  expect(jobs()).toEqual(resident);
  // The real job (exact name) is a marker, installs beside the resident jobs, and its teardown leaves them alone.
  expect(stage([zzzbot,autonomy]).status).toBe(0);
  expect(autonomyMarkers(home)).toBe(true);
  expect(stage([zzzbot,autonomy],["--verify"]).status).toBe(0);
  expect(jobs().map(job=>job.name)).toEqual([...resident.map(job=>job.name),AUTONOMY_JOB_NAME]);
  expect(stage([zzzbot]).status).toBe(0);
  expect(jobs()).toEqual(resident);
  expect(autonomyMarkers(home)).toBe(false);
  expect(stage([zzzbot],["--verify"]).status).toBe(0);
});

test("teardown removes a FIFO (or any non-regular file) at the runner's state names",()=>{
  const {home,stage}=box();
  expect(stage([zzzbot,autonomy]).status).toBe(0);
  const state=join(home,"zzzbot");
  mkdirSync(state,{recursive:true,mode:0o700});
  const fifo=join(state,"autonomy-backoff.json"), lock=join(state,"autonomy-run.lock");
  expect(spawnSync("mkfifo",[fifo]).status).toBe(0);
  symlinkSync(join(home,"village-bridge.json"),lock);
  expect(stage([zzzbot]).status).toBe(0);
  for (const path of [fifo,lock]) expect(()=>lstatSync(path)).toThrow();
  // The symlink's target is untouched.
  expect(existsSync(join(home,"village-bridge.json"))).toBe(true);
  expect(stage([zzzbot],["--verify"]).status).toBe(0);
});

// v2.2.0 item 4 (lead L35683; release L34199 (c)): a box with no village-bridge.json (the cp issues it only once an app
// is active, after a good stage) stages the runner job DEFERRED, never failed, so the stage settles and the credential can
// issue; the next stage after it lands installs the job. The receipt is the same bytes either way (no new code).
test("no village-bridge.json: the runner job is deferred, the stage and receipt are unchanged, the bridge's arrival installs it",()=>{
  const withBridge=box();
  const reference=withBridge.stage([zzzbot,pair,autonomy]);
  expect(reference.status).toBe(0);
  const {home,stage,jobs}=box();
  const bridge=join(home,"village-bridge.json"), saved=readFileSync(bridge);
  unlinkSync(bridge);
  const first=stage([zzzbot,pair,autonomy]);
  expect(first.status).toBe(0);
  // The receipt the cp checks is byte for byte the one a box with its credential writes (files list the runner's
  // skill copies, which are staged), so the cp settles applied and last_good as for any good stage.
  expect(first.stdout).toBe(reference.stdout);
  expect(JSON.parse(readFileSync(join(home,"mini-apps.json"),"utf8")).apps.map((app:{id:string})=>app.id))
    .toEqual(["zzzbot","zzz-bridge",AUTONOMY_GATE]);
  // The pair job installs as before; no autonomy job and no shim.
  expect(jobs().map(job=>job.name)).toEqual(["Edge — zzz pairs"]);
  expect(existsSync(join(home,"scripts",AUTONOMY_JOB_SCRIPT))).toBe(false);
  for (const relative of AUTONOMY_FILES) expect(existsSync(join(home,"skills/zzzbot",relative))).toBe(true);
  expect(existsSync(bridge)).toBe(false);
  expect(stage([zzzbot,pair,autonomy],["--verify"]).status).toBe(0);
  // A re-run is idempotent: the same receipt, the same job store bytes.
  const store=readFileSync(join(home,"cron/jobs.json"));
  const again=stage([zzzbot,pair,autonomy]);
  expect(again.status).toBe(0);
  expect(again.stdout).toBe(reference.stdout);
  expect(readFileSync(join(home,"cron/jobs.json")).equals(store)).toBe(true);
  expect(stage([zzzbot,pair,autonomy],["--verify"]).status).toBe(0);
  // The credential lands: the read-back no longer passes (the job is now due), and the next stage installs it.
  writeFileSync(bridge,saved);
  expect(stage([zzzbot,pair,autonomy],["--verify"]).status).toBe(1);
  const installed=stage([zzzbot,pair,autonomy]);
  expect(installed.status).toBe(0);
  expect(installed.stdout).toBe(reference.stdout);
  expect(jobs().map(job=>job.name).sort()).toEqual([AUTONOMY_JOB_NAME,"Edge — zzz pairs"]);
  expect(jobs().find(job=>job.name===AUTONOMY_JOB_NAME)).toMatchObject({script:AUTONOMY_JOB_SCRIPT,
    schedule:{kind:"cron",expr:autonomySchedule(token)}});
  expect(readFileSync(join(home,"scripts",AUTONOMY_JOB_SCRIPT))).toEqual(readFileSync(join(repo,"skills/zzzbot/scripts",AUTONOMY_JOB_SCRIPT)));
  expect(stage([zzzbot,pair,autonomy],["--verify"]).status).toBe(0);
  // Then as any box with its credential: the same job store as the reference box, and a re-run keeps one job.
  expect(JSON.stringify(jobs().map(({id:_,...job})=>job))).toBe(JSON.stringify(withBridge.jobs().map(({id:_,...job})=>job)));
  expect(stage([zzzbot,pair,autonomy]).status).toBe(0);
  expect(jobs().filter(job=>job.name===AUTONOMY_JOB_NAME)).toHaveLength(1);
}, 60_000);

test("a deferred stage with no autonomy job makes no Hermes call",()=>{
  const {home,stage}=box();
  unlinkSync(join(home,"village-bridge.json"));
  const failing=join(home,"bin","fail-hermes");
  writeFileSync(failing,"#!/usr/bin/env bash\nexit 1\n");chmodSync(failing,0o755);
  expect(stage([zzzbot,autonomy],[],{HERMES_BIN:failing}).status).toBe(0);
  expect(existsSync(join(home,"cron/jobs.json"))).toBe(false);
  expect(stage([zzzbot,autonomy],["--verify"],{HERMES_BIN:failing}).status).toBe(0);
  expect(stage([zzzbot,autonomy],[],{HERMES_BIN:failing}).status).toBe(0);
}, 60_000);

test("the credential removed after the job is installed: the next stage removes the job and shim, keeps the files",()=>{
  const {home,stage,jobs}=box();
  expect(stage([zzzbot,autonomy]).status).toBe(0);
  expect(jobs().map(job=>job.name)).toEqual([AUTONOMY_JOB_NAME]);
  const bridge=join(home,"village-bridge.json"), saved=readFileSync(bridge);
  unlinkSync(bridge);
  // The job left in place is not the deferred state: the read-back fails until a stage removes it.
  expect(stage([zzzbot,autonomy],["--verify"]).status).toBe(1);
  expect(stage([zzzbot,autonomy]).status).toBe(0);
  expect(jobs()).toEqual([]);
  expect(existsSync(join(home,"scripts",AUTONOMY_JOB_SCRIPT))).toBe(false);
  for (const relative of AUTONOMY_FILES) expect(existsSync(join(home,"skills/zzzbot",relative))).toBe(true);
  expect(autonomyMarkers(home)).toBe(true);
  expect(stage([zzzbot,autonomy],["--verify"]).status).toBe(0);
  // A stale shim alone (no job) is not the deferred state either; the next stage removes it.
  writeFileSync(join(home,"scripts",AUTONOMY_JOB_SCRIPT),readFileSync(join(repo,"skills/zzzbot/scripts",AUTONOMY_JOB_SCRIPT)),{mode:0o700});
  expect(stage([zzzbot,autonomy],["--verify"]).status).toBe(1);
  expect(stage([zzzbot,autonomy]).status).toBe(0);
  expect(existsSync(join(home,"scripts",AUTONOMY_JOB_SCRIPT))).toBe(false);
  // Gate removed while deferred: the teardown removes the files, as for any box.
  expect(stage([zzzbot]).status).toBe(0);
  for (const relative of AUTONOMY_FILES) expect(existsSync(join(home,"skills/zzzbot",relative))).toBe(false);
  expect(autonomyMarkers(home)).toBe(false);
  expect(stage([zzzbot],["--verify"]).status).toBe(0);
  // And back on with the credential: installed in one stage.
  writeFileSync(bridge,saved);
  expect(stage([zzzbot,autonomy]).status).toBe(0);
  expect(jobs().map(job=>job.name)).toEqual([AUTONOMY_JOB_NAME]);
}, 60_000);

// review-b L35893 N1: the deferred read-back checks the job on its own, not only through the shim. A job left under the
// reserved name with no shim (a resident removed scripts/zzz_autonomy_runner.py) and no credential is not the deferred
// state, so --verify exits 1 until a stage removes the job.
test("deferred verify: a job with no shim and no credential is not the deferred state",()=>{
  const {home,stage,jobs}=box();
  expect(stage([zzzbot,autonomy]).status).toBe(0);
  expect(jobs().map(job=>job.name)).toEqual([AUTONOMY_JOB_NAME]);
  unlinkSync(join(home,"village-bridge.json"));
  unlinkSync(join(home,"scripts",AUTONOMY_JOB_SCRIPT));
  expect(stage([zzzbot,autonomy],["--verify"]).status).toBe(1);
  // Nothing was written by the read-back: the job is still there and still no shim.
  expect(jobs().map(job=>job.name)).toEqual([AUTONOMY_JOB_NAME]);
  expect(existsSync(join(home,"scripts",AUTONOMY_JOB_SCRIPT))).toBe(false);
  // The next stage removes the job; then the deferred read-back passes.
  expect(stage([zzzbot,autonomy]).status).toBe(0);
  expect(jobs()).toEqual([]);
  expect(stage([zzzbot,autonomy],["--verify"]).status).toBe(0);
}, 60_000);

test("a deferred stage whose stale job cannot be removed fails closed and the next stage finishes it",()=>{
  const {home,stage,jobs}=box();
  expect(stage([zzzbot,autonomy]).status).toBe(0);
  unlinkSync(join(home,"village-bridge.json"));
  const failing=join(home,"bin","fail-hermes");
  writeFileSync(failing,"#!/usr/bin/env bash\nexit 1\n");chmodSync(failing,0o755);
  expect(stage([zzzbot,autonomy],[],{HERMES_BIN:failing}).status).toBe(1);
  // As any failed stage: the gate is withdrawn, the inert job stays a marker with its files.
  expect(JSON.parse(readFileSync(join(home,"mini-apps.json"),"utf8")).apps.map((app:{id:string})=>app.id)).toEqual(["zzzbot"]);
  expect(jobs().map(job=>job.name)).toEqual([AUTONOMY_JOB_NAME]);
  expect(autonomyMarkers(home)).toBe(true);
  expect(stage([zzzbot,autonomy]).status).toBe(0);
  expect(jobs()).toEqual([]);
  expect(JSON.parse(readFileSync(join(home,"mini-apps.json"),"utf8")).apps.map((app:{id:string})=>app.id)).toEqual(["zzzbot",AUTONOMY_GATE]);
  expect(stage([zzzbot,autonomy],["--verify"]).status).toBe(0);
}, 60_000);

test("only an ABSENT credential defers: anything else at village-bridge.json still fails the stage closed",()=>{
  const cases: Array<[string,(path:string,home:string)=>void]>=[
    ["dangling symlink",(path,home)=>symlinkSync(join(home,"no-such-credential"),path)],
    ["symlink to a good file",(path,home)=>{writeFileSync(join(home,"elsewhere.json"),JSON.stringify({origin:"https://agents.edgecity.live",token,expiresAt:"2099-01-01T00:00:00Z"}));symlinkSync(join(home,"elsewhere.json"),path);}],
    ["directory",path=>mkdirSync(path)],
    ["not JSON",path=>writeFileSync(path,"{")],
    ["bad token",path=>writeFileSync(path,JSON.stringify({origin:"https://agents.edgecity.live",token:"avb_short",expiresAt:"2099-01-01T00:00:00Z"}))],
    ["oversize",path=>writeFileSync(path," ".repeat(2049))],
  ];
  for (const [,plant] of cases) {
    const {home,stage}=box();
    const bridge=join(home,"village-bridge.json");
    unlinkSync(bridge);
    plant(bridge,home);
    expect(stage([zzzbot,autonomy]).status).toBe(1);
    // What the failure leaves: the gate withdrawn (failClosedAutonomy), no job, no shim, zzzbot still published.
    expect(JSON.parse(readFileSync(join(home,"mini-apps.json"),"utf8")).apps.map((app:{id:string})=>app.id)).toEqual(["zzzbot"]);
    expect(existsSync(join(home,"cron/jobs.json"))).toBe(false);
    expect(existsSync(join(home,"scripts",AUTONOMY_JOB_SCRIPT))).toBe(false);
  }
}, 60_000);

test("a job of the reserved name with no id Hermes makes is refused before anything is written: no second job, no shim",()=>{
  for (const id of [undefined,null,""]) {
    const {home,stage,jobs}=box();
    mkdirSync(join(home,"cron"));
    const row={...(id===undefined?{}:{id}),name:AUTONOMY_JOB_NAME,enabled:false};
    writeFileSync(join(home,"cron/jobs.json"),JSON.stringify({jobs:[row]}));
    expect(stage([zzzbot,autonomy]).status).toBe(1);
    expect(jobs()).toEqual([row]);
    expect(existsSync(join(home,"scripts",AUTONOMY_JOB_SCRIPT))).toBe(false);
  }
}, 60_000);

test("a job an install left paused half-way through its update runs again at the next one; one paused for any other reason stays paused",()=>{
  const {home,stage,jobs}=box();
  mkdirSync(join(home,"av-events"));
  writeFileSync(join(home,"av-events/post-village-policy.json"),'{"version":1,"enabled":["zzz_event_autonomy"]}');
  expect(stage([zzzbot,autonomy]).status).toBe(0);
  const id=jobs()[0].id;
  for (const [paused_reason,enabled] of [[null,false],["Configuring ZZZ tool scope",false],[ZZZ_UPDATING_REASON,true]] as const) {
    writeFileSync(join(home,"cron/jobs.json"),JSON.stringify({jobs:[{...jobs()[0],enabled:false,state:"paused",paused_reason}]}));
    expect(stage([zzzbot,autonomy]).status).toBe(0);
    expect(jobs()).toHaveLength(1); expect(jobs()[0]).toMatchObject({id,enabled});
  }
}, 60_000);

test("v3-10 sleep mode: a previously enabled ZZZ event autonomy job stays on the ticker only with the policy's own key, whatever the clock; sleep mode off as before",()=>{
  const {home,stage,jobs}=box();
  expect(stage([zzzbot,autonomy]).status).toBe(0);
  const id=jobs()[0].id;
  const store=join(home,"cron/jobs.json");
  const enable=()=>{ const doc=JSON.parse(readFileSync(store,"utf8")); doc.jobs[0].enabled=true; writeFileSync(store,JSON.stringify(doc)); };
  setSystemTime(new Date(Date.parse("2026-11-01T18:30:00Z")-86_400_000));
  try {
    enable(); reconcileOwner(home); expect(jobs()[0]).toMatchObject({id,enabled:true});
    process.env.AV_SLEEP_MODE="1";
    enable(); reconcileOwner(home); expect(jobs()[0]).toMatchObject({id,enabled:false});
    mkdirSync(join(home,"av-events"),{recursive:true});
    writeFileSync(join(home,"av-events/post-village-policy.json"),'{"version":1,"enabled":["zzz_event_autonomy"]}');
    enable(); reconcileOwner(home); expect(jobs()[0]).toMatchObject({id,enabled:true});
  } finally {
    setSystemTime();
    delete process.env.AV_SLEEP_MODE;
  }
}, 60_000);
