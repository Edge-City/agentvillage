/**
 * ZZZ jobs on a sleeping box (spec v8 section 5: under sleep mode every job is paused; ZZZ is not a default job on a
 * sleeping box, it is opted into). The two installer-owned ZZZ jobs (`Edge — zzz pairs`, install/zzz_managed_job.ts;
 * `Edge — zzz event autonomy`, install/zzz_autonomy_job.ts) have no `fire` path (install/sleep.ts), so one that is
 * opted in stays on Hermes's ticker while the box is awake, and one that is not stays paused, whoever finds it.
 *
 * The opt-in is the existing participation key in the box's post-village policy (`zzz_pairs`, `zzz_event_autonomy`;
 * skills/index-network/scripts/post-village-policy.ts), set by an operator (`install/post_village_policy.ts set`).
 * Under sleep mode only the key itself in that file counts: the village-date default (every key allowed before
 * INDIA_END_MS) does not, so a box clock set back cannot put ZZZ on the ticker. Holds still bind (the runtime gate).
 *
 * With sleep mode off (every Railway box today) the answer is postVillageRuntimeAllowed's, exactly as before.
 * Package-free: the mini-app installer's --no-install import chain reaches this file.
 */
import { sleepModeOn } from "./sleep_switch";
import { postVillageRuntimeAllowed, readPostVillagePolicy } from "../skills/index-network/scripts/post-village-policy";

export type ZzzKey = "zzz_pairs" | "zzz_event_autonomy";

/** The installer-owned ZZZ job names and their policy keys (POST_VILLAGE_JOB_NAMES). */
export const ZZZ_JOB_KEYS: Readonly<Record<string, ZzzKey>> = Object.freeze({
  "Edge — zzz pairs": "zzz_pairs",
  "Edge — zzz event autonomy": "zzz_event_autonomy",
});

/** The policy key of an installer-owned ZZZ job name, or null. */
export function zzzJobKey(name: unknown): ZzzKey | null {
  return typeof name === "string" && Object.hasOwn(ZZZ_JOB_KEYS, name) ? ZZZ_JOB_KEYS[name]! : null;
}

/** Sleep mode's rule: the box's policy names `key` itself, and the runtime gate (holds included) passes. */
export function zzzSleepOptIn(home: string, key: ZzzKey): boolean {
  const read = readPostVillagePolicy(home);
  return read.status === "ok" && read.policy.enabled.includes(key) && postVillageRuntimeAllowed(home, key);
}

/** Whether the ZZZ job of `key` may run on Hermes's ticker: sleep mode's rule when it is on, else the runtime gate as before. */
export function zzzTickerAllowed(home: string, key: ZzzKey, env: NodeJS.ProcessEnv = process.env): boolean {
  return sleepModeOn(env) ? zzzSleepOptIn(home, key) : postVillageRuntimeAllowed(home, key);
}
