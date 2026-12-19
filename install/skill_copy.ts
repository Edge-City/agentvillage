import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

import { type AppUrl, appUrlSetting } from "./app_url";
import { type BoxNames, copyPlaced, NO_NAMES } from "./box_place";
import { EDGE_SKILL_NAMES, REPLACED_SKILL_DIRS, RETIRED_SKILL_DIRS } from "./paths";

/**
 * Recursive copy that overwrites files and keeps anything already at the target. Returns files copied.
 * Each file goes through the app address render (`app_url.ts`): with `AV_APP_URL` unset, a plain byte copy.
 * A source file whose path is in `skip` is not copied (none by default).
 * With the box's names (`--community-name`, `--agent-name`), a file in box_place.ts STAGED_PHRASES gets them
 * (`copyPlaced`); with none, every file is copied as before.
 */
export function copyTree(
  sourceDir: string,
  targetDir: string,
  app: AppUrl | null = appUrlSetting(),
  skip: ReadonlySet<string> = new Set(),
  names: BoxNames = NO_NAMES,
): number {
  if (!existsSync(targetDir)) mkdirSync(targetDir, { recursive: true });

  let copied = 0;
  for (const entry of readdirSync(sourceDir)) {
    const sourcePath = join(sourceDir, entry);
    const targetPath = join(targetDir, entry);
    const stat = statSync(sourcePath);

    if (stat.isDirectory()) {
      copied += copyTree(sourcePath, targetPath, app, skip, names);
    } else if (skip.has(sourcePath)) {
      continue;
    } else {
      copyPlaced(sourcePath, targetPath, app, names);
      copied++;
    }
  }
  return copied;
}

/**
 * Stages the repo's skill bundles into `<targetSkillsRoot>/<name>/`.
 *
 * A bundle is merged into what is already there, except the generated
 * directories in `REPLACED_SKILL_DIRS`: those are removed first and copied
 * fresh, so a document deleted upstream also leaves an existing Hermes home.
 * A replaced directory is only removed when the source has it, so a checkout
 * without it never empties a working install.
 *
 * `leaveOut`: files, as `<skill>/<path>` under the skills root, that are not
 * staged (`--skip-index` passes the Index skill's SKILL.md, `skip_index.ts`);
 * none by default. `boxNames`: the box's names for the files in box_place.ts STAGED_PHRASES (none by default).
 */
export function copySkillBundles(
  sourceSkillsRoot: string,
  targetSkillsRoot: string,
  names: readonly string[] = EDGE_SKILL_NAMES,
  app: AppUrl | null = appUrlSetting(),
  leaveOut: readonly string[] = [],
  boxNames: BoxNames = NO_NAMES,
): number {
  if (!existsSync(targetSkillsRoot)) mkdirSync(targetSkillsRoot, { recursive: true });

  const skip = new Set(leaveOut.map((rel) => join(sourceSkillsRoot, rel)));
  let copied = 0;
  for (const name of names) {
    const sourcePath = join(sourceSkillsRoot, name);
    if (!existsSync(sourcePath)) continue;
    for (const replaced of REPLACED_SKILL_DIRS) {
      if (!replaced.startsWith(`${name}/`)) continue;
      if (!existsSync(join(sourceSkillsRoot, replaced))) continue;
      rmSync(join(targetSkillsRoot, replaced), { recursive: true, force: true });
    }
    copied += copyTree(sourcePath, join(targetSkillsRoot, name), app, skip, boxNames);
  }
  return copied;
}

/**
 * Removes each of `files` (`<skill>/<path>` under `targetSkillsRoot`, one plain relative path) when present, one log
 * line per removal, and returns the paths removed. A symlink is unlinked, never followed; a path that is not plain
 * (absolute, empty, or with a `.` or `..` part) is refused and logged. `--skip-index` passes the Index skill's
 * SKILL.md (`skip_index.ts`), so a box installed with the Index skill and then without it stops listing it.
 */
export function removeSkillFiles(
  targetSkillsRoot: string,
  files: readonly string[],
  log: (line: string) => void = console.log,
): string[] {
  const removed: string[] = [];
  for (const rel of files) {
    const parts = rel.split("/");
    if (rel.startsWith("/") || parts.length < 2 || !parts.every(isPlainDirName)) {
      log(`  warning: refused skill file ${JSON.stringify(rel)} (not a plain relative path)`);
      continue;
    }
    const target = join(targetSkillsRoot, ...parts);
    if (!presentOrDangling(target)) continue;
    rmSync(target, { recursive: true, force: true });
    removed.push(rel);
    log(`→ removed ${rel} from ${targetSkillsRoot} (--skip-index)`);
  }
  return removed;
}

/** A retired name must be one plain directory name directly under the skills root. */
function isPlainDirName(name: string): boolean {
  return name !== ""
    && name !== "."
    && name !== ".."
    && !name.includes("/")
    && !name.includes("\\")
    && !name.includes("\0");
}

function presentOrDangling(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Removes the skill bundles this repo no longer ships (`RETIRED_SKILL_DIRS`)
 * from `<targetSkillsRoot>/<name>/`, one log line per removal, and returns the
 * names removed. Idempotent: a name already gone is skipped silently. Only a
 * plain directory name directly under the root is acted on (a name with a path
 * separator or `..` is refused and logged), and a name still in `staged`
 * (the skills this box stages; by default `EDGE_SKILL_NAMES`) is never removed.
 * Nothing else under the root is read or touched, so Hermes's bundled skills
 * and a resident's own stay.
 */
export function removeRetiredSkillDirs(
  targetSkillsRoot: string,
  names: readonly string[] = RETIRED_SKILL_DIRS,
  log: (line: string) => void = console.log,
  staged: readonly string[] = EDGE_SKILL_NAMES,
): string[] {
  const shipped = new Set<string>(staged);
  const removed: string[] = [];
  for (const name of names) {
    if (!isPlainDirName(name)) {
      log(`  warning: refused retired skill name ${JSON.stringify(name)} (not a plain directory name)`);
      continue;
    }
    if (shipped.has(name)) continue;
    const target = join(targetSkillsRoot, name);
    if (!presentOrDangling(target)) continue;
    // A symlink is unlinked, never followed.
    rmSync(target, { recursive: true, force: true });
    removed.push(name);
    log(`→ removed retired skill ${name} from ${targetSkillsRoot}`);
  }
  return removed;
}
