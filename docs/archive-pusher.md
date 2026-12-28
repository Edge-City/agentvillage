# The archive pusher (Discord spec slice 7, the box's half)

The research copy of a Mox resident's conversations with their agent (Discord spec v2.2 D15 and 3.5c, slice 7 items
7.0, 7.5, 7.5b and 7.6, with the errata after v2.2). A Mox box has no public
address, so nothing can pull its sessions: the box pushes the new part of Hermes's session store to the connector's
archive intake (control plane `src/archive-intake.js`, which holds the wire in its header). The intake checks consent,
writes the batch to the archive bucket encrypted to the research estate's key, and answers.

**What relay-only is, and is not.** Every relay-only check below reads
text in the box's own files, which the agent's own user can change (a YAML key split by an escaped line break, or
`ALLOW_DIRECT=true` in another env file, passes them). So these checks guard against an accident: they are not proof that
a row came through the relay. A box refused by them writes its reason into `archive-status.json` (`relay_refused`, by code:
`relay_url_unset`, `allow_direct_env`, `allow_direct_dotenv`, `relay_url_dotenv`, `relay_in_config`; and
`last_relay_refusal`), and the command's answer names it. The proof is the control plane's, and it is a switch-on gate: before the
pusher is on for any tenant, the control plane admits a direct-conversation row only when it can tie the row's session to a
conversation its own relay recorded as that tenant's direct conversation.

**Off by default.** Slice 4's overlay relay-only option is not in this repo, so the pusher has its own switch:
`AV_ARCHIVE_PUSH` (`1`, `true`, `yes` or `on`), read from the process environment only (the control plane's create
env), never from `$HERMES_HOME/.env`, and only on a relay-only box (`GATEWAY_RELAY_URL` set in the process
environment, `GATEWAY_RELAY_ALLOW_DIRECT_PLATFORMS` unset both there and in `$HERMES_HOME/.env`, which Hermes loads over
its environment). Off, nothing changes: the installer writes nothing for the pusher, and `bun install/sleep.ts wake`
prints and does exactly what it did before. The `.env` side is read failing closed: the overlay does not parse `.env` as
python-dotenv does, so only the name's absence, or exactly one plain `GATEWAY_RELAY_ALLOW_DIRECT_PLATFORMS=` line in a
file with no unterminated quote, counts as unset; any other form (quoted, exported, spaced, a second assignment, a
multi-line value) turns the pusher off. Two more Hermes paths hand a box back its native adapters, and both turn the
pusher off, read by text: `GATEWAY_RELAY_URL` named in `$HERMES_HOME/.env` at all (Hermes
loads it over the environment, and blank it leaves direct platforms on), and the relay platform named in
`$HERMES_HOME/config.yaml` or `gateway.json` (where `platforms.relay.enabled: false` stops the relay owning the
platforms): neither file may hold the word `relay`, in any case, or a quoted escape (`\x`, `\u`, `\U`, `\N`) that could
spell it; a file that exists but cannot be read refuses too. Both are read again before each batch, each retry and
each watcher push: when either turns false nothing more is sent and the watcher ends.

