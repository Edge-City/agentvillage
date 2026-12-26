/**
 * Test only, never imported by the installer: `bun --preload install/tests/install_attempt_preload.ts
 * install/install.ts ... --attempt <id>` runs the real install entry point with install_attempt.ts's
 * two machine paths pointed into the test's folder:
 *
 *   - AV_TEST_IMAGE_REF_FILE: the image's ref (`IMAGE_REF_FILE`, /opt/av-box/OVERLAY_REF on the image);
 *   - AV_TEST_PROC_ROOT: where a lock holder's cmdline is read (`PROC_ROOT`, /proc on Linux). Unset, a
 *     path that does not exist is used, so a test behaves the same on a Mac and on Linux CI.
 *
 * And, for the exit-path tests only, AV_TEST_INSTALL_THROW=1 makes main() throw half-way (after the
 * install has changed files), and AV_TEST_INSTALL_REJECT=1 leaves a promise rejection nobody handles there
 * (main() itself makes none), so those two ends are exercised for real. AV_TEST_LOCK_VANISH=1 unlinks the
 * lock file in readLock between its lstat and its read, the race a second lstat tells apart.
 *
 * Throws when a rewritten line is not found, so a change to it fails the tests that use this instead of
 * passing them unverified.
 */
import { plugin } from "bun";
import { readFileSync } from "node:fs";

const IMAGE_REF_LINE = 'export const IMAGE_REF_FILE = "/opt/av-box/OVERLAY_REF";';
const PROC_ROOT_LINE = 'export const PROC_ROOT = "/proc";';
const THROW_ANCHOR = "  configureVillageMenu();\n";
const LOCK_READ_ANCHOR = "  const read = readSmallFileStat(path, LOCK_MAX_BYTES);\n";

function replaceOnce(source: string, anchor: string, by: string, what: string): string {
  if (source.split(anchor).length !== 2) throw new Error(`install_attempt_preload: ${what} not found`);
  return source.replace(anchor, by);
}

plugin({
  name: "av-test-install-attempt",
  setup(build) {
    build.onLoad({ filter: /[\\/]install[\\/]install_attempt\.ts$/ }, (args) => {
      let source = readFileSync(args.path, "utf8");
      const ref = process.env.AV_TEST_IMAGE_REF_FILE ?? "/nonexistent/av-test/OVERLAY_REF";
      const proc = process.env.AV_TEST_PROC_ROOT ?? "/nonexistent/av-test/proc";
      source = replaceOnce(source, IMAGE_REF_LINE, `export const IMAGE_REF_FILE = ${JSON.stringify(ref)};`, "IMAGE_REF_FILE");
      source = replaceOnce(source, PROC_ROOT_LINE, `export const PROC_ROOT = ${JSON.stringify(proc)};`, "PROC_ROOT");
      if (process.env.AV_TEST_LOCK_VANISH === "1") {
        source = replaceOnce(source, LOCK_READ_ANCHOR, `  unlinkSync(path);\n${LOCK_READ_ANCHOR}`, "readLock's read");
      }
      return { contents: source, loader: "ts" };
    });
    build.onLoad({ filter: /[\\/]install[\\/]install\.ts$/ }, (args) => {
      const source = readFileSync(args.path, "utf8");
      const inject = process.env.AV_TEST_INSTALL_THROW === "1"
        ? '  throw new Error("thrown by install_attempt_preload");\n'
        : process.env.AV_TEST_INSTALL_REJECT === "1"
          ? '  void Promise.reject(new Error("rejected by install_attempt_preload"));\n'
          : null;
      if (inject === null) return { contents: source, loader: "ts" };
      return { contents: replaceOnce(source, THROW_ANCHOR, `${THROW_ANCHOR}${inject}`, "configureVillageMenu()"), loader: "ts" };
    });
  },
});
