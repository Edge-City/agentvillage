/**
 * Writes install/shipped_skill_texts.ts: the sha256 of every text this repository's history holds of the files of the
 * skills an install may take away (install/community_skills.ts SERVICE_SKILLS). An install removes such a file only
 * when it is one of these texts. Run it after changing one of those files, commit the change, and commit the list with it:
 *
 *   bun scripts/shipped-skill-texts.ts
 *
 * The list only grows: what it already holds stays, so a shallow checkout loses nothing.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { NO_TELEGRAM_PHRASES } from "../install/box_place";
import { ENTRY_ONLY_SKILLS, SERVICE_SKILLS } from "../install/community_skills";
import { SHIPPED_SKILL_TEXTS } from "../install/shipped_skill_texts";

const REPO = join(import.meta.dir, "..");
const sha = (text: string | Buffer): string => createHash("sha256").update(text).digest("hex");

/** The digests one shipped text of `file` can stand for on a box: itself, and with its Telegram words left out. */
export function digestsOf(file: string, bytes: Buffer): string[] {
  let text = bytes.toString("utf8");
  for (const phrase of NO_TELEGRAM_PHRASES[`skills/${file}`] ?? []) text = text.split(phrase.today).join(phrase.placed("", ""));
  return [...new Set([sha(bytes), sha(text)])];
}

function git(...args: string[]): Buffer {
  const run = Bun.spawnSync({ cmd: ["git", ...args], cwd: REPO, stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(`git ${args[0]} failed`);
  return run.stdout as Buffer;
}

export function fromHistory(): Record<string, string[]> {
  const found = new Map<string, Set<string>>(Object.entries(SHIPPED_SKILL_TEXTS).map(([file, list]) => [file, new Set(list)]));
  const add = (file: string, bytes: Buffer): void => {
    const list = found.get(file) ?? new Set<string>();
    for (const digest of digestsOf(file, bytes)) list.add(digest);
    found.set(file, list);
  };
  for (const name of SERVICE_SKILLS) {
    const path = (ENTRY_ONLY_SKILLS as readonly string[]).includes(name) ? `skills/${name}/SKILL.md` : `skills/${name}`;
    // Every blob a commit put there: "<mode> <mode> <old> <new> <status>\t<path>".
    for (const line of git("log", "--full-history", "-m", "--format=", "--raw", "--no-abbrev", "--no-renames", "HEAD", "--", path).toString().split("\n")) {
      const row = /^:\d+ (\d+) [0-9a-f]+ ([0-9a-f]+) [AMT]\t(.+)$/.exec(line);
      if (row && row[1] !== "120000") add(row[3]!.slice("skills/".length), git("cat-file", "blob", row[2]!));
    }
    for (const file of git("ls-files", "--", path).toString().split("\n").filter(Boolean)) add(file.slice("skills/".length), readFileSync(join(REPO, file)));
  }
  return Object.fromEntries([...found].sort(([a], [b]) => (a < b ? -1 : 1)).map(([file, list]) => [file, [...list].sort()]));
}

if (import.meta.main) {
  const texts = fromHistory();
  writeFileSync(join(REPO, "install", "shipped_skill_texts.ts"),
    "/** Written by scripts/shipped-skill-texts.ts (what it is for and when to run it are there). Paths are under skills/. */\n"
    + `export const SHIPPED_SKILL_TEXTS: Readonly<Record<string, readonly string[]>> = ${JSON.stringify(texts, null, 2)};\n`);
  console.log(`${Object.keys(texts).length} files, ${Object.values(texts).flat().length} texts`);
}
