/**
 * The app's address on the box (`AV_APP_URL`), package-free.
 *
 * The overlay names Edge City's app, `https://agents.edgecity.live`, in its skills, plugins and workspace files
 * (links the agent gives, the sign-in and settings pages, the vote callback's origin). Another deployment's boxes
 * must name their own app. Every file the installer stages from this checkout into `$HERMES_HOME` (the workspace's
 * project files and SOUL.md, the skill bundles, the plugins, the recall and approval copies) goes through
 * `copyRendered`, the one render step:
 *
 *   - `AV_APP_URL` unset or blank (Edge City's deployment): `copyFileSync`, byte for byte as before. Nothing is read.
 *   - set to a bare https origin (`https://<host>[:<port>]`, lowercase, no path, query, fragment or credentials: the
 *     shape the control plane's community record allows for its `app_origin`; one trailing slash is dropped): in each
 *     staged file `https://agents.edgecity.live` becomes that origin, the regular-expression form
 *     `agents\.edgecity\.live` its host (with any port) escaped the same way, and the bare host
 *     `agents.edgecity.live` its host. A file that names none of them is copied as before.
 *   - set to anything else: `AppUrlInvalid` (code `app_url_invalid`). install.ts checks it before any step and stops,
 *     nothing installed, so a box never runs half on one address and half on another.
 *
 * Read like `AV_PROFILE`: the process environment first (present, even blank, it decides), else `$HERMES_HOME/.env`,
 * where the control plane writes its box lines before the first install.
 *
 * Not rendered here: the mini-app stage (install_miniapps.ts), whose skill bytes are the control plane's offered or
 * pinned bytes and whose receipt carries their sha256; and anything the box fetches at run time.
 */
import { chmodSync, copyFileSync, readFileSync, statSync, writeFileSync } from "node:fs";

import { dotenvFileValue } from "./sleep_switch";

export const APP_URL_ENV = "AV_APP_URL";
export const DEFAULT_APP_HOST = "agents.edgecity.live";
export const DEFAULT_APP_URL = `https://${DEFAULT_APP_HOST}`;

/** The address every staged file names in place of Edge City's: `origin` = `https://<host>`, `host` with any port. */
export type AppUrl = { origin: string; host: string };

export class AppUrlInvalid extends Error {
  readonly code = "app_url_invalid";
  constructor() {
    super(`${APP_URL_ENV} must be a bare https origin such as https://app.example.org (no path, query or credentials)`);
  }
}

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const ORIGIN = new RegExp(`^https://(${LABEL}(?:\\.${LABEL})+(?::[1-9][0-9]{0,4})?)$`);

/**
 * `raw` as an AppUrl: `null` when unset or blank, or when it is Edge City's own address (nothing to render);
 * throws `AppUrlInvalid` for any value that is not a bare https origin.
 */
export function parseAppUrl(raw: string | undefined): AppUrl | null {
  const value = (raw ?? "").trim().replace(/\/$/, "");
  if (value === "") return null;
  const m = ORIGIN.exec(value);
  if (!m || m[1]!.length > 253) throw new AppUrlInvalid();
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new AppUrlInvalid();
  }
  if (parsed.origin !== value || parsed.host !== m[1]) throw new AppUrlInvalid();
  if (value === DEFAULT_APP_URL) return null;
  return { origin: value, host: m[1]! };
}

/** This box's AppUrl: the process environment when the name is present there (even blank), else `$HERMES_HOME/.env`. */
export function appUrlSetting(
  env: Record<string, string | undefined> = process.env,
  fromDotenv: (name: string) => string | undefined = dotenvFileValue,
): AppUrl | null {
  return parseAppUrl(env[APP_URL_ENV] !== undefined ? env[APP_URL_ENV] : fromDotenv(APP_URL_ENV));
}

/** Each form Edge City's address takes in the overlay, most specific first, and what it becomes. */
function forms(app: AppUrl): [string, string][] {
  return [
    [DEFAULT_APP_URL, app.origin],
    [DEFAULT_APP_HOST.replaceAll(".", "\\."), app.host.replaceAll(".", "\\.")],
    [DEFAULT_APP_HOST, app.host],
  ];
}

/** The three forms in that order, as one alternation: at each position the most specific form that starts there. */
const FORM_PATTERN = new RegExp(
  [DEFAULT_APP_URL, DEFAULT_APP_HOST.replaceAll(".", "\\."), DEFAULT_APP_HOST]
    .map((form) => form.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&"))
    .join("|"),
  "g",
);

/**
 * One pass: each form found is replaced once and the text written in its place is never read again, so a new address
 * that itself contains Edge City's host (`https://agents.edgecity.live.example.org`) is not rendered twice.
 */
function renderForms(text: string, app: AppUrl): string {
  const to = new Map(forms(app));
  return text.replace(FORM_PATTERN, (found) => to.get(found)!);
}

/**
 * `bytes` with Edge City's address replaced by `app`'s; the same Buffer when `app` is null or the bytes name none of
 * its forms. Byte-exact everywhere else: both addresses are ASCII, so the text is read and written as latin1.
 */
export function renderAppUrl(bytes: Buffer, app: AppUrl | null): Buffer {
  if (app === null) return bytes;
  const text = bytes.toString("latin1");
  const out = renderForms(text, app);
  return out === text ? bytes : Buffer.from(out, "latin1");
}

/** `renderAppUrl` for a string (a template the installer fills before writing it). */
export function renderAppUrlText(text: string, app: AppUrl | null): string {
  if (app === null) return text;
  return renderForms(text, app);
}

/**
 * Copy `source` to `target` through the render: with `app` null, or a file that names no form of the address,
 * `copyFileSync` exactly as before; otherwise the rendered bytes, with the source's permission bits.
 */
export function copyRendered(source: string, target: string, app: AppUrl | null): void {
  if (app === null) {
    copyFileSync(source, target);
    return;
  }
  const bytes = readFileSync(source);
  const out = renderAppUrl(bytes, app);
  if (out === bytes) {
    copyFileSync(source, target);
    return;
  }
  writeFileSync(target, out);
  chmodSync(target, statSync(source).mode & 0o7777);
}

/** install.ts's check line when the address is set: `agentvillage-install: app_url=<origin>`. */
export const appUrlLine = (app: AppUrl): string => `agentvillage-install: app_url=${app.origin}`;
/** install.ts's line for a value it refused (the value itself is not printed). */
export const APP_URL_INVALID_LINE = "agentvillage-install: app_url_invalid";
