/**
 * AUDIENCE SETS, fail closed on an old box (lead L71716, condition 1 on ov#647; Carter 3 Dec: a line may later
 * be assigned to one, none or several communities). context-tags.ts is Index's TypeScript reader of the
 * resident's Context tags. A card line whose mark names several ids, or an id other than the box's own, is
 * never a stated item, whatever a later grammar means by it: an old box cannot know that grammar, so even a set
 * that holds the box's own id is Private here. Each case of community-audience-vectors.json `fail_closed`
 * (shared with the Python readers: plugins/village-memory/tests/test_audience_sets_fail_closed.py) is read on
 * an India box (no file) and on a box whose file names the Mox stand-in, in an entry with no mark the reader
 * knows (the path where an unknown mark is read as words) and beside a known mark. Synthetic lines only.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { communityAudience, DEFAULT_AUDIENCE, useCommunityFileForTests } from "../community";
import {
  CONTEXT_GROUP_HEADINGS,
  CONTEXT_TAGS_MARK,
  type ContextGroup,
  VISIBILITY_PRIVATE,
  contextInterests,
  contextPreferences,
  parseContextLine,
  parseContextTags,
  statedItems,
} from "../context-tags";

type Box = "india" | "mox";
const VECTORS = JSON.parse(readFileSync(join(import.meta.dir, "community-audience-vectors.json"), "utf8")) as {
  fail_closed: {
    boxes: { india: null; mox: [string, string] };
    item_lines: { name: string; line: string; want: Record<Box, "private" | "stated"> }[];
  };
};
const CASES = VECTORS.fail_closed.item_lines;
const MOX = VECTORS.fail_closed.boxes.mox;
const BOXES: Box[] = ["india", "mox"];
const PROBE = "Probe item";
const NEIGHBOUR = "- Unmarked neighbour (you)";
const ANCHOR = "- Anchor item (you, village)";
const GROUPS = Object.keys(CONTEXT_GROUP_HEADINGS) as ContextGroup[];

const dirs: string[] = [];
function onBox(box: Box): void {
  const dir = mkdtempSync(join(tmpdir(), "av-sets-"));
  dirs.push(dir);
  const path = join(dir, "community.json");
  if (box === "mox") {
    writeFileSync(path, JSON.stringify({ version: 1, audience_id: MOX[0], share_label: MOX[1] }) + "\n");
    chmodSync(path, 0o644);
  }
  useCommunityFileForTests(path, process.getuid!());
  const got = communityAudience();
  expect(got && [got.audienceId, got.shareLabel]).toEqual(box === "mox" ? MOX : [DEFAULT_AUDIENCE.audienceId, DEFAULT_AUDIENCE.shareLabel]);
}
afterEach(() => {
  useCommunityFileForTests();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The line in an entry with no sections note and no mark the reader knows, beside an unmarked line. */
const alone = (line: string) => [CONTEXT_TAGS_MARK, "Kept by the Agent Village app from what the person shared.", "Here to:", line, NEIGHBOUR].join("\n");
/** The line beside a mark every box knows (`village`: the box's own). */
const beside = (line: string) => [CONTEXT_TAGS_MARK, "Here to:", ANCHOR, line, NEIGHBOUR].join("\n");
/** Every stated item of every group, and the interests and preferences built from them. */
function stated(entry: string): string[] {
  const tags = parseContextTags(entry);
  return [...GROUPS.flatMap((g) => statedItems(tags, g)), ...contextInterests(tags), ...contextPreferences(tags)];
}

test("the shared cases are not vacuous", () => {
  const wants = CASES.flatMap((c) => BOXES.map((b) => c.want[b]));
  expect(wants.filter((w) => w === "stated").length).toBeGreaterThanOrEqual(4);
  expect(wants.filter((w) => w === "private").length).toBeGreaterThanOrEqual(60);
  for (const c of CASES) expect(c.line.startsWith(`- ${PROBE} (`)).toBe(true);
});

