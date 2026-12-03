# Sleep mode (v3): the overlay on a box that is stopped most of the day

In Agent Village v3 a resident's box is suspended or stopped when idle and woken on demand. On such a box Hermes's own cron ticker would decide the bill: the 30-minute knowledge sync alone is 48 firings a day, and every job left on the ticker fires while the box is awake for a message and catches up missed slots at every wake. Sleep mode moves that schedule to the control plane.

**Switch:** `AV_SLEEP_MODE`. On only for `1`, `true`, `yes` or `on` (the process environment when present there, even blank, else `$HERMES_HOME/.env`). Unset or anything else is off, and every step behaves exactly as before. Today's Railway boxes do not set it. Switching it off again on a box that ran with it resumes the jobs sleep mode paused (below).

## What changes under sleep mode

| Step | Off (today) | On |
|---|---|---|
| Knowledge sync (`Edge — knowledge sync`) | Ticker job every 30 minutes (48 a day) | Not installed (an existing one is removed as retired). No Edge City India sync at all: `bun install/sleep.ts wake` syncs only the community pack the control plane names on its command line, and a wake with no pack syncs nothing (below) |
| Every other Edge job (the nine defaults, and template jobs) | Created running, except the covered post-village jobs and the pending alert | Created paused in the one `cron create` write (`--paused`, reason "Sleep mode: …"); a running one is paused in place, read back, id and schedule kept. `PENDING_ALERT_ENABLED=true` does not resume the pending alert. The jobs that would run without sleep mode are listed in `av-events/sleep-paused.json`, each before its pause, so an install killed part-way never leaves a paused job unlisted; a job still paused with sleep mode's reason counts as listed (a create the install could not read back) |
| Switching sleep mode off again | | The next install resumes each listed job that is not held (a resident's or an admin's hold) and not covered by the post-village policy, re-anchors a slot that passed while it was paused (no catch-up send), reads both back, and removes it from the list. A job whose resume or re-anchor fails is paused back, stays listed and is named; the next install finishes it (a listed job found running has a passed slot re-anchored). Unreadable jobs or holds keep the whole list. Covered jobs and the pending alert keep their own gates |
| `install/jobs.ts set --enabled true` | Resumes the job | Refused `sleep-mode`, exit 2, nothing changed: a running job would fire on the ticker |
| `install/jobs.ts set --enabled false` | Pauses the job | Also places an admin hold (`by: admin`; `held: true, sleepMode: true` in the reply), since the job is paused on Hermes anyway: `fire` refuses it (`held`) and switching sleep mode off leaves it paused. Clearing that hold (in the holds file the control plane owns) lets `fire` run it again. Holds unreadable: `holds-unreadable`, exit 1, nothing changed |
| `install/jobs.ts add` | Creates the template job running | Creates it paused, and lists it |
| A resident's resume (`pause-job.ts resume`) | Clears the hold and resumes the job | Clears the hold only (`sleepMode: true` in the reply); the job stays paused and `fire` runs it |
| `platforms.telegram.extra.drop_pending_on_cold_boot` | Written `false` only when absent | Forced `false`, over a hand-set value too, and in a top-level `telegram:` block, which Hermes reads first; a YAML merge key (`<<`) on that path is first folded into plain keys as Hermes's PyYAML merges it: the message that woke a stopped box is pending at its cold start. No router `base_url` is written: Hermes keeps polling Telegram |

## The control plane's commands

Run from the overlay checkout as the hermes user, with `HERMES_HOME` set, as for `install/jobs.ts`:

```sh
cd "$HOME/.hermes/edge-src" && bun install/sleep.ts <command>
```

Each prints one JSON line. Exit codes: 0 done, 1 a step failed, 2 refused before anything changed, 4 busy (another job command holds the jobs lock).

| Command | When | What |
|---|---|---|
| `wake [pack arguments]` | Right after a box starts or resumes | With pack arguments: the community knowledge pack they name, whatever the sleep-mode switch says, and never the Edge City India sync (below). With none: nothing under sleep mode; off, the Edge City India sync when stale, as before. Always exit 0 |
| `quiesce` | Right before a suspend or stop | `plugins/av-events/quiesce.py` in Hermes's Python: one memory snapshot pass now (content-addressed, so an unchanged workspace uploads nothing), then the buffered events sent until none waits. At most 20 s; the wrapper kills the Python step 5 s later. Always exit 0, safe twice, and safe to skip: what is not sent stays on disk for the next process, as today. Run it no sooner than about 10 s after the last turn: it does not wait for Hermes's background memory review |

### `wake` and the community knowledge pack

A pack is a set of Markdown files in the format the Edge City India snapshot uses (`manifest.json`, `index.md`, the documents, `SNAPSHOT.json`), published at a URL pinned to a git commit. The control plane builds the arguments from its own `communities` row, so the agent cannot change what is fetched (`$HERMES_HOME/.env` is never read for a pack: `KNOWLEDGE_SNAPSHOT_URL` and `KNOWLEDGE_SNAPSHOT_HOSTS` do not apply):

```sh
bun install/sleep.ts wake --pack-set community --pack-url <manifest URL> --pack-sha <its sha256>
bun install/sleep.ts wake --pack-set community --pack none     # the community has no pack
bun install/sleep.ts wake                                       # no pack argument
```

