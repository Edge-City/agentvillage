/**
 * The box image's root-owned job policy (v3 O4; skills/index-network/scripts/post-village-policy.ts
 * IMAGE_POLICY_FILE): when the file exists it is the only policy, checked as the community record is (root's regular
 * file, no write bit for group or others, at most 4096 bytes, not a link) and parsed as today's shape; anything else
 * refuses every covered job, and the agent's own home file is not read. With no file, today's reader, byte for byte.
 * Tests point the image path at a file of their own, owned by this process (the hook's owner).
 * post-village-image-policy-vectors.json holds the cases both readers must answer alike; the Python reader's test
 * (plugins/village-bridge/tests/test_post_village_policy.py) reads the same file.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  IMAGE_POLICY_FILE,
  INDIA_END_MS,
  POST_VILLAGE_KEYS,
  postVillageAllowed,
  postVillageImagePolicyPresent,
  postVillagePolicyPath,
  postVillageRuntimeAllowed,
  readPostVillagePolicy,
  usePostVillageImageFileForTests,
} from "../post-village-policy";
import { main as policyMain } from "../../../../install/post_village_policy";
import { fireRefusal } from "../../../../install/sleep";

const me = process.geteuid!();
const AFTER = new Date(INDIA_END_MS + 86_400_000);
const ALL = JSON.stringify({ version: 1, enabled: [...POST_VILLAGE_KEYS] });
let root: string;
let home: string;
let image: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "av-test-image-policy-"));
  home = join(root, "home");
  mkdirSync(join(home, "av-events"), { recursive: true });
  mkdirSync(join(home, "cron"));
  writeFileSync(join(home, "cron/jobs.json"), JSON.stringify({ jobs: [] }));
  mkdirSync(join(root, "opt-av-box"));
  image = join(root, "opt-av-box", "post-village-policy.json");
  usePostVillageImageFileForTests(image, me);
});
afterEach(() => {
  usePostVillageImageFileForTests();
  rmSync(root, { recursive: true, force: true });
});

const writeImage = (text: string, mode = 0o644) => {
  writeFileSync(image, text);
  chmodSync(image, mode);
};
const homeFile = () => postVillagePolicyPath(home);

/**
 * Whether reading the policy now reads the home file: its access time is set well before its modified time, and a
 * read of the file moves it (relatime and strictatime both do; the detector's own control below proves it works on
 * this filesystem, and fails loudly on one that never updates access times).
 */
function readsHomeFile(read: () => unknown): boolean {
  const mtime = statSync(homeFile()).mtime;
  const old = new Date(mtime.getTime() - 86_400_000);
  utimesSync(homeFile(), old, mtime);
  read();
  return statSync(homeFile()).atimeMs !== old.getTime();
}

test("the constant and the hook's default", () => {
  expect(IMAGE_POLICY_FILE).toBe("/opt/av-box/post-village-policy.json");
});

test("no image file (the file or its folder absent): the reader's results equal today's for a missing, ok and invalid home file", () => {
  for (const missing of [image, join(root, "no-such-folder", "post-village-policy.json")]) {
    usePostVillageImageFileForTests(missing, me);
    expect(postVillageImagePolicyPresent()).toBe(false);
    rmSync(homeFile(), { force: true });
    expect(JSON.stringify(readPostVillagePolicy(home))).toBe('{"status":"missing"}');
    writeFileSync(homeFile(), '{"version":1,"enabled":["daily_digest","welcome_seed"]}');
    expect(JSON.stringify(readPostVillagePolicy(home))).toBe('{"status":"ok","policy":{"version":1,"enabled":["daily_digest","welcome_seed"]}}');
    expect(readPostVillagePolicy(home)).toStrictEqual({ status: "ok", policy: { version: 1, enabled: ["daily_digest", "welcome_seed"] } });
    writeFileSync(homeFile(), '{"version":1,"enabled":["nope"]}');
    expect(JSON.stringify(readPostVillagePolicy(home))).toBe('{"status":"invalid"}');
    expect(readPostVillagePolicy(home)).toStrictEqual({ status: "invalid" });
  }
});

test("the detector's control: with no image file the home file is read", () => {
  usePostVillageImageFileForTests(join(root, "absent.json"), me);
  writeFileSync(homeFile(), ALL);
  expect(readsHomeFile(() => readPostVillagePolicy(home))).toBe(true);
});