describe.each(BOXES)("context-tags.ts on the %s box", (box) => {
  test("beside a known mark: a set or another community's id is never a stated item, even a set holding the box's own id (old box cannot know the grammar)", () => {
    onBox(box);
    for (const c of CASES) {
      const got = stated(beside(c.line));
      expect([c.name, got.includes("Anchor item")]).toEqual([c.name, true]);
      expect([c.name, got.some((s) => s.includes(PROBE))]).toEqual([c.name, c.want[box] === "stated"]);
    }
  });

  test("an unknown mark read as words never makes a set or another community's id a stated item (old box cannot know the grammar)", () => {
    onBox(box);
    for (const c of CASES) {
      const got = stated(alone(c.line));
      expect([c.name, got.some((s) => s.includes(PROBE))]).toEqual([c.name, c.want[box] === "stated"]);
      // such a line is a mark this box does not know: its entry is a marked entry, so its unmarked line is Private
      expect([c.name, got.includes("Unmarked neighbour")]).toEqual([c.name, false]);
      if (c.want[box] === "private") expect([c.name, parseContextLine(c.line)!.visibility]).toEqual([c.name, VISIBILITY_PRIVATE]);
    }
  });

  test("an entry with no such mark reads as before: unmarked items and parentheses that are no marker tail stay stated", () => {
    onBox(box);
    const entry = [CONTEXT_TAGS_MARK, "Here to:", "- Plain one (you)", "- Plain two", "- Plain three (with friends, outdoors)", "- Plain four (setup)"].join("\n");
    expect(statedItems(parseContextTags(entry), "here")).toEqual(["Plain one", "Plain two", "Plain three (with friends, outdoors)", "Plain four"]);
    expect(parseContextTags(entry).groups.here.every((item) => item.visibility === undefined)).toBe(true);
  });
});

/**
 * A community file that is there but unusable (review S1): communityAudience() is null, and a wholly unmarked
 * entry (shared as on main on a box whose community is known) states nothing either. "a v2 record" is the shape a
 * later box record takes (several communities): an old reader reads it as null, so the box shares nothing.
 */
const UNUSABLE: [string, string, number][] = [
  ["group-writable", JSON.stringify({ version: 1, audience_id: MOX[0], share_label: MOX[1] }), 0o666],
  ["bad JSON", "{", 0o644],
  ["an extra key", JSON.stringify({ version: 1, audience_id: MOX[0], share_label: MOX[1], x: 1 }), 0o644],
  ["a v2 record", JSON.stringify({ version: 2, communities: [{ audience_id: MOX[0], share_label: MOX[1] }] }), 0o644],
];
const UNMARKED = [CONTEXT_TAGS_MARK, "Kept by the Agent Village app from what the person shared.", "Here to:",
  "- Secret unmarked goal (you)", "- Setup goal (setup)", "- Plain goal", "Preferences:", "- Short replies (you)",
  "Can offer:", "- Soldering help (gift 3c6438)"].join("\n");
const UNMARKED_WORDS = ["Secret unmarked goal", "Setup goal", "Plain goal", "Short replies", "Soldering help"];

describe.each(BOXES)("context-tags.ts, a wholly unmarked entry on the %s box", (box) => {
  test("reads as on main: its items are stated", () => {
    onBox(box);
    const got = stated(UNMARKED);
    for (const words of ["Secret unmarked goal", "Setup goal", "Plain goal", "Short replies"]) expect([words, got.includes(words)]).toEqual([words, true]);
  });
});

describe.each(UNUSABLE)("context-tags.ts on a box whose community file is unusable (%s)", (_how, body, mode) => {
  test("a wholly unmarked entry states nothing: no stated item, interest or preference", () => {
    const dir = mkdtempSync(join(tmpdir(), "av-sets-"));
    dirs.push(dir);
    const path = join(dir, "community.json");
    writeFileSync(path, body);
    chmodSync(path, mode);
    useCommunityFileForTests(path, process.getuid!());
    expect(communityAudience()).toBeNull();
    const got = stated(UNMARKED);
    for (const words of UNMARKED_WORDS) expect([words, got.some((s) => s.includes(words))]).toEqual([words, false]);
    expect(got).toEqual([]);
  });
});
