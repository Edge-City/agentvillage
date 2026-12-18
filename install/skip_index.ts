/**
 * `--skip-index`: an install for a box with no Index server behind it (no Index key, no Index MCP entry, none of
 * the Index cron jobs; `install_index.ts` is not run). On such a box the agent is not shown the Index skill:
 *
 * - `index-network`'s SKILL.md, the file Hermes lists and registers a skill bundle by, is not staged, and a copy an
 *   earlier install left is removed (`skill_copy.ts` `removeSkillFiles`). The bundle's other files stay: the
 *   workspace AGENTS.md runs its `scripts/welcome.ts` as the first-message welcome gate and sends every box to its
 *   `tools.md` for the cron schedule, URL, channel formatting and compaction rules, and other skills point there too.
 * - `index-links` (a rewrite of Index tool results only) is not listed in `plugins.enabled`, and an entry an earlier
 *   install wrote is dropped (`config.ts` `configureIndexLinks`). Its files stay staged but nothing enables them, as
 *   on an ODIN box.
 * - The staged AGENTS.md has no `index-network` line in its skill list (`withoutIndexSkillLine`), and its fallback
 *   welcome has no intents part (`withoutIndexWelcome`), as the welcome script's own text on such a box.
 * - `index_skipped: true` in `av-events/install-status.json` (`install_status.ts` `recordIndexSkippedStatus`): the
 *   welcome script reads it and makes no Index call.
 *
 * An install without the flag stages, enables and writes all of it exactly as before, and puts back what a
 * `--skip-index` install left out.
 */

export const SKIP_INDEX_FLAG = "--skip-index";

/** True when the installer was run with `--skip-index`. */
export function skipIndexRun(argv: readonly string[] = process.argv): boolean {
  return argv.includes(SKIP_INDEX_FLAG);
}

/** The Index skill's entry file, relative to the skills root: without it Hermes neither lists nor loads the skill. */
export const INDEX_SKILL_ENTRY_FILES = ["index-network/SKILL.md"] as const;

/** The start of the workspace AGENTS.md line that lists the Index skill. */
export const AGENTS_INDEX_SKILL_LINE = "- **`index-network`** (`skills/index-network/`)";

/** `text` without its lines that list the Index skill (AGENTS_INDEX_SKILL_LINE); every other byte as it is. */
export function withoutIndexSkillLine(text: string): string {
  return text
    .split("\n")
    .filter((line) => !line.startsWith(AGENTS_INDEX_SKILL_LINE))
    .join("\n");
}

/** The fallback welcome's intents part in the workspace AGENTS.md, with the blank line before it. */
export const AGENTS_FALLBACK_INTENTS = "\nYour intents\nI can't load your intents right now. Tell me what you're looking for, and I'll still help you find relevant people and events.\n";

/** `text` without the fallback welcome's intents part (AGENTS_FALLBACK_INTENTS); every other byte as it is. */
export function withoutIndexWelcome(text: string): string {
  return text.split(AGENTS_FALLBACK_INTENTS).join("");
}