test("an image file that passes is the only policy: it overrides a home file that enables everything, which is not read", () => {
  writeFileSync(homeFile(), ALL);
  writeImage('{"version":1,"enabled":["daily_digest","pending_alert"]}');
  expect(postVillageImagePolicyPresent()).toBe(true);
  expect(readPostVillagePolicy(home)).toStrictEqual({ status: "ok", policy: { version: 1, enabled: ["daily_digest", "pending_alert"] }, source: "image" });
  for (const key of POST_VILLAGE_KEYS) expect(postVillageAllowed(home, key, AFTER)).toBe(key === "daily_digest" || key === "pending_alert");
  expect(postVillageRuntimeAllowed(home, "daily_digest", AFTER)).toBe(true);
  expect(postVillageRuntimeAllowed(home, "negotiation_summary", AFTER)).toBe(false);
  expect(readsHomeFile(() => {
    readPostVillagePolicy(home);
    for (const key of POST_VILLAGE_KEYS) postVillageAllowed(home, key, AFTER);
  })).toBe(false);
  // Every key off in the image file: every covered job refused, whatever the home file says.
  writeImage('{"version":1,"enabled":[]}');
  for (const key of POST_VILLAGE_KEYS) expect(postVillageAllowed(home, key, AFTER)).toBe(false);
});

/** Each way the image file fails: [name, set it up]. */
const BAD: [string, () => void][] = [
  ["owned by another uid", () => { writeImage(ALL); usePostVillageImageFileForTests(image, me + 1); }],
  ["group-writable", () => writeImage(ALL, 0o664)],
  ["other-writable", () => writeImage(ALL, 0o646)],
  ["a link to a good file", () => { const real = join(root, "real.json"); writeFileSync(real, ALL); chmodSync(real, 0o644); symlinkSync(real, image); }],
  ["a directory", () => mkdirSync(image)],
  ["over 4096 bytes", () => writeImage(`{"version":1,"enabled":["daily_digest"]}${" ".repeat(4100)}`)],
  ["bad JSON", () => writeImage('{"version":1,"enabled":["daily_digest"]')],
  ["an unknown key", () => writeImage('{"version":1,"enabled":["daily_digest","everything"]}')],
  ["a duplicate key", () => writeImage('{"version":1,"enabled":[],"enabled":["daily_digest"]}')],
  ["the nine-booleans shape", () => writeImage(JSON.stringify(Object.fromEntries(POST_VILLAGE_KEYS.map((key) => [key, true]))))],
  ["empty", () => writeImage("")],
  ["a byte order mark", () => writeImage(`﻿${ALL}`)],
];

for (const [name, setUp] of BAD) {
  test(`an image file that fails (${name}) refuses every covered job, and the home file that enables everything is not read`, () => {
    writeFileSync(homeFile(), ALL);
    setUp();
    expect(postVillageImagePolicyPresent()).toBe(true);
    expect(readPostVillagePolicy(home)).toStrictEqual({ status: "invalid", source: "image" });
    for (const key of POST_VILLAGE_KEYS) {
      expect(postVillageAllowed(home, key, AFTER)).toBe(false);
      expect(postVillageRuntimeAllowed(home, key, AFTER)).toBe(false);
    }
    expect(readsHomeFile(() => {
      readPostVillagePolicy(home);
      for (const key of POST_VILLAGE_KEYS) postVillageRuntimeAllowed(home, key, AFTER);
    })).toBe(false);
  });
}

test("an lstat error other than ENOENT (a file where the folder should be) counts as there, and invalid", () => {
  writeFileSync(homeFile(), ALL);
  const notDir = join(root, "a-file");
  writeFileSync(notDir, "x");
  usePostVillageImageFileForTests(join(notDir, "post-village-policy.json"), me);
  expect(postVillageImagePolicyPresent()).toBe(true);
  expect(readPostVillagePolicy(home)).toStrictEqual({ status: "invalid", source: "image" });
  expect(readsHomeFile(() => readPostVillagePolicy(home))).toBe(false);
});

// ── the shared vectors: the Python reader's test (plugins/village-bridge/tests/test_post_village_policy.py) reads the same file ──

