/**
 * The `.env` reader and the v3 sleep-mode switch, package-free: the mini-app installer runs as
 * `bun --no-install install/install_miniapps.ts` (install/tests/install_miniapps_no_install.test.ts), and its ZZZ
 * job reconcilers read the switch (install/zzz_sleep_gate.ts). install/config.ts re-exports all of it.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { hermesHome } from "./paths";

/** The only values that turn a flag on. Anything else — `disabled`, `n`, `none`, a typo — is off. */
export const TRUTHY = new Set(["1", "true", "yes", "on"]);

/**
 * A variable as `$HERMES_HOME/.env` alone assigns it (last assignment wins),
 * or `undefined` when the file or the assignment is absent. This is what a
 * Hermes process sees once `load_hermes_dotenv(override=True)` has run, which
 * is why a check about the gateway's environment reads the file and not this
 * process's environment. `name` must be a plain identifier. `home` defaults
 * to `$HERMES_HOME` (`~/.hermes`).
 */
export function dotenvFileValue(name: string, home: string = hermesHome()): string | undefined {
  const dotenv = join(home, ".env");
  if (!existsSync(dotenv)) return undefined;
  const assignment = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=(.*)$`);
  let found: string | undefined;
  for (const line of readFileSync(dotenv, "utf8").split(/\r?\n/)) {
    const m = assignment.exec(line);
    if (!m) continue;
    found = dotenvValue(m[1] ?? ""); // last assignment wins, as python-dotenv does
  }
  return found;
}

/**
 * One `.env` value, read the way python-dotenv (which Hermes uses) reads it:
 * a single-quoted value is literal up to the closing quote; a double-quoted
 * one honours backslash escapes up to the closing unescaped quote; anything
 * after the closing quote (such as `# comment`) is ignored. An unquoted value
 * ends at the first `#` that follows whitespace, and is trimmed.
 * (`AV_RECALL_ENABLED` values are simple words; this covers what an operator
 * writes, not every python-dotenv corner such as multi-line values.)
 */
export function dotenvValue(raw: string): string {
  const text = raw.trim();
  const quote = text[0];
  if (quote === "'" || quote === '"') {
    let out = "";
    for (let i = 1; i < text.length; i++) {
      const ch = text[i]!;
      if (ch === quote) return out;
      if (quote === '"' && ch === "\\" && i + 1 < text.length) {
        const next = text[++i]!;
        out += next === "n" ? "\n" : next === "t" ? "\t" : next;
        continue;
      }
      out += ch;
    }
    return text; // unterminated: python-dotenv keeps the raw text
  }
  // python-dotenv: `re.sub(r"\s+#.*", "", value).rstrip()`.
  return text.replace(/\s+#.*$/, "").trim();
}

/**
 * v3 sleep mode: the box is stopped or suspended most of the day and woken on
 * demand (docs/sleep-mode.md). On only for a TRUTHY word in `AV_SLEEP_MODE`
 * (the environment when present there, even blank, else `$HERMES_HOME/.env`);
 * unset or anything else is off, and every step behaves exactly as before.
 */
export const SLEEP_MODE_ENV = "AV_SLEEP_MODE";

export function sleepModeOn(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[SLEEP_MODE_ENV] !== undefined ? env[SLEEP_MODE_ENV] : dotenvFileValue(SLEEP_MODE_ENV);
  return TRUTHY.has((raw ?? "").trim().toLowerCase());
}
