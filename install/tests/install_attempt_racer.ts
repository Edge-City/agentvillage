/**
 * Test only, never imported by the installer: one of several processes that race `takeLock`
 * (install_attempt.ts) over many prepared `av-events` folders, one folder per round
 * (install_attempt.test.ts, "racers"). Run as `bun --preload install_attempt_preload.ts
 * install_attempt_racer.ts <base> <rounds> <period ms> <index>`, so no /proc is read: a racer's command
 * line is not an installer's, and a live racer must count as a live holder.
 *
 * It writes `<base>/ready-<index>` and waits for `<base>/go`, which holds the start time. Round r starts
 * at that time plus r periods, plus 0 to 3 ms of jitter, in folder `<base>/<r>`. A racer that takes the
 * lock keeps it (it is never released), so every other racer in that round must see a live holder. One
 * line per round on stdout: `<r> 1` held, `<r> 0` not held, or `<r> E <code>` for a throw.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { takeLock } from "../install_attempt";

const [base, roundsArg, periodArg, index] = process.argv.slice(2);
const rounds = Number(roundsArg);
const period = Number(periodArg);
const nap = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

writeFileSync(join(base, `ready-${index}`), "");
const go = join(base, "go");
while (!existsSync(go)) nap(2);
const t0 = Number(readFileSync(go, "utf8"));

const lines: string[] = [];
for (let r = 0; r < rounds; r++) {
  const at = t0 + r * period;
  if (at - Date.now() > 3) nap(at - Date.now() - 3);
  while (Date.now() < at) {
    // spin to the round's start
  }
  const jitter = Math.random() * 3;
  const from = performance.now();
  while (performance.now() - from < jitter) {
    // jitter
  }
  try {
    const taken = takeLock(join(base, String(r)), `w${index}-r${r}`, new Date().toISOString());
    lines.push(`${r} ${taken.held ? 1 : 0}`);
  } catch (err) {
    lines.push(`${r} E ${(err as NodeJS.ErrnoException)?.code ?? (err as Error)?.name ?? "error"}`);
  }
}
process.stdout.write(`${lines.join("\n")}\n`);
