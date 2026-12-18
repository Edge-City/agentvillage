/**
 * Every box today offers Telegram: it holds a `TELEGRAM_BOT_TOKEN`, and the welcome reads that
 * (skills/agent-profile/scripts/box-community.ts telegramOffered) to keep its Telegram voice-note line. A suite whose
 * welcome is today's runs as such a box: `runAsTodaysBox()` puts a placeholder token in this process's environment for
 * the file and restores what was there after it; a run in another process gets it through TODAYS_BOX_ENV. The value is a
 * placeholder, never a token.
 */
import { afterAll, beforeAll } from "bun:test";

export const TODAYS_BOX_ENV = { TELEGRAM_BOT_TOKEN: "placeholder-token" } as const;

export function runAsTodaysBox(): void {
  let saved: string | undefined;
  beforeAll(() => {
    saved = process.env.TELEGRAM_BOT_TOKEN;
    process.env.TELEGRAM_BOT_TOKEN = TODAYS_BOX_ENV.TELEGRAM_BOT_TOKEN;
  });
  afterAll(() => {
    if (saved === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = saved;
  });
}