**The relay key.** The pusher signs with the box's relay enrolment pair, `GATEWAY_RELAY_ID` and `GATEWAY_RELAY_SECRET`,
read where the control plane puts them and where Hermes's relay adapter reads them: `$HERMES_HOME/.env` (the control
plane writes them there by `setEnv` and never into the machine's environment), the process environment only when the
file does not assign them. `GATEWAY_RELAY_URL` is read from the process environment only (the machine's create env):
the URL decides where the text goes, and `.env` is the agent's to write. The secret's custody decision is `hermes`
(`plugins/av-approval/custody_keys.json`): Hermes keeps it out of every agent-run child; the pusher is started by the
control plane's exec, not by the agent, and never logs it.

## The one rule

The session store on the box's volume is the source, and the pusher's mark moves only on the intake's answer: a
**receipt** for rows it wrote, or a **discard** its recorded answer authorises (rows it will not take). A `wait` moves
the mark only up to the first young row. So a failed or cut push loses nothing (the same rows go again), and a box
sleeps with an unpushed delta exactly as without one: it goes after the next wake.

## How it runs

| What | Where |
|---|---|
| The pusher | `install/archive_push.ts`, run as the agent from the overlay checkout; refused as root |
| The store read | `install/archive_store.ts`: `$HERMES_HOME/state.db` opened read-only in a child process (below) |
| The redaction | The data repo's `src/archive/redact.ts` (`archive_redaction_v5`) is private and never in this repo. The box fetches it at install from the control plane, `GET /relay/archive/redaction`, signed with its relay key like the offer and rows (`install/archive_redaction_install.ts`, run by `install.ts` with the switch on, and again by the pusher's `start` when it is missing), into `$HERMES_HOME/archive-redact/` (0700, files 0600, the pusher's user's). `install/archive_redaction.ts` holds the image's pin (each file's sha256) and loads only bytes that match it; without them no row is sent |
| The module sha | Every rows request carries `redaction_sha`, the sha of the redaction module that made the batch: the hex SHA-256 of the UTF-8 bytes of, for each pinned file in pin order, `<file> <sha256>\n` (name, one space, its 64 lowercase hex sha256, a newline), then `rule <rule>\n`. The box computes it from the files it verified against its pin (`moduleSha`), the control plane from the pin it serves; for the current pin it is `e34f25f2a9330db11868bb51d1bb8c6d77c283d6661bbfba21c840d93a9f2e20`. Another sha is refused 422 `redaction_pin_mismatch` (the mark stays; the box sends again once it holds the served module; the box reports it as `http_422_redaction_pin_mismatch`, and its own copy failing its pin at load is named apart, `redaction_module_pin_mismatch`); a control plane that cannot read its own module answers 503 `redaction_unavailable` (retried) |
| Lineage | Each line carries `lineage_root`: the root of its session's `sessions.parent_session_id` chain (a session with no parent is its own root), walked at most `LINEAGE_MAX_DEPTH` (64) steps, never through a session twice. When the walk breaks (the cap, a cycle, a parent with no session row or a malformed id) the root sent is the last id reached, with `lineage_cut: true`, counted in the status as `lineage_cut` |
| The mark | `$HERMES_HOME/state/archive.mark`: `{"v":1,"mark":<messages.id>,"intervals":[...]}` and nothing else (what is still owed is the control plane's, below), written temp, fsync, rename |
| One pusher | `$HERMES_HOME/state/archive.lock`; the watcher's own `state/archive.watch`. Each holds `<pid> <token> <identity>`, the identity on Linux the boot id and the process's start time (`/proc`). A lock is taken over when its pid is dead, or alive but another process (another identity: a pid reused after a stop or restart, pid 1 included), or this process's own pid in a lock it does not hold; an older pusher's lock with no identity is judged by its pid alone |
| The agent's DM rows | Only on a platform the resident's brief names as a way the agent connects: the take's `dm_platforms`, from the cp's `AGENT_DM_PLATFORMS_BY_BRIEF` (the Mox brief Discord and Telegram, India's av2 briefs Telegram). An agent row of a DM, or of any session off Discord, on another platform stays out, counted `left_out.platform_not_in_brief`; a take with no list (an older cp) names none; a malformed list is no answer. The cp refuses such a row too (422 `row_platform_not_in_brief`) |
| What the operator sees | `$HERMES_HOME/av-events/archive-status.json`: batches, messages and bytes today, the oldest take with no receipt, the last answer and error, the rows left out by reason (with the control plane's per-row codes, below), the rows sent with a broken lineage walk (`lineage_cut`), the runs ended on a refused store by code (`store_refused`), the last run's owed entries served (`owed_served`) and still waiting (`owed_waiting`), the code that ended its catch-up early (`owed_error`), the rows supplements got admitted (`owed_admitted`), the empty offers idle runs sent to ask what is owed (`owed_fetches`), the mark. Codes and counts only |

**Triggers.** Never a timer that could wake anything, never in front of a sleep:

- **Once after each start or resume.** With the switch on, `sleep.ts wake` (which the control plane runs as the agent
  after every start it makes) spawns `bun install/archive_push.ts start`, detached, and its line gains
  `"archive":"spawned"`. `start` sends the empty offer (`sessions: []`, from = to = the mark, so the intake can tell a
  quiet box from a silent pusher), pushes the delta, then stays as the watcher unless one is already running.
- **About 20 seconds after a turn ends.** The watcher stats `state.db` and its `-wal` every 5 seconds, reads the
  highest id when they change, and pushes once `messages` has not grown for 20 seconds with rows past the mark. It
  runs inside the box, is frozen with it, and calls nothing while the store is quiet, unless something is owed (next).
- **While something is owed.** Every run asks for what is owed and serves it, an idle run
  included: a run that had no offer answered (nothing past the mark) sends the empty offer at its mark first (a repeat
  of a recorded answer: the control plane records and charges nothing), and so does a run whose delta got rows admitted
  while something was owed (those rows may have tied a session the entries wait on). With nothing past the mark, the
  watcher runs such a push on the OWED CADENCE (`OWED_IDLE_MIN_MS`, `OWED_IDLE_MAX_MS`): at the next poll after a run
  whose supplements got rows admitted, while the control plane still lists something; 30 seconds, then 2 minutes, after
  a supplement that failed; else, while something is owed, after 1 hour, doubling after each such run that admitted
  nothing, up to 24 hours, back to 1 hour at any forward push or admission; with nothing owed, never. Only the
  control plane says nothing is owed (an answer listing no entry, or a wait: no grant). An owed run that got no answer
  (its store read failed first, `store_busy`, `store_unopenable` or `store_timeout` among them, or a request failed)
  learnt nothing: what was known owed stays owed, and it is tried again on a failed supplement's backoff (30 seconds,
  2 minutes, then the idle wait). So is a start whose run got no answer at all. Such a run takes
  no lease and never runs while rows wait past the mark. Why this and not a request per poll: an owed entry becomes
  payable only when the resident writes in its session, which reaches the box as a new row whose own push asks and
  serves (the control plane lists the payable entries, a session of them tied, first); the idle cadence catches only
  what that misses (a supplement failed past its retries, an answer lost, a batch confirmed later). Each owed run is one
  empty offer and at most 4 supplements (8 requests): at most 9 requests an hour from a box owed rows it cannot pay,
  falling to 9 a day, until the entries expire (90 days, the control plane's purge horizon, or the box's own retention
  when longer, at most 365 days: below).
- **The box's history retention.** Every offer carries `retention_days`: how many days the
  box's Hermes keeps an ended session's messages, read once a run from `$HERMES_HOME/config.yaml` as Hermes v2026.9.24
  reads it (`sessions.retention_days`, default 90; `null` when `sessions.auto_prune` is off or the retention negative:
  the store keeps its history; `install/archive_push.ts` `historyRetentionDays`, which cites the Hermes lines). When
  the pusher cannot read it (a `config.yaml` its text reader does not parse, such as a flow
  mapping, or `${VAR}` in the value, quoted or not, which Hermes expands; or a managed-scope `config.yaml` in
  `$HERMES_MANAGED_DIR` or `/etc/hermes`, which Hermes merges over the box's own; or a scope whose lookup failed with
  anything but "absent", such as EACCES or an I/O error), the offer says
  `retention_unreadable: true` instead, with no `retention_days`. The control plane
  keeps the box's owed entries for max(90 days, these days), never longer than 365 days; an unreadable box's for 90
  days, and it counts the box on its status read.

The first attempt of a trigger takes the overlay's keep-awake lease for 30 seconds (`sleep.ts hold --for 30`, under
sleep mode), once it holds the pusher's lock: a trigger that finds another pusher at work takes no lease while it
waits (the watcher looks again every 5 seconds); `busy` from the lease means nothing is done until the next trigger. A failure (no network, 5xx, 408, 409, 429)
is retried at 30 seconds, then 2 minutes, with no lease, then left for the next trigger. Any other refusal is left for
the next trigger. The mark never moves on a failure.

**A store that starts again.** A box rebuilt without its message store counts its messages from 1 again, so a batch can
have the marks of a batch its old store sent. The control plane compares what is offered and sent with what it holds
there and answers 409 `marks_taken`; a receipt whose `plain_sha` is not the one sent, for as many rows as were sent, is
read the same way. The pusher then offers the batch one row shorter, which gives it other marks. A batch of a single row
is held (`held_marks_taken` in the status) until the next message. Nothing is skipped.

**A push.** An offer, then rows. A batch is at most 500 rows of the store and 1 MiB of plain JSONL. The offer lists,
with no text, the sessions of the rows that could be sent. On `take` the pusher sends the `user` and `assistant` rows
of the listed sessions, off `skip_platforms`, redacted, gzip and base64, with `plain_sha`; everything else in the batch
is discarded. There is no lower bound in time: a new research agreement reaches the resident's own still-held
conversations before it and across earlier withdrawals (A137; the spec's 4 Dec consolidation, item 6), and
the paired control plane answers `reach_from: null`, except after a withdrawal whose deletion of the research copies the
control plane records as executed: then what that deletion removed does not come back, and
the take carries `reach_from` = that withdrawal's instant + 1 ms, so the rewind sends nothing at or before it. A
non-null `reach_from` (that, an answer from an intake built to the earlier "reach stops at the last withdrawal" rule,
or under a brief whose text limits time) is honoured, rows before it left out, and so are `withdrawn_gaps` (under a brief whose own text keeps withdrawn time out of research, Agent
Village's av2 notice): rows inside a gap are left out. The pusher never widens an answer it was given. What keeps an old consent from being widened is the control plane's brief-version gate
(`skip_platforms`) and its consent check at rows, not the pusher. On `wait` it discards only rows older than `settle_s` and
holds the rest until they are that old. At a take naming a consent interval it has not seen, it rewinds the mark to
the start of the store once and records the interval with the mark (so retroactive consent reaches rows it passed
over). The control plane replays a recorded answer only while its interval is the one open now; under a newer one
the same marks are answered afresh, so a box with no new message learns a new grant at its next start (its empty offer
at the unchanged mark) and rewinds once, and a one-row batch after the rewind is taken under the new grant. As a guard
against an intake that replays an older interval's answer, the pusher never sends rows under an interval older than
the newest it has seen: it offers the batch again one row shorter, so the marks are new.

**Whose words (A11).** A `user` row is sent only when the box can show it is its resident's own: on Discord, whose
connector routes by author, and only when Hermes neither marked it observed nor injected it (`display_kind` other
than `steer`). Every other platform can put other people's words, or an author the box cannot check, in a `user` row
(group and thread sessions, `[sender]` prefixes, channel history folded into the row, a DM whose counterpart is
whoever the allow-list admits, a script-built prompt), so those rows stay out and are counted
(`left_out.user_unknown_author`).

**The agent's rows (S4).** An `assistant` row is sent only from the resident's own conversation
with their agent: a direct message, or a mention exchange as the spec's 4.6b says. On Discord, through the connector,
every session is one of those (the box receives only its resident's DMs and mentions). Elsewhere only a session Hermes
typed `dm` on a person-to-agent chat platform (`DM_PLATFORMS` in `install/archive_push.ts`). There, group, channel and
thread sessions, cron, api, cli, webhook and local sessions, email, and any platform or chat type the box does not know
stay out, counted (`left_out.assistant_not_own_conversation`): the agent's reply there restates other people's words,
and one person's consent never takes another's. A Discord row goes with the type Hermes gave its session, and the
control plane refuses one that is not typed `dm` (`dm_unproven_label`, below).

**The DM proof, per row (Discord spec switch 9 row 3 restated).** The control
plane, not the box, decides whether a row goes to the R2 archive, by its own judgement, never by the row's labels alone:
only a row typed exactly `dm` on a platform it can prove (the take's `dm_provable`: Discord only), each resident row
tied to the message the relay itself delivered (the relay's own id for it, recorded by the relay when it accepted the
message), each agent row inside a session so tied. The box's part:

- **The proof capability.** Every offer and rows request says `dm_proof: 1`. A control plane at this proof holds a box
  without it at the offer (409 `dm_proof_required`, retried like any 409), so an older pusher's mark never moves past
  rows it could only have had refused; once the pusher is updated they are sent and proven.
- **What travels beside the rows, never in them.** Each rows request carries, only for lines typed `dm` on the take's
  `dm_provable` platforms and only for lines it sends: `dm_chats` (each session's chat id once, Hermes's
  `sessions.chat_id`) and `dm_msgs` (each resident row's relay id, Hermes's `messages.platform_message_id`: Hermes's
  relay adapter takes the relay frame's `message_id`, the connector's own row id, and the gateway keeps it on the user
  row it stores). Neither is in a line, an offer, the mark file, the status or a log line. A Telegram chat id, which is
  the resident's own Telegram user id, never leaves the box.
- **A refused row moves the mark.** The refusal is per row and counted on the receipt (`left_out`, tallied into the
  status); the batch's other rows are written, and the mark moves past the whole batch, so no later row waits.
- **What comes back: what is owed.** The only refusal that can change is an agent row whose session is not tied yet
  (`dm_unproven`: the agent wrote first and the resident has not answered, or every resident row of its session in
  that batch was refused, below). The control plane keeps it, per batch
  (`archive_owed`), recorded with the batch's own confirm: the box keeps nothing, so nothing on the box can be evicted
  or lost with a receipt. Each take answer lists some of it (`owed`: `{ from, to, sessions, supplement }`, at most 8,
  the entries a supplement can pay now first, each part least recently tried first, and `owed_count`; an entry expires
  90 days after it was owed, or at the box's longer retention, at most 365 days, counted). After its forward delta, or idle (above), each run answers up to `OWED_PER_RUN` (4)
  entries with a SUPPLEMENT: the store read again from the entry's from mark, only the owed sessions' rows in
  `(from, to]`, offered at those marks, sent with `supplement: n` as listed. The control plane keys it as its own batch
  (marks, interval, n), so it never meets the original's stored receipt, admits only the owed sessions' rows that are
  now proven, and lists the rest again with the next n. An entry the store no longer holds is sent empty, so it goes to
  the back. A supplement's failure ends the catch-up, never the run (`owed_error`): the delta is already sent.
- **What never comes back** (counted in `left_out` by the control plane's codes; only a new grant's rewind sends any of
  them again, under the same rules): rows off the provable platforms, Telegram and every other
  (`dm_platform_unprovable`); Discord rows typed group, thread, channel or forum, or untyped (`dm_unproven_label`), at
  any role; rows of a session Hermes kept no chat id for (`dm_no_chat_id`); a resident row Hermes kept no relay id for
  (`dm_no_relay_id`: a message merged into another's turn or steered into a running one); a resident row the relay did
  not deliver there, or whose id another row already used, or whose session is tied to another conversation
  (`dm_untied`, and with the last its session's agent rows); a resident row whose stored text is not the text the
  relay delivered (`dm_content_mismatch`: Hermes merged queued messages, stripped a leading timestamp, put a placeholder
  for an attachment, or the redaction cut a URL or a span); a resident row the relay delivered before the take's
  `reach_from` or inside one of its withdrawn gaps (`dm_delivered_before_reach`, `dm_delivered_in_gap`: the consent
  limits read on the relay's own delivery time; there is no other time window on the tie, so a row Hermes stamped long
  after or before its delivery is provable); a label the control plane does not know (`row_label_unknown`). Each of
  the five resident-row codes (`dm_no_relay_id`, `dm_untied`, `dm_content_mismatch`, `dm_delivered_before_reach`,
  `dm_delivered_in_gap`) refuses that row only: a tied resident row of the same session in
  the batch is admitted, and so are its agent rows; a session left with no tied resident row has its agent rows owed
  (`dm_unproven`, above), not lost. Every row off Discord is refused, so Edge City India's av2
  Telegram rows never enter this intake: India's archive is its own path. Owed rows of a closed interval are not
  served again: a new grant's rewind re-sends them and they are owed again under it.

## Reading the store (7.0)

The store is SQLite in WAL mode (the box image's Hermes links SQLite 3.53.4). A WAL reader never blocks the writer.
The read:

- runs in a child process (`bun install/archive_store.ts read|max`) with only `HERMES_HOME` and `PATH`, killed after
  10 seconds; text is read only for `user` and `assistant` rows, cut to 1 MiB a row, and a read stops once its text
  passes 1 MiB;
- opens with `SQLITE_OPEN_READONLY | SQLITE_OPEN_NOFOLLOW` and `PRAGMA query_only`: no write, no checkpoint;
- refuses a store not in WAL mode (a reader's lock would block the writer there; read from the file's own header,
  so a DELETE-mode store with no sidecars is refused `store_not_wal`, never mistaken for one no gateway has open), a link, a file with a second link
  or another owner (the store, its `-wal`, its `-shm`), a store swapped between the check and the open (every
  descriptor SQLite opened must be one of the files checked), a store whose sidecars are absent (nothing is created),
  and tables that are not exactly Hermes v2026.9.24's (`messages` and `sessions` as plain tables, the same columns).

A store the pusher refuses (`store_not_wal`, `store_schema`, ...; not a busy store or a read past its time) ends the
run before anything is sent, the start's empty offer included, and is counted in the status (`store_refused`) and
logged by code. With no offer the control plane sees the box silent: its
`archive_silent` alarm fires after 48 hours. This is a counted, visible state, not a fallback: a reader of a DELETE-mode
store would block the gateway's commits. Hermes keeps a store out of WAL on a SQLite with the WAL-reset bug (3.7.0 to
3.51.2; `hermes_state_wal.py`), which is what CI's runner Python links (the 7.0 live-writer test now asks
the writer's Python and uses the plain writer there, and a test of its own checks the refusal of Hermes's DELETE-mode
store). The box image's Hermes links 3.53.4, outside that range.

## What a live box must still prove

- The exec that runs `sleep.ts wake` carries `GATEWAY_RELAY_URL` and `AV_ARCHIVE_PUSH` (the machine's environment),
  the box's `$HERMES_HOME/.env` holds `GATEWAY_RELAY_ID` and `_SECRET` (the control plane's `setEnv`), and a detached
  child outlives that exec on Fly. The control plane's create allow list does not yet carry `AV_ARCHIVE_PUSH`: until
  it does, no box can turn the pusher on.
- The keep-awake lease holds a real Hermes awake for the push: one lease of at most 30 seconds per trigger, so the box
  is never held past Hermes's own idle tail by more than that lease (D15's bound; by design, not measured).
- U21: a delta left unpushed across a real suspend arrives after the wake.
- `PRAGMA journal_mode` on the box's `state.db` reads `wal`: the image's SQLite is outside the WAL-reset
  range, so Hermes keeps WAL; a box that reads `delete` shows `store_refused.store_not_wal` in its status and goes
  silent to the control plane.
- A Hermes upgrade that changes `messages` or `sessions` stops the read (`store_schema`) until the column lists in
  `install/archive_store.ts` are updated.
- The DM proof on a live box (switch 9 checklist, row 3b): the chat id Hermes keeps on a Discord DM session through the
  relay is the channel id the relay records, and a resident row's `messages.platform_message_id` is the connector's
  row id it was delivered under. Read from Hermes v2026.9.24's code, not yet seen live; until it is, the control plane
  admits nothing, which is the safe failure.
- The install exec carries `GATEWAY_RELAY_URL` and the switch, the `.env` it reads holds the relay pair, and it runs
  as the agent's user, so `install.ts` fetches the
  redaction module (`agentvillage-install: archive_redaction=installed`). As root the step refuses
  (`redaction_as_root`): root's files would be unreadable to the pusher. Either way the pusher's `start` (the agent's
  user) fetches it when it is missing, and every load checks the pin. The module is private code: its directory is
  0700 and its files 0600, the pusher's user's. The pusher runs as the agent's user, so the agent can read it (it
  cannot change what is loaded: the pin is checked on every load).

## What the box does not guard

The pusher runs as the agent's user, with a relay key the agent can read (its own `$HERMES_HOME/.env`). So the agent
itself can run `archive_push.ts push` with an environment of its choosing (the switch is advisory against it), edit
or rewind the mark, or sign rows of its own making inside a take: unredacted text, or other people's words presented
as its resident's. Nothing here lets it change what root runs, and a changed redaction module fails the pin. The
intake checks consent and structure only; the estate re-applies redaction (D15), but nothing downstream re-checks
authorship. This belongs in the switch-on read.
