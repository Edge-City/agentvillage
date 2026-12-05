#!/usr/bin/env bun
/**
 * The archive redaction module's install step (lead ANSWER L73733). The data estate's redaction module is private, so
 * it is never in this repo: the box fetches it from the control plane's archive intake, `GET /relay/archive/redaction`
 * (cp `src/archive-redaction-module.js`), signed with the box's own relay key exactly as the pusher's offer and rows
 * are (`x-relay-id`, `x-relay-ts`, `x-relay-sig` over "GET\n<path>\n<ts>\n<sha256 of no bytes>"). No new credential.
 *
 * Each file is checked against REDACTION_PIN (archive_redaction.ts, the image's manifest), never against the sha256
 * the answer names; one file that does not match and nothing is written. A good set is written into
 * `$HERMES_HOME/archive-redact/`: private code, so never world- or group-readable. The directory is 0700 and the
 * files 0600, owned by the user that runs this step, which must be the pusher's (the agent's user, never root: as
 * root the step refuses, `redaction_as_root`, and the pusher's own `start` fetches it). An existing directory is
 * tightened to 0700, and refused when it is a link or another user's. Each file goes to a temp name, then is
 * renamed. Already there and matching: nothing is fetched. The pusher loads it with the same check on every run and
 * sends nothing without it.
 *
 *   bun install/archive_redaction_install.ts      only with the archive switch on (archive_option.ts); one JSON line
 *                                                 {"archive_redaction":"<code>"}; exit 0 for installed or present
 *
 * Run by `install.ts` (a child process, only with the switch on) and by the pusher's `start` when the module is
 * missing or does not match. Codes only on stdout and stderr: never the key or the module's bytes.
 */
import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

import { archivePushOn } from "./archive_option";
import { relayFor, sign, type Relay } from "./archive_push";
import { readPinned, REDACTION_PIN, redactionDir, type RedactionPin } from "./archive_redaction";
import { hermesHome } from "./paths";

export const REDACTION_ROUTE = "/relay/archive/redaction";
/** The answer is read up to this; the module is about 80 KiB in base64. */
export const MAX_MODULE_ANSWER = 4 * 1024 * 1024;
export const FETCH_TIMEOUT_MS = 30_000;

export type InstallCode = "installed" | "present" | "redaction_fetch_failed" | "redaction_answer_invalid" | "redaction_sha_mismatch"
  | "redaction_write_failed" | "redaction_as_root" | `redaction_http_${number}`;
/** The module's directory and files: private code, readable by the pusher's own user only. */
export const DIR_MODE = 0o700;
export const FILE_MODE = 0o600;
const euid = (): number => (typeof process.geteuid === "function" ? process.geteuid() : -1);

/** Write one file whole: a new temp file beside it (O_EXCL, no link followed), fsync, rename. */
function writeFile(path: string, bytes: Buffer): void {
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = openSync(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, FILE_MODE);
  try {
    fchmodSync(fd, FILE_MODE); // whatever the umask
    writeSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, path);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* gone */ }
    throw err;
  }
}

/**
 * The module's directory, made 0700 if missing; an existing one is tightened to 0700. False (nothing changed) when it
 * is a link, not a directory, or another user's.
 */
function ownDir(dir: string): boolean {
  try {
    const meta = lstatSync(dir);
    if (!meta.isDirectory() || (euid() >= 0 && meta.uid !== euid())) return false;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") return false;
    mkdirSync(dir, { mode: DIR_MODE });
  }
  chmodSync(dir, DIR_MODE);
  return true;
}

/**
 * Fetch, check and write the module. `present` when the files already match the pin (nothing fetched).
 */
export async function installRedaction(opts: { relay: Relay; home?: string; fetchFn?: typeof fetch; clock?: () => number; pin?: RedactionPin }): Promise<InstallCode> {
  const pin = opts.pin ?? REDACTION_PIN;
  const dir = redactionDir(opts.home ?? hermesHome());
  if (euid() === 0) return "redaction_as_root"; // root's files would be unreadable to the pusher, or readable to all
  if (readPinned(dir, pin) instanceof Map && ownDir(dir)) return "present";
  const ts = String(Math.floor((opts.clock ?? Date.now)() / 1000));
  const url = `${opts.relay.base}${REDACTION_ROUTE}`;
  let status: number;
  let text: string;
  try {
    const res = await (opts.fetchFn ?? fetch)(url, {
      method: "GET", redirect: "error", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { "x-relay-id": opts.relay.id, "x-relay-ts": ts, "x-relay-sig": sign(opts.relay.secret, "GET", new URL(url).pathname, ts, Buffer.alloc(0)) },
    });
    status = res.status;
    text = (await res.text()).slice(0, MAX_MODULE_ANSWER);
  } catch {
    return "redaction_fetch_failed";
  }
  if (status !== 200) return `redaction_http_${status}`;
  let files: { name?: unknown; b64?: unknown }[];
  try {
    const body = JSON.parse(text) as { files?: unknown };
    if (!Array.isArray(body.files)) return "redaction_answer_invalid";
    files = body.files as { name?: unknown; b64?: unknown }[];
  } catch {
    return "redaction_answer_invalid";
  }
  const checked: [string, Buffer][] = [];
  for (const f of pin.files) {
    const got = files.find((x) => x && x.name === f.file);
    if (!got || typeof got.b64 !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(got.b64)) return "redaction_answer_invalid";
    const bytes = Buffer.from(got.b64, "base64");
    if (createHash("sha256").update(bytes).digest("hex") !== f.sha256) return "redaction_sha_mismatch";
    checked.push([f.file, bytes]);
  }
  try {
    if (!ownDir(dir)) return "redaction_write_failed";
    for (const [name, bytes] of checked) writeFile(join(dir, name), bytes);
  } catch {
    return "redaction_write_failed";
  }
  return readPinned(dir, pin) instanceof Map ? "installed" : "redaction_write_failed";
}

if (import.meta.main) {
  console.log = console.error; // stdout carries only the result line
  let code: InstallCode | "off" | "relay-unset";
  if (!archivePushOn(process.env, hermesHome())) code = "off";
  else {
    const relay = relayFor(hermesHome(), process.env); // the id and secret from $HERMES_HOME/.env, as the pusher reads them
    code = relay ? await installRedaction({ relay }) : "relay-unset";
  }
  process.stdout.write(`${JSON.stringify({ archive_redaction: code })}\n`, () => process.exit(code === "installed" || code === "present" || code === "off" ? 0 : 1));
}
