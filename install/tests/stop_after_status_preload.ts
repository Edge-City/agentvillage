/**
 * Test-only hook: with STOP_AFTER_STATUS set, the installer ends (exit 9) right after the final write of
 * `av-events/install-status.json` by writeInstallStatus, before any later step touches the file, as a killed run would.
 */
import { plugin } from "bun";
import { readFileSync } from "node:fs";

const CALL = "writeInstallStatus(hermesHome(), cronFailures, new Date(), names, notHere);";

plugin({
  name: "stop-after-status-test",
  setup(build) {
    build.onLoad({ filter: /[\\/]install[\\/]install\.ts$/ }, (args) => {
      const source = readFileSync(args.path, "utf8");
      if (source.split(CALL).length !== 2) throw new Error("stop_after_status_preload: the status write changed");
      return { contents: source.replace(CALL, `${CALL} if (process.env.STOP_AFTER_STATUS) process.exit(9);`), loader: "ts" };
    });
  },
});
