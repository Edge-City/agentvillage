import { randomBytes } from "node:crypto";
import {
  closeSync, existsSync, fchmodSync, fchownSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, readlinkSync,
  realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

import { hermesHome } from "./paths";

/** The path a file made at `path` has to be made at: `path`, or where its link leads when that is not there yet. */
function newFileAt(path: string): string {
  let at = path;
  for (let links = 0; lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink(); links++) {
    if (links === 40) throw new Error(`${path}: too many links`);
    at = resolve(realpathSync(dirname(at)), readlinkSync(at));
  }
  return at;
}

/**
 * Write `data` as the whole of the file at `path`: a temporary file beside it (0600, a name of its own), flushed to the
 * disk, then renamed over it, so a reader finds the old file or the new one and a write that stops part of the way
 * changes nothing. A file that is there keeps its mode and owner, and its group where this user may give it; a new one
 * is 0600. A link at `path` stays, and the file it names is the one replaced, or made when it is not there yet; a pipe or
 * a device is written to as it is.
 * The temporary file is named `.env.*` whatever the file is, so whatever keeps `.env.*` private covers it too.
 */
export function writeFileWhole(path: string, data: string | Uint8Array): void {
  const present = existsSync(path);
  const target = present ? realpathSync(path) : newFileAt(path);
  const old = present ? statSync(target) : null;
  if (old && !old.isFile()) {
    writeFileSync(target, data);
    return;
  }
  const tmp = join(dirname(target), `.env.${process.pid}-${randomBytes(6).toString("hex")}.av-tmp`);
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, data);
      if (old) {
        const own = fstatSync(fd);
        if (own.uid !== old.uid) {
          fchownSync(fd, old.uid, old.gid);
        } else if (own.gid !== old.gid) {
          try {
            fchownSync(fd, old.uid, old.gid);
          } catch {
            // Not a group of this user's: the file stays this user's own.
          }
        }
        fchmodSync(fd, old.mode & 0o7777);
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, target);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

/**
 * Set or replace `KEY=value` in `~/.hermes/.env` (or `$HERMES_HOME/.env`). Every other line but a blank one keeps its
 * bytes, one that is not UTF-8 included. The file is written whole (`writeFileWhole`).
 */
export function upsertEnvVar(key: string, value: string): void {
  const envPath = join(hermesHome(), ".env");
  // latin1: one character a byte, both ways.
  const lines = existsSync(envPath) ? readFileSync(envPath, "latin1").split("\n") : [];
  const prefix = `${key}=`;
  const kept = lines.filter((line) => line.length > 0 && !line.startsWith(prefix));
  kept.push(Buffer.from(`${key}=${value}`).toString("latin1"));
  writeFileWhole(envPath, Buffer.from(`${kept.join("\n")}\n`, "latin1"));
}
