/** Test only (bun --preload): the image's two files the browser step reads (install/browser.ts), from the paths the test names. */
import { plugin } from "bun";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const INSTALL = join(import.meta.dir, "..");
const swap = (file: string, line: string, value: string | undefined): string => {
  const source = readFileSync(join(INSTALL, file), "utf8");
  if (source.split(line).length !== 2) throw new Error(`browser_preload: ${file} has no single ${line}`);
  return source.replace(line, `${line.slice(0, line.indexOf("=") + 2)}${JSON.stringify(value ?? "/nonexistent")};`);
};

plugin({
  name: "browser-step-paths",
  setup(build) {
    build.onLoad({ filter: /\/install\/install_attempt\.ts$/ }, () => ({
      loader: "ts", contents: swap("install_attempt.ts", 'export const IMAGE_REF_FILE = "/opt/av-box/OVERLAY_REF";', process.env.AV_TEST_IMAGE_REF_FILE),
    }));
    build.onLoad({ filter: /\/install\/browser\.ts$/ }, () => ({
      loader: "ts", contents: swap("browser.ts", 'export const NAMES_FILE = "/opt/av-box/hermes-env.names";', process.env.AV_TEST_HERMES_ENV_NAMES),
    }));
  },
});