type ImageVector = {
  name: string;
  image: { kind: string; text?: string; base64?: string; pad_to?: number; mode?: string; owner?: "hook" | "other"; skip_as_root?: boolean };
  home: "all" | "invalid" | "missing";
  want: { status: "ok" | "invalid" | "missing"; enabled?: string[]; source: "image" | null; home_read: boolean | null };
};
const VECTORS = JSON.parse(readFileSync(join(import.meta.dir, "post-village-image-policy-vectors.json"), "utf8")) as {
  home_all: string;
  home_invalid: string;
  cases: ImageVector[];
};

test("the shared vectors' home file enables every key, so a wrong fallback shows", () => {
  expect(JSON.parse(VECTORS.home_all)).toEqual({ version: 1, enabled: [...POST_VILLAGE_KEYS] });
  expect(VECTORS.cases.length).toBeGreaterThan(0);
});

/** Puts the vector's image file (or its absence) at `image`, and points the hook at the path it reads. */
function placeImage(spec: ImageVector["image"]): void {
  const mode = parseInt(spec.mode ?? "0644", 8);
  let path = image;
  if (spec.kind === "file") {
    let bytes = spec.base64 !== undefined ? Buffer.from(spec.base64, "base64") : Buffer.from(spec.text!, "utf8");
    if (spec.pad_to !== undefined) bytes = Buffer.concat([bytes, Buffer.alloc(spec.pad_to - bytes.length, 0x20)]);
    writeFileSync(image, bytes);
    chmodSync(image, mode);
  } else if (spec.kind === "link_to_valid") {
    const real = join(root, "real.json");
    writeFileSync(real, spec.text!);
    chmodSync(real, 0o644);
    symlinkSync(real, image);
  } else if (spec.kind === "dangling_link") {
    symlinkSync(join(root, "no-such-target.json"), image);
  } else if (spec.kind === "directory") {
    mkdirSync(image);
  } else if (spec.kind === "fifo") {
    expect(spawnSync("mkfifo", [image]).status).toBe(0);
    chmodSync(image, mode);
  } else if (spec.kind === "not_a_directory") {
    writeFileSync(join(root, "a-file"), "x");
    path = join(root, "a-file", "post-village-policy.json");
  } else if (spec.kind === "missing_folder") {
    path = join(root, "no-such-folder", "post-village-policy.json");
  } else if (spec.kind !== "missing") {
    throw new Error(`unknown image kind ${spec.kind}`);
  }
  usePostVillageImageFileForTests(path, spec.owner === "other" ? me + 1 : me);
}

for (const c of VECTORS.cases) {
  test.skipIf(Boolean(c.image.skip_as_root) && me === 0)(`shared vector: ${c.name}`, () => {
    if (c.home === "all") writeFileSync(homeFile(), VECTORS.home_all);
    else if (c.home === "invalid") writeFileSync(homeFile(), VECTORS.home_invalid);
    placeImage(c.image);
    const source = c.want.source === "image" ? { source: "image" } : {};
    const want = c.want.status === "ok"
      ? { status: "ok", policy: { version: 1, enabled: c.want.enabled }, ...source }
      : { status: c.want.status, ...source };
    expect(readPostVillagePolicy(home)).toStrictEqual(want as ReturnType<typeof readPostVillagePolicy>);
    expect(postVillageImagePolicyPresent()).toBe(c.want.source === "image");
    for (const key of POST_VILLAGE_KEYS) {
      const allowed = c.want.status === "ok" && c.want.enabled!.includes(key);
      expect([key, postVillageAllowed(home, key, AFTER)]).toEqual([key, allowed]);
      expect([key, postVillageRuntimeAllowed(home, key, AFTER)]).toEqual([key, allowed]);
    }
    if (c.want.home_read !== null) {
      expect(readsHomeFile(() => {
        readPostVillagePolicy(home);
        for (const key of POST_VILLAGE_KEYS) postVillageRuntimeAllowed(home, key, AFTER);
      })).toBe(c.want.home_read);
    }
  });
}

// ── the operator command ──

async function run(argv: string[]): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const log = console.log, error = console.error;
  console.log = (line: unknown) => void out.push(String(line));
  console.error = (line: unknown) => void err.push(String(line));
  try {
    return { code: await policyMain(argv), out, err };
  } finally {
    console.log = log;
    console.error = error;
  }
}

