/**
 * COMMUNITY AUDIENCE (v3 O2a): community.ts communityAudience, the TypeScript twin of the Python
 * community_audience() copies, and the Index reader (context-tags.ts) on a box of another community.
 * The file is the test's own (owned by this user; the real one is root's at /opt/av-box/community.json).
 * No file: Edge City India 2026, the very constants of today. Synthetic lines only.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { COMMUNITY_FILE, DEFAULT_AUDIENCE, communityAudience, useCommunityFileForTests } from "../community";
import {
  CONTEXT_TAGS_MARK,
  ITEM_LINE_SOURCE,
  MARK_VISIBILITY,
  VISIBILITY_EDGE_CITY_INDIA_2026,
  VISIBILITY_PRIVATE,
  boxAudienceId,
  boxItemLine,
  boxMarks,
  markVisibility,
  parseContextLine,
  parseContextTags,
  statedItems,
} from "../context-tags";

const VECTORS = JSON.parse(readFileSync(join(import.meta.dir, "community-audience-vectors.json"), "utf8")) as {
  default: [string, string];
  cases: { name: string; body: string | null; pad?: number; want: "default" | [string, string] | null }[];
};
const MOX = { audienceId: "agentvillage/mox2026", shareLabel: "Mox 2026" };
const RECORD = JSON.stringify({ version: 1, audience_id: MOX.audienceId, share_label: MOX.shareLabel }) + "\n";
const uid = process.getuid!();
const dirs: string[] = [];
function fileWith(body: string | null, mode = 0o644): string {
  const dir = mkdtempSync(join(tmpdir(), "av-audience-"));
  dirs.push(dir);
  const path = join(dir, "community.json");
  if (body !== null) {
    writeFileSync(path, body);
    chmodSync(path, mode);
  }
  return path;
}
afterEach(() => {
  useCommunityFileForTests();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ENTRY = `${CONTEXT_TAGS_MARK}\nHere to:\n- Kelp sensors (you, agentvillage/mox2026)\n- Tide tables (you, village)\n` +
  "- Goa beaches (you, agentvillage/edgecityindia2026)\n- Quiet aim (you, private)\n";

describe("communityAudience", () => {
  test("the real path is fixed, root's, and absent here: Edge City India 2026", () => {
    expect(COMMUNITY_FILE).toBe("/opt/av-box/community.json");
    expect(communityAudience()).toBe(DEFAULT_AUDIENCE);
    expect([DEFAULT_AUDIENCE.audienceId, DEFAULT_AUDIENCE.shareLabel]).toEqual(VECTORS.default);
  });

  test("the shared cases give what the Python copies give", () => {
    for (const c of VECTORS.cases) {
      useCommunityFileForTests(fileWith(c.body === null ? null : c.body + " ".repeat(c.pad ?? 0)), uid);
      const got = communityAudience();
      const want = c.want === "default" ? VECTORS.default : c.want;
      expect([c.name, got && [got.audienceId, got.shareLabel]]).toEqual([c.name, want]);
    }
  });

  test.each([
    ["writable by the group", (p: string) => chmodSync(p, 0o664)],
    ["writable by others", (p: string) => chmodSync(p, 0o646)],
    // root reads a 0000 file
    ...(uid === 0 ? [] : [["unreadable", (p: string) => chmodSync(p, 0o000)] as [string, (p: string) => void]]),
  ] as [string, (p: string) => void][])("a file %s is unusable", (_name, spoil) => {
    const path = fileWith(RECORD);
    spoil(path);
    useCommunityFileForTests(path, uid);
    expect(communityAudience()).toBeNull();
  });

  test("someone else's file, a link and a directory are unusable", () => {
    useCommunityFileForTests(fileWith(RECORD), uid + 1);
    expect(communityAudience()).toBeNull();
    const link = fileWith(null);
    symlinkSync(fileWith(RECORD), link);
    useCommunityFileForTests(link, uid);
    expect(communityAudience()).toBeNull();
    const dir = fileWith(null);
    mkdirSync(dir);
    useCommunityFileForTests(dir, uid);
    expect(communityAudience()).toBeNull();
  });
});

describe("context-tags on the box's community", () => {
  test("unset: the very constants of today", () => {
    expect(boxAudienceId()).toBe(VISIBILITY_EDGE_CITY_INDIA_2026);
    expect(boxMarks(boxAudienceId())).toBe(MARK_VISIBILITY);
    expect(boxItemLine(boxAudienceId()).source).toBe(ITEM_LINE_SOURCE);
    expect(parseContextLine("- Kelp sensors (you, agentvillage/mox2026)")).toMatchObject({ mark: null, visibility: VISIBILITY_PRIVATE });
    expect(statedItems(parseContextTags(ENTRY), "here")).toEqual(["Tide tables", "Goa beaches"]);
  });

  test("a Mox box takes Mox's marks and never India's", () => {
    useCommunityFileForTests(fileWith(RECORD), uid);
    expect(parseContextLine("- Kelp sensors (you, agentvillage/mox2026)")).toEqual({
      text: "Kelp sensors", marker: "you", mark: "agentvillage/mox2026", visibility: "agentvillage/mox2026",
    });
    expect(parseContextLine("- Tide tables (you, public)")!.visibility).toBe(MOX.audienceId);
    expect(parseContextLine("- Goa beaches (you, agentvillage/edgecityindia2026)")).toMatchObject({ mark: null, visibility: VISIBILITY_PRIVATE });
    expect(markVisibility("village", false)).toBe(MOX.audienceId);
    expect(markVisibility("village", true)).toBe(VISIBILITY_PRIVATE);
    expect(statedItems(parseContextTags(ENTRY), "here")).toEqual(["Kelp sensors", "Tide tables"]);
  });

  test("an unusable community file: no marked item is stated", () => {
    useCommunityFileForTests(fileWith("{}"), uid);
    expect(boxAudienceId()).toBeNull();
    expect(markVisibility("public", false)).toBe(VISIBILITY_PRIVATE);
    expect(parseContextLine("- Tide tables (you, village)")!.visibility).toBe(VISIBILITY_PRIVATE);
    expect(statedItems(parseContextTags(ENTRY), "here")).toEqual([]);
  });
});
