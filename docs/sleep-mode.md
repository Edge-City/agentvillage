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
| `jobs` | Any time | The jobs `fire` can run, read from `cron/jobs.json` now (below) |
| `fire --job <name>` | At a wake slot | Runs one job once (below) |
| `wake` | Right after a box starts or resumes | First, every job `fire` can run that is found running on Hermes's ticker is paused and read back (a fire killed mid-run, a resume from outside the overlay): `repaused` / `leftRunning` / `unconfirmed` (the store unreadable at the read back) / `notReached` (no time left, or the jobs lock no longer its own) in the reply when there were any, `pauseRunning: "busy"` when another job command held the lock, `"store-unreadable"` when `cron/jobs.json` could not be read. The sweep takes at most 45 s, under the lock's 150 s stale time. Then the knowledge sync, when its last run (the newer of `knowledge/edge-india/_sync.json` `checked_at` and the `av-events/knowledge/sync.jsonl` time) is over 30 minutes old, or more than a minute in the future, with what is left of the wake's 120 s (at most the sync's own 90 s). The whole wake ends within 120 s. Always exit 0. An empty `KNOWLEDGE_SNAPSHOT_URL=` makes it a no-op (`unconfigured`) |
| `quiesce` | Right before a suspend or stop | `plugins/av-events/quiesce.py` in Hermes's Python: one memory snapshot pass now (content-addressed, so an unchanged workspace uploads nothing), then the buffered events sent until none waits. At most 20 s; the wrapper kills the Python step 5 s later. Always exit 0, safe twice, and safe to skip: what is not sent stays on disk for the next process, as today. Run it no sooner than about 10 s after the last turn: it does not wait for Hermes's background memory review |

### `fire`: the contract for the wake-slots side

```sh
cd "$HOME/.hermes/edge-src" && export HERMES_HOME="${HERMES_HOME:-$HOME/.hermes}" && bun install/sleep.ts fire --job <slug> --slot <ISO>
```

`<slug>` is the job's slug (`daily-digest`, `digest-prepare`, `memory-signal-sync`, `negotiation-summary`, `evening-questions`, `opportunity-drop-midday`, `opportunity-drop-evening`, `pending-opportunity`, `token-usage-audit`, `template-brief`, `template-digest-preview`, `template-evening-ask`); its overlay name (`Edge — daily digest`) or key (`brief`) work too. Hermes refuses `hermes cron run` on a paused job (`tools/cronjob_tools.py:196` at v2026.9.24) and takes an id, not a name, so `fire` resolves the name, applies the gates a resume meets, then does resume, run, pause. One JSON line on stdout; read the exit code, or `ok` and `error` in that line.

`--slot` is the occurrence's scheduled instant, ISO 8601 with its zone (`2026-12-03T19:00:00Z`, `2026-12-03T19:00:00-08:00`). Pass it on every fire, the same value on every retry of that occurrence: it makes `fire` run each slot at most once (below), so a fire whose reply was lost (the network, a control-plane restart, the exec limit) can be retried without a second send. Without `--slot` every fire runs, as before. A value that is not such an instant is refused `invalid-slot`, exit 2.