const STATUS_TODAY =
  '{"policy":"ok","jobs":[{"key":"daily_digest","allowed":true,"reason":"policy-allows-existing-gates-still-required"},'
  + '{"key":"opportunity_midday","allowed":false,"reason":"post-village-disabled"},'
  + '{"key":"opportunity_evening","allowed":false,"reason":"post-village-disabled"},'
  + '{"key":"negotiation_summary","allowed":false,"reason":"post-village-disabled"},'
  + '{"key":"pending_alert","allowed":false,"reason":"post-village-disabled"},'
  + '{"key":"zzz_pairs","allowed":false,"reason":"post-village-disabled"},'
  + '{"key":"zzz_event_autonomy","allowed":false,"reason":"post-village-disabled"},'
  + '{"key":"zzz_owner_repeating","allowed":false,"reason":"post-village-disabled"},'
  + '{"key":"welcome_seed","allowed":true,"reason":"policy-allows-existing-gates-still-required"}]}';

test("status with no image file: exactly today's line", async () => {
  writeFileSync(homeFile(), '{"version":1,"enabled":["daily_digest","welcome_seed"]}');
  expect(await run(["status", "--home", home])).toEqual({ code: 0, out: [STATUS_TODAY], err: [] });
});

test("status with the image file: the image's policy, with source image", async () => {
  writeFileSync(homeFile(), ALL);
  writeImage('{"version":1,"enabled":["daily_digest","welcome_seed"]}');
  const result = await run(["status", "--home", home]);
  expect(result).toEqual({ code: 0, out: [STATUS_TODAY.replace('{"policy":"ok",', '{"policy":"ok","source":"image",')], err: [] });
  writeImage(ALL, 0o666);
  const bad = await run(["status", "--home", home]);
  expect(bad.code).toBe(2);
  expect(JSON.parse(bad.out[0]!)).toMatchObject({ policy: "invalid", source: "image" });
  expect(JSON.parse(bad.out[0]!).jobs.every((job: { allowed: boolean }) => !job.allowed)).toBe(true);
});

test("set (and recipe) with the image file there, whatever its state: exit 2 managed-by-image, nothing written", async () => {
  for (const setUp of [() => writeImage('{"version":1,"enabled":[]}'), () => writeImage("not json", 0o666), () => mkdirSync(image)]) {
    rmSync(image, { recursive: true, force: true });
    setUp();
    rmSync(homeFile(), { force: true });
    expect(await run(["set", "--home", home, "--job", "daily_digest", "--enabled", "true"])).toEqual({ code: 2, out: [], err: ["post-village-policy: managed-by-image"] });
    expect(existsSync(homeFile())).toBe(false);
    expect(await run(["recipe", "--home", home, "--community", "mox"])).toEqual({ code: 2, out: [], err: ["post-village-policy: managed-by-image"] });
    expect(existsSync(homeFile())).toBe(false);
    writeFileSync(homeFile(), '{"version":1,"enabled":[]}');
    expect((await run(["set", "--home", home, "--job", "daily_digest", "--enabled", "true"])).code).toBe(2);
    expect(readFileSync(homeFile(), "utf8")).toBe('{"version":1,"enabled":[]}');
  }
  // With no image file, set works as before.
  rmSync(image, { recursive: true, force: true });
  rmSync(homeFile(), { force: true });
  expect((await run(["set", "--home", home, "--job", "daily_digest", "--enabled", "true"])).code).toBe(0);
  expect(readFileSync(homeFile(), "utf8")).toBe('{"version":1,"enabled":["daily_digest"]}\n');
});

// ── fire's gate ──

test("fire's gate (sleep.ts fireRefusal) refuses a covered job through an invalid image file, with no code of its own", () => {
  writeFileSync(homeFile(), ALL);
  const job = { id: "aaaaaaaaaaaa", name: "Edge — daily digest", enabled: false };
  // Control: no image file, the home file allows it, so the policy gate passes (the next gate speaks).
  usePostVillageImageFileForTests(join(root, "absent.json"), me);
  expect(fireRefusal(home, "brief", job, {}, AFTER)).not.toBe("post-village-disabled");
  usePostVillageImageFileForTests(image, me);
  writeImage(ALL, 0o664);
  expect(fireRefusal(home, "brief", job, {}, AFTER)).toBe("post-village-disabled");
  expect(fireRefusal(home, "negotiation", job, {}, AFTER)).toBe("post-village-disabled");
  writeImage('{"version":1,"enabled":["negotiation_summary"]}');
  expect(fireRefusal(home, "brief", job, {}, AFTER)).toBe("post-village-disabled");
});
