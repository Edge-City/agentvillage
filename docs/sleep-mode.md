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
| `install/jobs.ts set --enabled false` | Pauses the job | Also places an admin hold (`by: admin`; `held: true, sleepMode: true` in the reply), since the job is paused on Hermes anyway. It takes the place of a resident's own pause or the settings' (`by: resident`, `by: desired`), so the agent's `pause-job.ts resume` is refused (`held-by-admin`); an admin's stays as it is. `fire` refuses the job (`held`) and switching sleep mode off leaves it paused. Clearing that hold (in the holds file the control plane owns) lets `fire` run it again. The hold comes before a new schedule, window or zone in the same command (`changed` lists `hold` first). Holds unreadable: `holds-unreadable`, exit 1, nothing changed; not writable: `hold-write-failed`, the same |
| `install/jobs.ts add` | Creates the template job running | Creates it paused, and lists it |
| A resident's resume (`pause-job.ts resume`) | Clears the hold and resumes the job | Clears the hold only (`sleepMode: true` in the reply); the job stays paused and `fire` runs it |
| `platforms.telegram.extra.drop_pending_on_cold_boot` | Written `false` only when absent | Forced `false`, over a hand-set value too, and in a top-level `telegram:` block, which Hermes reads first; a YAML merge key (`<<`) on that path is first folded into plain keys as Hermes's PyYAML merges it: the message that woke a stopped box is pending at its cold start. No router `base_url` is written: Hermes keeps polling Telegram |
| The two zzz.bot jobs (`Edge — zzz pairs`, `Edge — zzz event autonomy`) | Their reconcilers' rules: paused when the post-village policy does not allow them, a previously enabled one kept when it does (`docs/past-village-scheduled-jobs.md`) | Opted into, never a default (spec v8 section 5): on the ticker only when the box's post-village policy names the job's own key (`zzz_pairs`, `zzz_event_autonomy`; the village-date default does not count, and a hold still binds), so `fire` never runs them and an opted-in one runs on Hermes's ticker while the box is awake. Otherwise paused by the install, kept paused by their reconcilers, and paused by `wake`'s and `quiesce`'s sweep when found running (`install/zzz_sleep_gate.ts`). Not listed in `sleep-paused.json`: only their reconcilers resume them |
| `gateway.scale_to_zero.idle_timeout_minutes` (Hermes's idle tail before it suspends its own box) | Not read or written | Written from `AV_IDLE_TAIL_MIN` in the install's own environment (not `.env`): a whole number from 1 to 120; unset or empty writes 2; anything else writes 2 with one warning line. The other keys of `gateway` and `gateway.scale_to_zero` are kept (below, "The keep-awake lease") |
| Hermes's Telegram adapter (`plugins/platforms/telegram/adapter.py`) | Not read or written | Patched so a 409 keeps the backlog (upstream's fix carried early): by the box image's build, or at install where Hermes is writable (below) |

## The Telegram conflict patch

**This is upstream's own fix, carried early.** Hermes before v0.23.1 treats any 409 on getUpdates as a second getUpdates session (`_handle_polling_conflict` in `plugins/platforms/telegram/adapter.py`; v2026.9.24 :2445). It waits about 20 s and restarts polling with a literal `drop_pending_updates=True`, which throws away everything Telegram holds for the bot. `drop_pending_on_cold_boot` does not reach this path. On a sleeping box the 409 can come from the control plane's doorbell webhook, for example on a box started outside the control plane (`flyctl`, the Fly dashboard) while the doorbell is armed. The message that rang the doorbell, and whatever arrived during the wait, are then lost. Upstream fixed it in NousResearch/hermes-agent issue #143871, PR #150983 (merge commit `369e7d66e9a4d99979efbc4519bc48ee24921526`, 9 Nov 2026), **first released in v0.23.1**: the restart always passes `drop_pending_updates=False`. That is enough for a webhook too. python-telegram-bot 22.8, which Hermes pins, starts polling with `webhook_url=""`, so its bootstrap always calls `deleteWebhook(drop_pending_updates=<the flag>)`. With `False` the webhook is removed and the queue is kept.

**What the patch does.** It changes that one restart line to pass `False` when `AV_SLEEP_MODE` is on in Hermes's own environment at run time, and `True` otherwise, exactly as the pinned Hermes does. Hermes's environment gets the switch from the host through the box image's named list (`box-image/hermes-env.names`), or from `$HERMES_HOME/.env`, which Hermes loads over it. Nothing else in the adapter changes, and the patch makes no Bot API call of its own. **Moving the Hermes pin to v0.23.1 or later makes the patch unnecessary.** Both carriers then answer `upstream-fixed` and write nothing, and the patch can be deleted.

It is a second layer. Control-plane-created Fly machines have no `services` block (`host-fly-create.js` in the control plane), so the Fly proxy cannot start a box today; the control plane's own wake takes the doorbell down before it starts a box.

Overlay #650 carried an earlier form: a getWebhookInfo check, then an explicit delete. That form dropped the queue when whatever set the webhook removed it again during the back-off. Both carriers recognise that form exactly and rewrite it to this one (`rewritten`).

Two places apply it, from the same text (`box-image/patch_telegram_conflict.py` is the Python port of `install/hermes_runtime_patches.ts`; `install/tests/telegram_conflict_patch.test.ts` holds them byte-equal on every case):