| Exit | `ok` | `error` | Meaning |
|---|---|---|---|
| 0 | true | | The run happened, or is under way. `outcome` is `succeeded`, `background` (Hermes delegated it), `skipped` (Hermes's scheduler took this occurrence and finished it with `last_status` ok, `ranBy: "scheduler"`; or, with `--slot`, the slot already ran: `ranBy: "earlier-run"`, `lastRunAt`, nothing changed) or `in-progress` (the scheduler holds the job's claim now, `ranBy: "scheduler"`; or, with `--slot`, another `fire` of this slot is running it, `ranBy: "fire"`, nothing changed; its result is not known yet). One run per occurrence: do not fire it again, and do not sleep the box under `background` or `in-progress` |
| 1 | false | `run-failed`, `run-queued`, `run-missing`, `run-unknown` | The run failed (here, or the scheduler's run of this occurrence: `ranBy: "scheduler"`, `lastStatus`); Hermes only queued it for its next tick (the job is paused again, so it will not run); the job was removed meanwhile; or Hermes printed a line this overlay does not know (or the scheduler's run left no known status) |
| 1 | false | `slot-due` | Nothing ran: the job's next run was still due within 60 s after the resume and re-anchor (a re-anchor that failed, or a `fire` just before the job's own slot), so Hermes's ticker could take it before this run's claim. The job is paused again. Fire at or after the slot |
| 1 | false | `fire-deadline` (`step`: `run`) | The resume and re-anchor used the time the run needed (below); nothing ran, the job is paused again |
| 1 | false | `hermes-failed`, `hermes-timeout` (`step`: `resume` or `run`), `resume-readback`, `jobs-store-unreadable` | A Hermes command failed or was killed; the job is paused again |
| 1 | false | `left-running`, `pause-unconfirmed` | The job could not be paused again (read back twice), or `cron/jobs.json` could not be read to confirm it (`paused: false` either way). The next `wake` pauses it |
| 2 | false | `run-paused` | Hermes found the job paused at the run: a hold landed between the resume and the run |
| 2 | false | `post-village-disabled`, `post-village-gates-unverified`, `held`, `holds-unreadable`, `pending-alert-off`, `job-not-installed`, `job-ambiguous`, `job-unreadable`, `invalid-job`, `usage` | Refused before anything changed |
| 4 | false | `busy` | Another job command holds the jobs lock; retry shortly |

Each reply with a job also carries `job` (its key), `id`, `outcome` and `paused` (the job's state at the end, read back: true under sleep mode unless the error says otherwise), and `ranBy` / `lastStatus` when the scheduler had the occurrence.

- **Gates, as a resume meets them:** the post-village policy (`docs/past-village-scheduled-jobs.md`), the covered job's runnable shape (prompt, script and reader digests, `post-village-runnable-pins.json`), a resident's or an admin's hold (`av-events/job-holds.json`), the pending alert's `PENDING_ALERT_ENABLED=true`.
- **Always ends paused under sleep mode**, a job found running too, and also when the run throws. A `fire` killed outright (SIGKILL) leaves the job running until the next `wake`, which pauses it.
- **Time bound:** one deadline, 540 s, for the whole `fire`. Each Hermes step is killed after 60 s at most and the run after 360 s at most, and neither may use the last 120 s, which are kept for the pause at the end (two attempts). So the resume, the re-anchor, the run and both pauses, all at their limits, end within 540 s (the run then gets 300 s); a step with under 5 s left is not started. The control plane's exec limit must be above that plus the process start (wake-slots' `WAKE_SLOTS_JOB_TIMEOUT_S` is 600).
- **One run per slot, across fires (`--slot`).** Before any change, still under the jobs lock: when the job's `last_run_at` is at or after the slot with `last_status` ok, the answer is `skipped` (an older slot after a later run is not caught up either); when a `fire` of this slot or a later one is still running (its process alive, the slot recorded in `av-events/sleep-fire-slots.json` just before that fire released the lock for its run), the answer is `in-progress`. Hermes writes `last_run_at` when a run ends, and its claim lease (300 s) is shorter than the run's cap (360 s), so the record covers a run still going. A slot whose run failed (`last_status` error or delivery_failed) is run again by a retry. Not covered: a `fire` killed outright while its `hermes cron run` goes on past the 300 s lease (the retry sees neither a live fire nor a live claim).
- **One run per occurrence.** A slot that passed while the job was paused is re-anchored right after the resume (Hermes keeps it due, and its next tick would fire it too). Then, still under the jobs lock, the job is read once more. If Hermes's scheduler took the occurrence in that gap (it holds the job's fire claim, or a slot it dispatched and has not claimed yet: `in-progress`; or `last_run_at` moved: `skipped`, or `run-failed` / `run-unknown` by its `last_status`), `fire` does not run it. If its next run is still due within 60 s, nothing runs (`slot-due`). Otherwise the ticker cannot take this occurrence before the run's own claim: Hermes's ticker takes a recurring job only once its next run is due (`cron/jobs.py` `_evaluate_due_job` at v2026.9.24), and the run claims within seconds. A run Hermes answers `skipped` (another owner had the claim) is read back the same way. A claim counts as the scheduler's while Hermes would count it live: under its 300 s lease, not future-dated, its owner not a dead pid on this host.
- The jobs lock is held for the resume, the re-anchor and the read before the run (at most 120 s, under its 150 s stale time); a run can outlast that, so it holds none.
- A resume Hermes saved and then failed on, or that does not read back, is paused again before `fire` answers.
- Run `fire` with `AV_COMMUNITY_TIMEZONE` and the box's other variables as Hermes has them (`.env` is read for the zone, `docs/deployment.md`).