| Arguments | What happens | `knowledgeSync` | `pack.status` |
|---|---|---|---|
| `--pack-set S --pack-url U --pack-sha H` | The knowledge sync for set `S` (`knowledge/S/`, the previous copy in `knowledge-prev/S/`) pinned to `U` at `H`. When the copy on disk is `U` at `H` and whole (every file a regular file hashing to the pinned manifest's entry for it, nothing extra or missing), nothing is fetched. Otherwise the set is fetched in full and kept only when the manifest's sha256 is `H` and every file hashes to its manifest entry; else the copy on disk stays as it was | the sync's status (`ok`, `unchanged`, `failed`, ...) with `reason` (`pinned`, `written`, `pin-mismatch`, ...) | `current`, or `failed` with `code` |
| `--pack-set S --pack none` | `knowledge/S/` moves to `knowledge-prev/S/` (marked switched off, so no later run brings it back; with no set, or no `knowledge/` at all, a copy already in `knowledge-prev/S/` is marked the same way) and `knowledge/index.md` is regenerated. No request | `off` (`reason` `moved`, or `absent` when there was no set) | `off` |
| no argument, under sleep mode | Nothing: no sync, no request. In particular no fallback to `KNOWLEDGE_SNAPSHOT_URL` or the Edge City India default | `no-pack` | `none` |
| no argument, sleep mode off | The Edge City India sync when stale, exactly as before (below) | as before | no `pack` key |
| anything else | Nothing is synced | `refused`, `reason` = the code | `invalid`, with `code` |

**What a pinned pack must hold.** The pin (`--pack-sha`) is the sha256 of `manifest.json`'s bytes, and the manifest in turn names every file by hash: its `documents` must list every file of the pack, `index.md` included, each with `hash` = that file's sha256 as 64 lowercase hex. A manifest that leaves a file unhashed (or hashes it any other way) fails the wake (`pin-unhashed`) before any file past the manifest is fetched. Every fetched file must hash to its manifest entry, and a `SNAPSHOT.json` beside the manifest must agree with those hashes (it never outvotes them); any difference fails the wake (`pin-mismatch`, with the path) and keeps the copy on disk. A copy on disk counts as whole only when every file hashes to the stored manifest's entry, so editing a file together with the stored `SNAPSHOT.json` and `_sync.json` does not make it stick: the next wake fetches the pinned version again.

**A pin names a commit.** On `raw.githubusercontent.com` the URL's ref (the segment after owner and repo) must be a 40-hex commit id, so the content behind the URL cannot change: a branch name, a short sha or `refs/heads/...` is refused (`pack-url-not-commit` at the wake; `pin-not-commit` from the sync itself) with no request. A URL on an extra host given by the caller of the sync is not held to this rule (the wake gives none).

**No staleness rule for a pack.** A wake with a pack runs the pinned sync every time, whatever the age of the last run (the 30-minute rule is the off path's). A pinned copy that is whole costs no request, only hashing its files (a few tens of milliseconds for a pack of about 200 KB), and checking every wake means a copy changed on disk, or a new pin from the control plane, is put right at the next wake instead of up to 30 minutes later.

**Arguments**, strictly: `--flag value` pairs (not `--flag=value`), each flag once, in any order. The set name follows the provider id rule (`^[a-z0-9][a-z0-9-]{1,40}$`); the sha is 64 lowercase hex; the URL must pass the sync's own fetch allowlist (https; on `raw.githubusercontent.com` only under `/Edge-City/` or `/p2p-lanes/edge-agent-skill/`). Codes: `unknown-argument`, `missing-value`, `duplicate-argument`, `no-pack-set`, `bad-pack-set`, `bad-pack-value` (`--pack` with anything but `none`), `pack-none-with-url`, `no-pack` (`--pack-set` alone), `sha-without-url`, `url-without-sha`, `bad-pack-sha`, `bad-pack-url`, `pack-url-not-commit`.

**The line** keeps its keys and gains `pack`: `{"set": S, "status": ..., "sha": <the manifest sha256 the box's copy of S now holds, or null>, "code": ...}` (`set` only when one was given, `code` only for `failed` and `invalid`), so the control plane can record which version each box holds. For example:

```json
{"ok":true,"knowledgeSync":"unchanged","reason":"pinned","pack":{"set":"community","status":"current","sha":"<64 hex>"}}
{"ok":true,"knowledgeSync":"no-pack","pack":{"status":"none","sha":null}}
```

**Sleep mode off** (today's boxes): `wake` with no argument prints exactly what it did before, and runs the Edge City India sync when its last run (the newer of `knowledge/edge-india/_sync.json` `checked_at` and the `av-events/knowledge/sync.jsonl` time) is over 30 minutes old, or more than a minute in the future (at most about 90 s, the sync's own budget; an empty `KNOWLEDGE_SNAPSHOT_URL=` makes it a no-op, `unconfigured`). **Pack arguments win over the switch.** Whenever a wake carries any pack argument, valid or not, the unpinned sync does not run in that invocation, whatever `AV_SLEEP_MODE` says: valid arguments run the pack path above (the pinned sync, or `--pack none`), malformed ones sync nothing. The switch can come from `$HERMES_HOME/.env`, which the agent can write, so it must never turn a wake that names a pack back into an Edge City India sync. Only a bare `wake` reads the switch.