- **The box image's build (v3 boxes).** In the published Hermes image, `/opt/hermes` is root's and read-only for the hermes user (its Dockerfile copies the source `--chmod=a+rX,go-w`), and the control plane runs the install as hermes, so the install cannot write the adapter there. `box-image/Dockerfile` patches it as root, before anything runs as hermes.
  - **The build passes on `applied`, or on `upstream-fixed`** (a base at v0.23.1 or later).
  - **It fails on any other word**: anchors that moved; a base already patched (`already-applied`, or #650's form, `rewritten`), since a fresh image is never pre-patched; a missing file; or a failed write. No image is made.
- **The install, under sleep mode (`patchHermesTelegramConflict`).** It reads the file first.
  - On an image box it finds the image's patch and answers `already-applied`, without needing write access.
  - On a Hermes with the fix it answers `upstream-fixed`.
  - On a writable Hermes it applies the patch itself, or rewrites #650's form.

The install step in detail:

- **When it runs:** only when the install runs with sleep mode on. With sleep mode off, adapter.py is not read or written, and nothing is printed or recorded. A box that ran with sleep mode and then switched it off keeps the patched file, which behaves as the pinned Hermes does.
- **How it finds the file:** Hermes's Python (`HERMES_PYTHON`, else the Python beside `hermes`, else `python3`) names the bundled plugins folder the way Hermes does (`HERMES_BUNDLED_PLUGINS`, else `plugins/` beside `hermes_cli`).
- **All or nothing, by text anchor:** the handler's `def` line must appear exactly once, and the restart line (`drop_pending_updates=True`) exactly once, inside the handler. Otherwise nothing is written. The file is replaced whole (a temp file, then a rename) and keeps its mode. A second run finds the patch and changes nothing.
- **Check line:** `agentvillage-install: telegram_conflict_patch=<word>` is printed at the step and again in the install's summary, and recorded as `telegram_conflict_patch` in `av-events/install-status.json`.
  - Good words: `applied`, `already-applied`, `upstream-fixed`, `rewritten`.
  - Warning words: `anchor-missing` (an anchor is gone or has moved), `anchor-twice`, `foreign-patch` (a line of ours that is not in a form this overlay writes), `adapter-not-found` and `write-failed`.
  - Any warning word also prints a loud warning on stderr, and the install still goes on (exit 0). The box then drops the backlog on a 409, as the pinned Hermes does.
- **A read-only Hermes:**
  - Already patched (an image box): `already-applied`.
  - At v0.23.1 or later: `upstream-fixed`.
  - Neither of those, or still in #650's form (an image built between #650 and this change): `write-failed` with the loud warning, and the file is left as it was. Rebuild the image.
- **A Hermes upgrade that moves the anchor** fails the box image's build, and at install shows as `anchor-missing` (or `anchor-twice`) with that warning. Moving to v0.23.1 or later instead shows `upstream-fixed`. `install/tests/telegram_conflict_patch.test.ts` checks the v2026.9.24 excerpt it patches against the pinned Hermes checkout, and holds a v0.23.1 excerpt for `upstream-fixed`.

## The control plane's commands

Run from the overlay checkout as the hermes user, with `HERMES_HOME` set, as for `install/jobs.ts`:

```sh
cd "$HOME/.hermes/edge-src" && bun install/sleep.ts <command>
```

Each prints one JSON line. Exit codes: 0 done, 1 a step failed, 2 refused before anything changed, 4 busy (another job command holds the jobs lock; for `quiesce`, also work running; for `hold`, and `fire` under sleep mode, also Hermes going down, below).

| Command | When | What |
|---|---|---|
| `jobs` | Any time | The jobs `fire` can run, read from `cron/jobs.json` now (below) |
| `hold --for <s>` | Under sleep mode, as the first command after a wake, before `fire` | The keep-awake lease (below): holds the box awake for `s` seconds (1 to 3600) plus Hermes's idle timeout; a stale `draining` is settled (up to 20 s), exit 4 only when the state cannot be read |
| `fire --job <name>` | At a wake slot | Runs one job once (below); under sleep mode it holds its own lease while it runs |
| `wake [pack arguments]` | Right after a box starts or resumes | First, every job `fire` can run that is found running on Hermes's ticker is paused and read back (a fire killed mid-run, a resume from outside the overlay), and so is a zzz.bot job found running that the policy does not opt into (above): `repaused` / `leftRunning` / `unconfirmed` (the store unreadable at the read back) / `notReached` (no time left, or the jobs lock no longer its own) in the reply when there were any, `pauseRunning: "busy"` when another job command held the lock, `"store-unreadable"` when `cron/jobs.json` could not be read. The sweep takes at most 45 s, under the lock's 150 s stale time. Under sleep mode it runs at every wake, with pack arguments or without. Then the knowledge step, with what is left of the wake's 120 s (at most the sync's own 90 s). With pack arguments: the community knowledge pack they name, whatever the sleep-mode switch says, and never the Edge City India sync (below). With none: nothing under sleep mode, where only a pack syncs; with sleep mode off, the Edge City India sync as before, when its last run (the newer of `knowledge/edge-india/_sync.json` `checked_at` and the `av-events/knowledge/sync.jsonl` time) is over 30 minutes old, or more than a minute in the future (an empty `KNOWLEDGE_SNAPSHOT_URL=` makes it a no-op, `unconfigured`). The whole wake ends within 120 s. Always exit 0 |
| `quiesce` | Right before a suspend or stop, and at the end of each wake slot | First, whether work runs: busy, exit 4, and nothing flushed (below). Under sleep mode the wake's pause sweep runs first (at most 10 s), so no fireable job is left on Hermes's ticker under the suspend (the job of a live `fire` is left to it, and the answer is busy, `fire`). Then `plugins/av-events/quiesce.py` in Hermes's Python: one memory snapshot pass now (content-addressed, so an unchanged workspace uploads nothing), then the buffered events sent until none waits, within what is left of 20 s; the wrapper kills the Python step 5 s later. Then the busy check once more. Safe twice. Run it no sooner than about 10 s after the last turn: it does not wait for Hermes's background memory review |