### `jobs`

```json
{"ok":true,"v":1,"store":"ok","sleepMode":true,"timezone":"Asia/Kolkata","communityTimezone":"America/Los_Angeles",
 "knowledgeSync":"bun install/sleep.ts wake",
 "jobs":[{"key":"brief","name":"Edge — daily digest","slug":"daily-digest","id":"<12 hex>",
          "schedule":"7 8 * * *","times":["08:07"],"needsModel":true,"paused":true,
          "refused":"post-village-disabled","fire":"bun install/sleep.ts fire --job daily-digest"}]}
```

- `times` are the stored schedule's wall-clock times in `timezone`, Hermes's zone. `communityTimezone` is `AV_COMMUNITY_TIMEZONE` (`skills/index-network/scripts/community.ts`), the zone the delivery windows are read in.
- `needsModel` is false only for a no_agent job (the digest prepare). For the others, the job's own script decides each run whether the model writes.
- `refused` is what `fire` would answer now, or null.

## Which jobs a new community runs

The post-village end stays Edge City India's for every box, so a new community's box starts with every covered job (the brief and digest prepare, both drops, the negotiation summary, the pending alert) refused `post-village-disabled`. The one way to say "this community is live, these jobs allowed" is the operator's policy file: `bun install/post_village_policy.ts set --home <home> --job <key> --enabled true` for each key (`docs/deployment.md`, `docs/past-village-scheduled-jobs.md`). Under sleep mode the control plane then chooses which allowed jobs run, and when, by firing them. The uncovered jobs (evening questions, memory signal sync, token usage audit) need no policy entry.

**Mox (Carter's ruling):** the brief, the negotiation summary and the pending alert on; every other job off; the Edge City India knowledge snapshot off. So on a Mox box the control plane writes `KNOWLEDGE_SNAPSHOT_URL=` (empty: `wake`'s sync answers `unconfigured`) and `PENDING_ALERT_ENABLED=true` into `.env`, sets the policy for `daily_digest`, `negotiation_summary` and `pending_alert` only, and fires only `daily-digest`, `negotiation-summary` and `pending-opportunity` (whether it also fires `digest-prepare`, the brief's overnight prefetch under the same `daily_digest` key, is open).

## Job firings per day

The source defaults (`install/install_index.ts`) and the counts below are per box.

| Job | Schedule today | Fires a day today | Under sleep mode |
|---|---|---|---|
| Edge — knowledge sync | every 30 min | 48 | 0 on the ticker. At most one run per wake, only if its last run is over 30 min old |
| Edge — pending opportunity | hourly at :20 (installed paused since rc29) | 24 when on | 0 on the ticker. As many as the control plane fires it |
| Edge — memory signal sync, digest prepare, daily digest, token usage audit (with `TOKEN_USAGE_AUDIT_CRON`), opportunity drop (midday), negotiation summary, opportunity drop (evening), evening questions | once a day each | 1 each | 0 on the ticker. 1 each if fired |
| Templates (`Edge — template: …`) | the resident's | per schedule | 0 on the ticker |

## What sleep mode does not cover

- **The zzz.bot jobs and the Index plugin's `Index morning`.** These belong to their own installers. The v3 spec keeps them off the box.
- **A Hermes command run outside the overlay** (`hermes cron resume` from the agent's terminal is held by the av-events setting guard only for covered jobs). `wake` pauses whatever it finds running.
- **Where the times come from.** `configureVillageTimezone` writes the community's zone (`AV_COMMUNITY_TIMEZONE`, else Asia/Kolkata) when no zone is set.
