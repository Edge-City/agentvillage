/**
 * Test only, never imported by the installer: one call into install_attempt.ts with its /proc pointed into
 * the test's folder, so a lock holder's identity is judged the same way on a Mac and on Linux CI
 * (install_attempt.test.ts, "a holder that cannot be identified"). Run as `bun --preload
 * install_attempt_preload.ts install_attempt_probe.ts <call> ...` with AV_TEST_PROC_ROOT set:
 *
 *   - `alive <pid>`: installerAlive(pid);
 *   - `take <dir>`: takeLock(dir, "probe-1", now), its log lines on stderr;
 *   - `clear <dir> <file>`: clearDeadLock on `<dir>/install.lock` with the dead lock's bytes read from `<file>`.
 *
 * It prints the answer as one JSON line (`null` for clear). With AV_TEST_KILL_ERROR set, process.kill
 * throws an error with that code instead of signalling, so a kill that answers neither "gone" nor
 * "someone else's" is exercised for real. With AV_TEST_NOW set (ms since the epoch), Date.now answers it, so
 * a lock's age is exact.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { clearDeadLock, installerAlive, takeLock } from "../install_attempt";

const killError = process.env.AV_TEST_KILL_ERROR;
if (killError) {
  process.kill = () => {
    throw Object.assign(new Error(`kill: ${killError} (install_attempt_probe)`), { code: killError });
  };
}

const now = process.env.AV_TEST_NOW;
if (now) Date.now = () => Number(now);

const [call, ...args] = process.argv.slice(2);
let answer: unknown;
if (call === "alive") answer = installerAlive(Number(args[0]));
else if (call === "take") answer = takeLock(args[0], "probe-1", new Date().toISOString(), (line) => console.error(line));
else if (call === "clear") {
  clearDeadLock(args[0], join(args[0], "install.lock"), readFileSync(args[1]));
  answer = null;
} else throw new Error(`install_attempt_probe: unknown call ${JSON.stringify(call)}`);
console.log(JSON.stringify(answer));