**The archive pusher (Discord spec slice 7).** With `AV_ARCHIVE_PUSH` on in the exec's environment on a relay-only box, `wake` also spawns the pusher's start trigger, detached, and its line gains `"archive":"spawned"` (`spawn-failed`, `as-root`); off, `wake` is unchanged. The pusher never makes a box busy to `quiesce` and never holds a sleep: [archive-pusher.md](archive-pusher.md).

### `quiesce`: the contract for the sleeper

Spec v8 4.1 and the Mox Fly path spec 2.4: never suspend during a job; the hook answers busy while work runs. **The caller suspends only on exit 0 with `busy: false`.** Any other exit, or no readable line, counts as busy. `quiesce` repeats the outcome as one word (`[a-z]+`, as the control plane's `box-sleeper.js` reads it today).

| Exit | Line | Meaning |
|---|---|---|
| 0 | `{"ok":true,"busy":false,"quiesce":"done","flush":"done",...}` | Nothing running, before or after the flush, and the flush finished (everything sent, or nothing to send: no events token, `events: "inactive"`). `repaused: n` when the sweep paused jobs left running |
| 0 | `{"ok":true,"busy":false,"quiesce":"partial","flush":"partial",...}` | Nothing running, but the flush ran out of time with no error seen (killed at its budget plus 5 s, or its own budget ran out with events left or the backup still going, and no backup or send had failed). What was not sent waits on disk for the next process, as before this hook existed: a suspend loses nothing more |
| 4 | `{"ok":false,"busy":true,"reason":<word>,"quiesce":"busy",...}` | Work runs, or may be about to. `reason`: `scheduler` (a live Hermes claim, `fire_claim` or `pending_slot`, on any job in `cron/jobs.json`, ZZZ and other installers' jobs too; `id`), `fire` (a `fire` whose run is still going, from `av-events/sleep-fire-slots.json`; `id`), `jobs_lock` (another job command holds the jobs lock: a `fire` before its run, a `wake` sweep, `install/jobs.ts`), `process` (a `hermes ... cron run` or `hermes ... chat` process, read from `/proc`, else `ps`: a `fire` without `--slot`, past Hermes's claim lease, too), `turn` (Hermes's gateway counts a turn in flight: `active_agents` above 0 in `$HERMES_HOME/gateway_state.json`, written within 30 minutes), `store_unreadable` (`cron/jobs.json` cannot be read, so no run can be ruled out), `left_running` (sleep mode: a fireable job found running could not be paused; the sweep's counts) or `check_failed` (a check itself failed, the process list unreadable among them). Found before the flush: nothing is flushed. Found after it (work that started meanwhile): `flush` holds the flush's word |
| 1 | `{"ok":false,"busy":false,"error":"flush-failed","reason":...,"quiesce":"error","flush":"failed"}` | Nothing running, but the flush failed or could not start: `reason` `step-failed` (the backup failed, or a send failed and left events behind: ingest refused or errored and the batch waits in its retry backoff, `events: "failed"`, `sendFailed: true`; `exit` 1), `unreadable` (no JSON line), `no-python`, `no-script`. Never 0. **An error wins over a timeout** (the lead's ruling on ov#652 S1): a failed backup or send is exit 1 even when the time also ran out. So a box whose backup fails every time is never slept by the control plane's backstop; the awake-minutes alarm is what shows it. A box that suspends itself is unaffected: Hermes does not run `quiesce` |
| 2 | `{"ok":false,"error":"unknown-command"}` | An argument was given |

- **Claims as Hermes reads them:** live while under its 300 s lease, not future-dated, and not a dead pid on this host (`claimLive`, as `fire` reads them). A `fire` is covered by the jobs lock until its run starts, by Hermes's claim and the `hermes cron run` process while it runs, and by its own record too.
- **The check only reads**, apart from the sweep under sleep mode and taking and releasing the jobs lock at once; a `fire` that meets that moment answers `busy` (exit 4) and is retried.
- **Not covered:** work that starts after the second check, between `quiesce` and the suspend. The control plane fences its own execs and the resident's messages before it (the Mox Fly path spec 2.4, steps 2 and 4). On Mox the concrete case is an opted-in ZZZ event autonomy job, which stays on Hermes's ticker (every 5 minutes) by design; spec 2.4's residual risk covers it (ov#652 review N3).
- **Hermes suspending itself is not live on this image** (ov#652 review S2). `box-image/hermes-env.names` passes `HERMES_SCALE_TO_ZERO`, `FLY_APP_NAME` and `FLY_MACHINE_ID` to Hermes, but listing the names does not make self-suspend work. Hermes suspends through the `/.fly/api` socket, which Fly mounts `root:root 0755`. Hermes's own image grants it to the `hermes` group; ours does not, so each suspend fails `EACCES`, Hermes abandons it and re-dials (fail-awake, nothing lost) and the control plane's backstop is the only sleep. Still needed: the socket grant, owned by the B2 image once each socket verb has been measured. Until then the control plane leaves `HERMES_SCALE_TO_ZERO` unset (Hermes never arms with it off); nothing in this repo sets it.
- Busy for long is a box that does not sleep: the control plane's awake-minutes alarm is what shows it.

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
| 2 | false | `run-paused` | Hermes found the job paused at the run, or the last read before it did: a pause landed between the resume and the run |
| 2 | false | `changed-under-fire` | Nothing ran: the job's row, read last before the run under the jobs lock, failed a gate the first read passed, or is no longer the one row with the job's name and id (below). `reason` names the rule. The job is paused again |
| 2 | false | `post-village-disabled`, `post-village-gates-unverified`, `held`, `holds-unreadable`, `pending-alert-off`, `job-not-installed`, `job-ambiguous` (two rows with the name, or a second row Hermes's `cron run` could take for the id: the same id, or a name equal to it), `job-unreadable`, `invalid-job`, `usage` | Refused before anything changed |
| 4 | false | `busy` | Another job command holds the jobs lock; retry shortly |
| 4 | false | (`busy: true`, `reason`: `state-unreadable`) | Under sleep mode only: Hermes's state cannot be read (the keep-awake lease, below). Nothing ran, nothing changed. Fire again |
| 1 | false | `lease-failed` | Under sleep mode only: the lease's touch failed (above). Nothing ran |
| 2 | false | `lease-as-root` | Under sleep mode only: `fire` runs as root. Run it as the agent. Nothing made, opened or run |

Each reply with a job also carries `job` (its key), `id`, `outcome` and `paused` (the job's state at the end, read back: true under sleep mode unless the error says otherwise), and `ranBy` / `lastStatus` when the scheduler had the occurrence.

- **Gates, as a resume meets them:** the post-village policy (`docs/past-village-scheduled-jobs.md`), the covered job's runnable shape (prompt, script and reader digests, `post-village-runnable-pins.json`), a resident's or an admin's hold (`av-events/job-holds.json`), the pending alert's `PENDING_ALERT_ENABLED=true`.
- **Always ends paused under sleep mode**, a job found running too, and also when the run throws. A `fire` killed outright (SIGKILL) leaves the job running until the next `wake`, which pauses it. The sweep of `wake` and `quiesce` leaves the job of a live `fire` (its record in `av-events/sleep-fire-slots.json`, below) to that `fire`, since Hermes runs nothing for a job it finds paused; a job that may no longer be fired (a hold placed since) is paused all the same, and nothing runs.
- **Time bound:** one deadline, 540 s, for the whole `fire`. Each Hermes step is killed after 60 s at most and the run after 360 s at most, and neither may use the last 120 s, which are kept for the pause at the end (two attempts). So the resume, the re-anchor, the run and both pauses, all at their limits, end within 540 s (the run then gets 300 s); a step with under 5 s left is not started. The control plane's exec limit must be above that plus the process start (wake-slots' `WAKE_SLOTS_JOB_TIMEOUT_S` is 600). Under sleep mode the lease comes before that deadline starts and may add about 24 s (2 s for its lock, 200 ms for a state re-read, 20 s settling a stale `draining`, 2 s for the second touch's lock): a `fire` on a cold box may answer 20 s later, still under 600 s, and a `hold` just before it absorbs the wait (below).
- **One run per slot, across fires (`--slot`).** Before any change, still under the jobs lock: when the job's `last_run_at` is at or after the slot with `last_status` ok, the answer is `skipped` (an older slot after a later run is not caught up either); when a `fire` of this slot or a later one is still running (its process alive, the slot recorded in `av-events/sleep-fire-slots.json` just before that fire released the lock for its run; a `fire` without `--slot` is recorded there without one), the answer is `in-progress`. Hermes writes `last_run_at` when a run ends, and its claim lease (300 s) is shorter than the run's cap (360 s), so the record covers a run still going. A slot whose run failed (`last_status` error or delivery_failed) is run again by a retry. Not covered: a `fire` killed outright while its `hermes cron run` goes on past the 300 s lease (the retry sees neither a live fire nor a live claim).
- **One run per occurrence.** A slot that passed while the job was paused is re-anchored right after the resume (Hermes keeps it due, and its next tick would fire it too). Then, still under the jobs lock, the job is read once more. If Hermes's scheduler took the occurrence in that gap (it holds the job's fire claim, or a slot it dispatched and has not claimed yet: `in-progress`; or `last_run_at` moved: `skipped`, or `run-failed` / `run-unknown` by its `last_status`), `fire` does not run it. If its next run is still due within 60 s, nothing runs (`slot-due`). Otherwise the ticker cannot take this occurrence before the run's own claim: Hermes's ticker takes a recurring job only once its next run is due (`cron/jobs.py` `_evaluate_due_job` at v2026.9.24), and the run claims within seconds. A run Hermes answers `skipped` (another owner had the claim) is read back the same way. A claim counts as the scheduler's while Hermes would count it live: under its 300 s lease, not future-dated, its owner not a dead pid on this host.
- The jobs lock is held for the resume, the re-anchor and the read before the run (at most 120 s, under its 150 s stale time); a run can outlast that, so it holds none.
- **Nothing runs that the gates did not see.** The agent can write its own `cron/jobs.json`, holds file and `.env`. So the read before the run, the last one under the lock, applies every gate again to the row the run will take: it must still be the one row with the job's name and id (`job-not-installed`, `job-ambiguous`, `job-unreadable`), not paused (`run-paused`), pass the post-village policy and runnable shape, holds and the pending alert's switch, and with `--slot` the slot must still be free (`slot-taken`); the lock must still be this fire's (`lock-lost`). Any failure is `changed-under-fire` with that word as `reason`, exit 2. Not covered: an edit in the moment between the lock's release and Hermes reading the row at the run's start.
- A pause reads back paused only when every row with the job's id is paused, so a second running row with the id is `left-running`.
- A resume Hermes saved and then failed on, or that does not read back, is paused again before `fire` answers.
- Run `fire` with `AV_COMMUNITY_TIMEZONE` and the box's other variables as Hermes has them (`.env` is read for the zone, `docs/deployment.md`).

### The keep-awake lease

Under sleep mode Hermes suspends its own box when it is idle (its scale-to-zero). Its idle rule does not see a job run by `fire`: `hermes cron run` is a separate process. Hermes does read two files, and the lease uses both (read at Hermes v2026.9.24):

- `$HERMES_HOME/state/dashboard_clients.heartbeat`: its modified time counts as inbound activity. Hermes clamps a time in the future to its own "now" at every idle check, so a time set ahead holds the box awake until that time plus the idle timeout, with no process of ours alive. `install/sleep_lease.ts` exports the path (`HEARTBEAT_REL`).
- `$HERMES_HOME/gateway_state.json`: Hermes writes `gateway_state: "draining"` before it starts to go down, and its normal word back if it abandons the sleep. After a suspend it went through, and the wake that follows, it leaves `draining` on disk until a resident's message arrives; the word gates no work inside Hermes, and the file's `updated_at` is re-stamped every tick, so neither tells a stale `draining` from a live one.

**The lease:** in one locked step, read the heartbeat's prior time and set it to now plus the lease's length, never moving it back; THEN read `gateway_state`. Unreadable twice: exit 4 `state-unreadable` (it cannot tell; fail closed). `draining` is never answered: the lease settles it. If the prior heartbeat is at most 40 s old (`LEASE_LIVE_MS`, a time ahead of now included), Hermes was not idle in that window, and it starts a drain only after at least a minute idle, so the word is stale and the command goes on at once. Otherwise it waits 20 s (`DRAIN_SETTLE_MS`), touches again to the new now plus its length, and goes on without reading again: a real drain freezes the box within 15 s of starting, so the process wakes only after the box does (the first touch may then have run out, hence the second), and the first touch stops a new drain starting. **A lease is never moved back, by anyone, so it cannot be given back early:** another holder (a control-plane command that took its own, longer hold) may rely on the later time. A shorter lease over a longer one changes nothing. (Hermes itself is the exception: its dashboard and TUI websocket set the heartbeat to its own now, which can move a lease back. v3 boxes run no TUI.)

**Never back, under a lock.** "The later of the current time and mine" is a read and then a set, so two holders racing (a `fire` renewing while a `hold` lands) could leave the earlier time. Every touch therefore does its read and its set holding `$HERMES_HOME/state/dashboard_clients.heartbeat.lock` (`LEASE_LOCK_REL`): a regular file made with `O_CREAT|O_EXCL` (never through a link), mode 0600, holding `<pid> <token>`, removed at the end. A held lock is waited for, at most 2 s in all; then the touch fails `lease-locked` and sets nothing. A lock older than 3 s, dated more than 3 s ahead, or whose pid is not alive is taken over. Nothing is chowned, and as root nothing is made.

**Anyone else who sets the heartbeat's time** must not touch it bare: a shell `touch -d` that only ever sets a later time than it read has the same race. Recommended: run `bun install/sleep.ts hold --for <s>` as the agent, which takes the lock, settles a stale `draining` and answers in one line. A prefix that cannot run it must take the same lock the same way: create the lock file with `O_EXCL` (in `sh`, `set -C` and then `printf '%s\n' "$$" > "$HERMES_HOME/state/dashboard_clients.heartbeat.lock"`, which fails when the file exists), and only then read the time, set it only if later, without following a link (`touch -h`), and remove the lock; on failure retry for at most 2 s, then give up. Never `mkdir` the lock (a folder at the path stops every touch for its 2 s), and never run any of it as root.

```sh
bun install/sleep.ts hold --for 900
```

| Exit | Line | Meaning |
|---|---|---|
| 0 | `{"ok":true,"held_s":900,"until":"<ISO>"}`, with `"settled":true` added when it waited the 20 s | The box stays awake until `until` plus the idle timeout (or a later time already set). After the wait, `until` counts from the second touch |
| 4 | `{"ok":false,"busy":true,"reason":"state-unreadable"}` | `gateway_state.json` could not be read or is not a JSON object (a link, over 64 KB), twice, 200 ms apart: treated as busy. A missing file is not draining (no gateway has run) |
| 1 | `{"ok":false,"error":"lease-failed","reason":<word>}` | The touch failed: `lease-not-file` (a link, or not a regular file, at the heartbeat path; a link's target is never touched), `lease-not-dir` (`state` is not a real folder), `lease-locked` (another holder kept the lease's lock for 2 s; nothing set), or the filesystem's code |
| 2 | `{"ok":false,"error":"usage"}` / `"sleep-mode-off"` / `"lease-as-root"` | Not exactly `--for <s>` with `s` a whole number from 1 to 3600; sleep mode is off; or the command runs as root (below). Nothing touched |

- **`fire` holds its own lease under sleep mode,** before the jobs lock and before any Hermes step: the heartbeat set to now plus 60 s (`FIRE_LEASE_MS`), then the state read, with the same `state-unreadable` exit 4 line (nothing run, nothing changed, no lock taken) and exit 1 `lease-failed` (nothing run). A stale `draining` is settled as for `hold`, and nothing is added to `fire`'s answer; a `fire` right after a `hold` finds the heartbeat live and does not wait. While it lives it renews to now plus 60 s every 20 s, from a thread of its own process. At its end it stops renewing and does nothing else to the file; a renewal under way ends first (3 s at most, `KEEPER_STOP_WAIT_MS`), so a stopped keeper leaves no lock behind, and a cold `fire`'s worst case is about 567 s. So `fire` holds 60 s at a time while it runs: a finished `fire` leaves at most 60 s, and a `fire` killed outright stops renewing, so its own lease ends at most 60 s later. A longer `hold` set before it stays. With sleep mode off `fire` takes no lease, as before. A `fire` killed outright leaves its `hermes cron run` going, unheld: once the lease and the idle tail run out the box may suspend under it. A renewal that fails is said once on stderr, and only after the run ends (the run blocks the thread that writes it out); it moves nothing back.
- **Run as the agent; refused as root.** `hold` and `fire` run as root answer exit 2 `lease-as-root` before anything is made or opened (and `fire` runs nothing): as root, any path under the agent's home could be swapped under the call. Run as the agent, the file is the agent's by construction; ownership is never changed.
- **The idle tail** is `gateway.scale_to_zero.idle_timeout_minutes`, written by the install under sleep mode from `AV_IDLE_TAIL_MIN` (default 2; above). A box is then awake for its lease plus that tail after its last work.
- **What only a real box proves.** That the heartbeat holds a real Hermes awake; that a touch stops a new drain starting; and that a drain freezes the box within 15 s of starting, inside the 20 s settle wait. These tests use files and an injected clock, not a running Hermes.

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

### `wake` and the community knowledge pack

A pack is a set of Markdown files in the format the Edge City India snapshot uses (`manifest.json`, `index.md`, the documents, `SNAPSHOT.json`), published at a URL pinned to a git commit. The control plane builds the arguments from its own `communities` row, so the agent cannot change what is fetched (`$HERMES_HOME/.env` is never read for a pack: `KNOWLEDGE_SNAPSHOT_URL` and `KNOWLEDGE_SNAPSHOT_HOSTS` do not apply):

```sh
bun install/sleep.ts wake --pack-set community --pack-url <manifest URL> --pack-sha <its sha256>
bun install/sleep.ts wake --pack-set community --pack none     # the community has no pack
bun install/sleep.ts wake                                       # no pack argument
```

| Arguments | What happens | `knowledgeSync` | `pack.status` |
|---|---|---|---|
| `--pack-set S --pack-url U --pack-sha H` | The knowledge sync for set `S` (`knowledge/S/`, the previous copy in `knowledge-prev/S/`) pinned to `U` at `H`. When the copy on disk is `U` at `H` and whole (every file a regular file hashing to the pinned manifest's entry for it, nothing extra or missing), nothing is fetched. Otherwise the set is fetched in full and kept only when the manifest's sha256 is `H` and every file hashes to its manifest entry; else the copy on disk stays as it was. The sync gets what is left of the wake's 120 s after the sweep (at most its own 90 s); with under 5 s left it is not started | the sync's status (`ok`, `unchanged`, `failed`, ...) with `reason` (`pinned`, `written`, `pin-mismatch`, ...); `skipped`, `wake-budget` when not started | `current`, or `failed` with `code` |
| `--pack-set S --pack none` | `knowledge/S/` moves to `knowledge-prev/S/` (marked switched off, so no later run brings it back; with no set, or no `knowledge/` at all, a copy already in `knowledge-prev/S/` is marked the same way) and `knowledge/index.md` is regenerated. No request | `off` (`reason` `moved`, or `absent` when there was no set); or, when the set was not switched off, `skipped` (`reason` `locked`: another run holds the set's lock; retry at the next wake) or `failed` (`write-failed`, `error`) | `off`; `failed` with `code` for `skipped` and `failed` |
| no argument, under sleep mode | Nothing: no sync, no request. In particular no fallback to `KNOWLEDGE_SNAPSHOT_URL` or the Edge City India default | `no-pack` | `none` |
| no argument, sleep mode off | The Edge City India sync when stale, exactly as before (below) | as before | no `pack` key |
| anything else | Nothing is synced | `refused`, `reason` = the code | `invalid`, with `code` |

**What a pinned pack must hold.** The pin (`--pack-sha`) is the sha256 of `manifest.json`'s bytes, and the manifest in turn names every file by hash: its `documents` must list every file of the pack, `index.md` included, each with `hash` = that file's sha256 as 64 lowercase hex. A manifest that leaves a file unhashed (or hashes it any other way) fails the wake (`pin-unhashed`) before any file past the manifest is fetched. Every fetched file must hash to its manifest entry, and a `SNAPSHOT.json` beside the manifest must agree with those hashes (it never outvotes them); any difference fails the wake (`pin-mismatch`, with the path) and keeps the copy on disk. A copy on disk counts as whole only when every file hashes to the stored manifest's entry, so editing a file together with the stored `SNAPSHOT.json` and `_sync.json` does not make it stick: the next wake fetches the pinned version again.

**A pin names a commit.** On `raw.githubusercontent.com` the URL's ref (the segment after owner and repo) must be a 40-hex commit id, so the content behind the URL cannot change: a branch name, a short sha or `refs/heads/...` is refused (`pack-url-not-commit` at the wake; `pin-not-commit` from the sync itself) with no request. A URL on an extra host given by the caller of the sync is not held to this rule (the wake gives none).

**No staleness rule for a pack.** A wake with a pack runs the pinned sync every time, whatever the age of the last run (the 30-minute rule is the off path's). A pinned copy that is whole costs no request, only hashing its files (a few tens of milliseconds for a pack of about 200 KB), and checking every wake means a copy changed on disk, or a new pin from the control plane, is put right at the next wake instead of up to 30 minutes later.

**Arguments**, strictly: `--flag value` pairs (not `--flag=value`), each flag once, in any order. The set name follows the provider id rule (`^[a-z0-9][a-z0-9-]{1,40}$`); the sha is 64 lowercase hex; the URL must pass the sync's own fetch allowlist (https; on `raw.githubusercontent.com` only under `/Edge-City/` or `/p2p-lanes/edge-agent-skill/`). Codes: `unknown-argument`, `missing-value`, `duplicate-argument`, `no-pack-set`, `bad-pack-set`, `bad-pack-value` (`--pack` with anything but `none`), `pack-none-with-url`, `no-pack` (`--pack-set` alone), `sha-without-url`, `url-without-sha`, `bad-pack-sha`, `bad-pack-url`, `pack-url-not-commit`.

**The line** keeps its keys and gains `pack`: `{"set": S, "status": ..., "sha": <the manifest sha256 the box's copy of S now holds, or null>, "code": ...}` (`set` only when one was given, `code` only for `failed` and `invalid`), so the control plane can record which version each box holds. The sweep's keys, when there are any, follow it. For example:

```json
{"ok":true,"knowledgeSync":"unchanged","reason":"pinned","pack":{"set":"community","status":"current","sha":"<64 hex>"}}
{"ok":true,"knowledgeSync":"no-pack","pack":{"status":"none","sha":null}}
```

**Sleep mode off** (today's boxes): `wake` with no argument prints exactly what it did before, and runs the Edge City India sync when its last run (the newer of `knowledge/edge-india/_sync.json` `checked_at` and the `av-events/knowledge/sync.jsonl` time) is over 30 minutes old, or more than a minute in the future (with what is left of the wake's 120 s, at most the sync's own 90 s; an empty `KNOWLEDGE_SNAPSHOT_URL=` makes it a no-op, `unconfigured`). **Pack arguments win over the switch.** Whenever a wake carries any pack argument, valid or not, the unpinned sync does not run in that invocation, whatever `AV_SLEEP_MODE` says: valid arguments run the pack path above (the pinned sync, or `--pack none`), malformed ones sync nothing. The switch can come from `$HERMES_HOME/.env`, which the agent can write, so it must never turn a wake that names a pack back into an Edge City India sync. For the knowledge step only a bare `wake` reads the switch (the sweep reads it at every wake, as above).

## The install attempt (v3 image boxes)

On a v3 image box the control plane runs the install over an exec whose answer can be lost (a timeout), so a missing result cannot say whether the install failed, was killed, or is still running. `install/install.ts --attempt <id>` makes the install one flight the control plane can read back (`install/install_attempt.ts`). `<id>` is 1 to 64 characters of `A-Z`, `a-z`, `0-9`, `_` and `-`; anything else, or the flag given twice, is the installer's usage refusal (`error: --attempt …` on stderr, exit 1).

**Without `--attempt`** (every Railway install today) none of this is read, written or checked: the installer's output, files and exit codes are what they were.

**With it**, before the install changes anything:

1. The image's ref is read from `/opt/av-box/OVERLAY_REF`: a regular file, not a link, at most 4096 bytes, a 40-hex commit once the whitespace around it is stripped. Otherwise: exit 2, `{"ok":false,"error":"image-ref-missing"}`.
2. `$HERMES_HOME/av-events/` is made if missing (0700). A link or a non-directory there, or at the lock's path: exit 2, `{"ok":false,"error":"attempt-path-invalid"}`. An I/O failure while the lock or the record is set up: exit 2, `{"ok":false,"error":"attempt-setup-failed"}`, with the reason on stderr.
3. The exclusive lock `av-events/install.lock` is taken. When a live installer holds it (its pid is alive and, where `/proc` exists, its command line runs `install/install.ts`), nothing is changed and the answer is exit 4, `{"ok":false,"error":"install-running","attempt":"<the running attempt's id>"}`. A lock whose holder is dead is taken over. A holder that cannot be identified (its command line cannot be read) is alive. A lock file that cannot be read is held (the same answer, with `"attempt":null`); one that is read but cannot be parsed is held until it is 15 minutes old, then taken over with one line on stderr naming its length and age. Two installers started together: exactly one proceeds.
4. `av-events/install-attempt.json` (0600) is written: `{"attempt":"<id>","pid":<n>,"image_ref":"<40 hex>","state":"running","started_at":"<ISO UTC>","ended_at":null}`.
5. The receipt an earlier install left, `av-events/installed-overlay-ref`, is removed. From here until this attempt succeeds the image's supervisor finds no receipt and holds, so a re-install of the same ref that fails or is killed half-way never leaves a receipt beside a half-written overlay. A directory at that path is left alone (the supervisor never reads one as a ref). A receipt that cannot be removed: `state: "failed"`, the lock released, exit 2, `{"ok":false,"error":"attempt-setup-failed"}`, before the install has changed anything.

Then the install runs exactly as without the flag. At its end:

| The run | Then |
|---|---|
| Succeeds (exit 0) | First the receipt `av-events/installed-overlay-ref` (0644, one line: the image's ref), then `state: "succeeded"` with `ended_at`, then the lock is released. Nothing more is printed. A receipt that cannot be written fails the install: `state: "failed"`, exit 1, one line on stderr. A record that cannot then be set `succeeded`: exit 1, one line on stderr, the lock released, and this install's own receipt kept (the install itself completed); the record keeps what it last held |
| Ends any other way it lives to see, the install itself not completed (a non-zero exit, `process.exit`, a thrown error) | `state: "failed"` with `ended_at`, the lock released. No receipt: none is written, and step 5 removed any an earlier attempt left (naming this ref or another), so the box stays in HOLD |
| Is killed outright | Nothing more: the record stays `running` with a pid that is no longer alive, the lock stays with that dead holder, and there is no receipt, so the box stays in HOLD. The control plane's read tells this apart from a live install; the next `--attempt` takes the lock over |

Every file is written temp, fsync, rename. The image's supervisor starts the box only when the receipt equals the image's ref. The receipt follows `$HERMES_HOME` (`install/paths.ts`), but the supervisor reads the fixed path `/home/hermes/.hermes/av-events/installed-overlay-ref` (`box-image/supervisor.py`, `INSTALLED_REF_FILE`): the control plane's exec must leave `HERMES_HOME` unset or set it to `/home/hermes/.hermes`, or the box stays in HOLD.

These files are the agent's own, and it can forge them. That gains it only a repeat or a skip of an install of files it can already edit. The control plane reads the pid's liveness from `/proc` as root, and the supervisor compares the receipt with the image's own ref.

## Which jobs a new community runs

The post-village end stays Edge City India's for every box, so a new community's box starts with every covered job (the brief and digest prepare, both drops, the negotiation summary, the pending alert) refused `post-village-disabled`. The one way to say "this community is live, these jobs allowed" is the operator's policy file: `bun install/post_village_policy.ts set --home <home> --job <key> --enabled true` for each key (`docs/deployment.md`, `docs/past-village-scheduled-jobs.md`). Under sleep mode the control plane then chooses which allowed jobs run, and when, by firing them. The uncovered jobs (evening questions, memory signal sync, token usage audit) need no policy entry.

**Mox (Carter's rulings, 3 Dec 2026):** the brief, the negotiation summary and the pending alert on; welcome seeds for new residents on; every other job off; the Edge City India knowledge snapshot off. Under sleep mode that snapshot is off by itself: a bare `wake` syncs nothing, and a wake with a pack syncs only that pack. So on a Mox box the control plane writes `PENDING_ALERT_ENABLED=true` into `.env` (a `KNOWLEDGE_SNAPSHOT_URL=` line there is no longer needed, and harmless), applies the Mox recipe, `bun install/post_village_policy.ts recipe --home <home> --community mox`, which turns on `daily_digest`, `negotiation_summary`, `pending_alert` and `welcome_seed` and nothing else (`COMMUNITY_RECIPES` in that file; it turns nothing off, so an opt-in made since stays; the same four `set` calls do the same), and fires only `daily-digest`, `negotiation-summary` and `pending-opportunity` (whether it also fires `digest-prepare`, the brief's overnight prefetch under the same `daily_digest` key, is open). `welcome_seed` is not a job: it lets the welcome create a new resident's seed intents (`docs/past-village-scheduled-jobs.md`). Edge City India has no recipe: its boxes keep the policy they have. The av-events guard refuses `recipe` to the agent, as it refuses `set`.

## Job firings per day

The source defaults (`install/install_index.ts`) and the counts below are per box.

| Job | Schedule today | Fires a day today | Under sleep mode |
|---|---|---|---|
| Edge — knowledge sync | every 30 min | 48 | 0 on the ticker. No Edge City India sync: only a pack syncs, at most once per wake, and only when the control plane names one |
| Edge — pending opportunity | hourly at :20 (installed paused since rc29) | 24 when on | 0 on the ticker. As many as the control plane fires it |
| Edge — memory signal sync, digest prepare, daily digest, token usage audit (with `TOKEN_USAGE_AUDIT_CRON`), opportunity drop (midday), negotiation summary, opportunity drop (evening), evening questions | once a day each | 1 each | 0 on the ticker. 1 each if fired |
| Templates (`Edge — template: …`) | the resident's | per schedule | 0 on the ticker |

## What sleep mode does not cover

- **The Index plugin's `Index morning`.** It belongs to its own installer. The v3 spec keeps it off the box.
- **A Hermes command run outside the overlay** (`hermes cron resume` from the agent's terminal is held by the av-events setting guard only for covered jobs). `wake` pauses whatever it finds running.
- **Where the times come from.** `configureVillageTimezone` writes the community's zone (`AV_COMMUNITY_TIMEZONE`, else Asia/Kolkata) when no zone is set.
