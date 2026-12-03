# Sleep mode (v3): the overlay on a box that is stopped most of the day

In Agent Village v3 a resident's box is suspended or stopped when idle and woken on demand. On such a box Hermes's own cron ticker would decide the bill: the 30-minute knowledge sync alone is 48 firings a day, and every job left on the ticker fires while the box is awake for a message and catches up missed slots at every wake. Sleep mode moves that schedule to the control plane.

**Switch:** `AV_SLEEP_MODE`. On only for `1`, `true`, `yes` or `on` (the process environment when present there, even blank, else `$HERMES_HOME/.env`). Unset or anything else is off, and every step behaves exactly as before. Today's Railway boxes do not set it. Switching it off again on a box that ran with it resumes the jobs sleep mode paused (below).

## What changes under sleep mode

| Step | Off (today) | On |
|---|---|---|
| Knowledge sync (`Edge — knowledge sync`) | Ticker job every 30 minutes (48 a day) | Not installed (an existing one is removed as retired). `bun install/sleep.ts wake` runs it at a wake when its last run is over 30 minutes old: at most one run per wake |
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
| `wake` | Right after a box starts or resumes | The knowledge sync, when its last run (the newer of `knowledge/edge-india/_sync.json` `checked_at` and the `av-events/knowledge/sync.jsonl` time) is over 30 minutes old, or more than a minute in the future. At most about 90 s, the sync's own budget. Always exit 0. An empty `KNOWLEDGE_SNAPSHOT_URL=` makes it a no-op (`unconfigured`) |
| `quiesce` | Right before a suspend or stop | `plugins/av-events/quiesce.py` in Hermes's Python: one memory snapshot pass now (content-addressed, so an unchanged workspace uploads nothing), then the buffered events sent until none waits. At most 20 s; the wrapper kills the Python step 5 s later. Always exit 0, safe twice, and safe to skip: what is not sent stays on disk for the next process, as today. Run it no sooner than about 10 s after the last turn: it does not wait for Hermes's background memory review |
