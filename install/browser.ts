/**
 * The browser tool on an image box: offered only when Hermes can start or reach a browser there.
 *
 * Hermes v2026.9.24 offers `browser_exec` wherever `browser-use` or `uvx` runs (tools/browser_use_cli.py
 * is_browser_use_cli_mode), without looking for a browser, and the image's Hermes base ships `uvx`. The base also ships
 * a headless Chromium, but under a folder Hermes learns only from PLAYWRIGHT_BROWSERS_PATH, or from the base's own boot
 * hook; the box image's supervisor runs no such hook and passes Hermes only the variables hermes-env.names lists. So
 * every call answered "Chromium browser is missing", after the agent had chosen it over its web tool.
 *
 * Asked of Hermes itself at each install, with the variables the supervisor would give it (never this process's own,
 * which hold the image's): a CDP address, a cloud provider, Camofox, Lightpanda, or a Chromium it finds. With none,
 * `browser` goes in `agent.disabled_toolsets`, the list Hermes subtracts from every session's tools, and the web tool
 * reads pages. An image that lets Hermes find its Chromium, or a browser the box gets later, brings the tool back at
 * the next install.
 *
 * A box that is no image (every Railway box: no OVERLAY_REF) is never asked and nothing is written; nor is the default
 * community's (install.ts asks only for a community of its own). An answer that
 * cannot be had changes nothing. An entry this install did not write (`browser_off` in av-events/install-status.json
 * says which it did) is never removed.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";

import { readConfig, writeConfig } from "./config";
import { IMAGE_REF_FILE } from "./install_attempt";
import { installStatusPath } from "./install_status";
import { hermesHome } from "./paths";

export const TOOLSET = "browser";
/** The variables the supervisor passes to Hermes, one name a line (box-image/hermes-env.names, root's on the box). */
export const NAMES_FILE = "/opt/av-box/hermes-env.names";
const PROBE_TIMEOUT_MS = 60_000;

/** Hermes's own order (tools/browser_use_cli.py _resolve_backend_cdp, browser_tool_install.py check_browser_requirements). */
const PROBE = `
from hermes_cli.env_loader import load_hermes_dotenv
load_hermes_dotenv()
from tools import browser_tool
from tools.browser_camofox import is_camofox_mode
from tools.browser_tool_cdp import _get_cdp_override_raw
from tools.browser_tool_cloud import _get_cloud_provider
from tools.browser_tool_install import _chromium_installed
from tools.browser_tool_lightpanda_fallback import _using_lightpanda_engine
has = is_camofox_mode() or _get_cdp_override_raw() or _get_cloud_provider() is not None or _using_lightpanda_engine() or _chromium_installed()
print("av_browser=" + ("yes" if has else "no"))
`;

type Env = Record<string, string | undefined>;

/** What the supervisor's child_env gives Hermes of `env`, with the home it sets itself. */
export function gatewayEnv(names: string, env: Env = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of names.split("\n")) {
    const name = line.trim();
    if (name && !name.startsWith("#") && env[name] !== undefined) out[name] = env[name]!;
  }
  out.PATH ??= "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  return { ...out, HOME: env.HOME || homedir(), HERMES_HOME: hermesHome() };
}

/** Whether Hermes, run as the supervisor runs it, has a browser to drive; null when it did not say. */
export function hermesHasBrowser(python: string | null, namesFile = NAMES_FILE, env: Env = process.env): boolean | null {
  if (!python) return null;
  try {
    const run = spawnSync(python, ["-c", PROBE], {
      env: gatewayEnv(readFileSync(namesFile, "utf8"), env), cwd: hermesHome(), encoding: "utf8", timeout: PROBE_TIMEOUT_MS, stdio: ["ignore", "pipe", "ignore"],
    });
    const said = run.status === 0 ? /^av_browser=(yes|no)$/m.exec(run.stdout ?? "") : null;
    return said ? said[1] === "yes" : null;
  } catch {
    return null;
  }
}

/** Whether the last install recorded that it switched the toolset off. */
function switchedOffBefore(home: string): boolean {
  try {
    return (JSON.parse(readFileSync(installStatusPath(home), "utf8")) as { browser_off?: unknown }).browser_off === true;
  } catch {
    return false;
  }
}

const isMapping = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Switch the toolset off or back on (header). Returns whether it is off by this install's hand, now or before: what
 * the run then records (install_status.ts recordBrowserOffStatus).
 */
export function configureBrowser(
  python: string | null,
  { imageRef = IMAGE_REF_FILE, has = hermesHasBrowser }: { imageRef?: string; has?: (python: string | null) => boolean | null } = {},
): boolean {
  if (!existsSync(imageRef)) return false;
  const ours = switchedOffBefore(hermesHome());
  const answer = has(python);
  if (answer === null) {
    console.log("→ warning: Hermes did not say whether it has a browser; its browser tool left as is");
    return ours;
  }
  const doc: unknown = readConfig();
  const agent = isMapping(doc) ? (doc.agent ?? {}) : null;
  const off = isMapping(agent) ? (agent.disabled_toolsets ?? []) : null;
  if (!isMapping(doc) || "<<" in doc || !isMapping(agent) || "<<" in agent || !Array.isArray(off)) {
    console.log("→ warning: agent.disabled_toolsets in config.yaml is not a list the installer can change; the browser tool left as is");
    return ours;
  }
  const listed = off.includes(TOOLSET);
  if (answer) {
    if (listed && ours) {
      doc.agent = { ...agent, disabled_toolsets: off.filter((name) => name !== TOOLSET) };
      writeConfig(doc);
      console.log("→ browser tool back on: Hermes has a browser here");
    }
    return false;
  }
  if (listed) return ours;
  doc.agent = { ...agent, disabled_toolsets: [...off, TOOLSET] };
  writeConfig(doc);
  console.log("→ browser tool off: Hermes has no browser it can start here; the web tool reads pages");
  return true;
}
