# The evening outcome ask: `outcome.asked` and the resident's answer (DATA-42, overlay half)

**Superseded by the suggestion rating cards** (agentvillage-data `docs/design/suggestion-rating.md`;
here `plugins/av-rate`, `plugins/av-events/_rating_cards.py`, `skills/index-network/scripts/rating-cards.ts`),
2026-10-21: the text path below runs only with `AV_OUTCOME_TEXT_ASK` on (default off); removal next release.

Status: **as built**, 2026-10-05, after the orchestrator's rulings on the design note (R2 and
rulings 1 to 7) and fix rounds 1 (F1 to F11), 2 and 3 on PR #198, plus M2b and its fix round 1
(§8: the plugin can read the intention an ask is about; the trigger's writer is off until a link
exists). Data-repo references are to `agentvillage-data` origin/main (`10ef97b` and `86ece39` for
§8). Hermes
references are to `~/.hermes/hermes-agent` at tag `v2026.9.24`.

## What changed from the design note

On the base branch the 19:00 evening job asked no outcome question. It reminded the resident about
a *pending* match. The only outcome question was the 14:00 follow-up's line under each new
connection, "After you follow up, reply met, not useful, or missed", and one message could name up
to six people. Ruling R2 made the evening job the outcome ask and removed that line, so at most one
question is ever open.

## 1. The ask (the trigger's half)

**Announcement date.** The 14:00 follow-up already records each newly accepted connection it
announces, once (`negotiationSummary.reportedCompletedIds`). It now also records the village date
it announced each one: `negotiationSummary.announcedOn`, in
`skills/index-network/scripts/summarize-negotiations.ts` at the write near line 429. Connections
reported before this change have no date. The evening run dates them "today", so they become due
two days later (`backfillAnnounced` in `outcome-ask.ts`).

**The plugin must be on.** The evening action (`eveningAction` in `proactive.ts`) first tries the
outcome ask (`outcomeAskDecision`). Before anything else it checks that the av-events plugin would
record the ask (`outcomePluginOff`):

- `AV_EVENTS_TOKEN` must not be blank (a blank token is also how consent is revoked);
- `AV_EVENTS_ENABLED` must not be one of the plugin's off spellings (`0`, `false`, `no`, `off`,
  trimmed, any case);
- `AV_HOOKS_DISABLED` must not name `outcome_ask` or `post_llm_call`, the hook that arms.

All are read like every other variable the trigger reads, from the environment, else
`$HERMES_HOME/.env`. Without this check, a tenant whose plugin idles was asked the same question
evening after evening, for every connection, and nothing recorded it. The states the trigger
cannot see (the plugin auto-degraded or not loaded, a degraded cron session) are bounded by
`MAX_ATTEMPTS`, which is two evenings.

**The asked ledger must be readable.** The trigger reads the plugin's asked ledger
`av-events/proactive/outcome-asked.json` (`readAskedIds`) with the plugin's own refusal test: a
regular file, not a symlink; owned by this user; no group or other bits; at most 256 KB; in a
directory owned by this user that others cannot write; JSON of the form `{"asked": {...}}`. A
ledger that does not exist yet is empty. A ledger that exists but fails the test means no ask
tonight. The plugin never overwrites a ledger it refuses (§2), so it could record no new ask, and
asking anyway would ask the same subject again.

**The pick.** A subject is due (`dueSubjects`) when all of these hold:

- the follow-up announced it `DUE_AFTER_DAYS` = 2 or more village days ago;
- it is not in the asked ledger;
- the trigger has not already staged it today;
- the trigger has staged it on fewer than `MAX_ATTEMPTS` = 2 evenings;
- its id can be an envelope id.

The oldest announcement goes first, then the lowest id. Only when something is due does the
evening read Index (`list_opportunities`, status `accepted`). It then takes the first due subject
that Index still lists as accepted.

**The question.** The name goes through `cleanName`, the same path as every other name. The
Script Output is `{job: "evening-note", date, outcomeQuestion}`, and `outcomeQuestion` is exactly
`Did you and <name> meet? Reply met, not useful, or missed.` (`outcomeQuestion` in
`outcome-ask.ts`). The evening prompt (`skills/index-network/prompts/ask-questions.md`) says to
deliver it word for word and nothing else. It keeps the Script Error line every prompt now carries.
The text is scanned with the rest of the Script Output as before. The trigger's cleaning and
scanning are unchanged.

**Falling back.** The evening writes today's reminder, exactly as before, in each of these cases.
None of them records anything about the subject, which stays due:

- the plugin is off;
- the asked ledger is unreadable;
- nothing is due;
- Index cannot be read;
- the due connection is no longer listed;
- no listed due subject has a name that cleans. A subject whose name does not clean is passed
  over that evening and the next due subject is asked. The skipped subject records no attempt,
  stays due, and is counted in the run log's `withheld`, on a fallback too.

The reason is a code in `triggers.jsonl` (`detail`: `outcome-ask`, `outcome-ask-plugin-off`,
`outcome-ask-ledger-unreadable`, `outcome-ask-none-due`, `outcome-ask-index-unavailable`,
`outcome-ask-not-listed`, `outcome-ask-name-withheld`).

**The stage file.** When the trigger wakes the model with the question, it writes
`av-events/proactive/outcome-ask-evening.json` (`writeStage`). The file is 0600 in a 0700
directory, written by temp file and rename. It holds ids and a hash only:
`{v: 1, action, date, staged_at, asked_by: "outcome_cron", window_days: 1, question_sha256, subjects: [{outcome_id, opportunity_id}]}`,
where `question_sha256` is the plain SHA-256 of the question key (§2) of the exact question the
trigger hands the model (`questionSha256` in `outcome-ask.ts`), and
with `outcome_id` = `opp-outcome:<opportunity id>`. That is version 1, byte for byte as before M2b.
Version 2 adds `intention_id` and `intention_reason` to the subject, the intention the connection
belongs to or null and why. The plugin reads it, but the trigger does not write it while
`STAGE_FORMAT_V2` is off (§8).

The write happens inside the state lock, just before the day mark (`beforeWake` in
`runAgentAction`). A stage that cannot be written leaves the run silent with the day unmarked. The
run records the attempt (`outcomeAsk.attempts`), not an ask.

Every evening run first removes any stage left by an earlier run (`clearStage`). Without that, a
reminder written later could be armed as an ask. Two triggers racing leave one stage: the second is
`done-today` under the lock. The once-per-day mark now counts a mark of today or tomorrow
(`doneToday`), so a clock that moved back is silent and stages nothing. A corrupt state file is
renamed aside (`readStateHealing`). The run then starts from empty, which drops the announcement
dates and attempts with it, and nothing is due until the follow-up announces again.

## 2. Arm, confirm, emit (the plugin's half)

This is `plugins/av-events/_outcome_ask.py`, wired in `__init__.py` (`_outcome_arm`,
`_outcome_note_answer`) and `_collector.py` (`outcome_tick`, run on the cron tail's one-minute
cadence).

**Arm** (`arm`, from `post_llm_call`). Cron sessions are handled explicitly: arming runs only in a
cron session (`_is_cron_session`), and only for a Hermes task id of the form
`cron:<12 hex>:<32 hex>` (`cron/scheduler.py:2302`). The job must be the installer's "Edge —
evening questions": its id has to be in `installed_jobs.json` and its name has to match exactly in
`jobs.json`, the same test as for `cron.run`. A participant's job with the same name never arms.

These cases remove the stage and arm nothing:

- the stage file is refused on read;
- Hermes's ledger has no row for the run, or its row names another job;
- the stage was written before Hermes claimed the run, after the reply, or over 15 minutes ago;
- the reply is Hermes's silence marker (`is_silent`, the same test as `scheduler.py:2985-2993`);
- the reply, normalised, is not exactly the fixed question (`is_the_question`). A second person
  added, a second question in the name slot, a reminder about someone else, or Hermes's "Sorry, I
  hit an error" text is treated as silent: no event, and the subject stays due;
- the SHA-256 of the normalised reply's question key is not the stage's `question_sha256`
  (`question_mismatch`). The reply has the question's shape, but it is not the question the
  trigger showed. Examples are other text in the name slot with no question mark ("Maya (and
  Ravi)", a reminder, a markdown link as the name) or another name. A stage without
  `question_sha256` is refused.

**The question's rules** are all in `plugins/av-events/outcome_question.json`, which the plugin
reads and the bun test that pins the evening prompt's sentence reads too. The file also holds a
table of replies that arm and replies that do not, and both suites check every entry:

- `sentence`: `Did you and [^?\n]{1,64} meet\? [Rr][Ee][Pp][Ll][Yy] met, not useful, or missed\.?`.
  The name slot refuses `?` and newlines. "Reply" matches in any case, and the final full stop is
  optional. Bold around the name alone fits the slot.
- `normalise`, for matching only (`normalise_reply`): non-breaking and other special spaces become
  spaces; the reply is stripped; one trailing manage line (`normalise.manage_line`, any of the five
  DATA-373 labels including the token usage audit's Usage report, e.g. `(Evening questions message - you can ask me to stop or manage it)`, or its Japanese
  form; a model slip on the question) comes off and it is stripped again; trailing emoji come
  off; one pair of `**`, `*`, `_` or quote marks
  around the whole reply comes off; then it is stripped and trailing emoji come off again. The
  reply then has to match `^sentence$` in full. The message hash stays the hash of the reply
  exactly as it is, equal to `message.out`'s.
- `key`: the question key (`question_key` in the plugin, `questionKey` in the trigger). The
  special spaces become spaces; every character of `key.remove` (`*`, `_`, `` ` ``, `~`) is
  deleted; runs of ASCII whitespace become one space; the result is stripped, one final full stop
  comes off, and it is lower-cased by Unicode default lower case (Python `str.lower`, TypeScript
  `toLowerCase`). Bold around the name therefore gives the same key as the plain name. Each arming
  case in the file carries its expected key and SHA-256. pytest checks the plugin against them, and
  bun checks the trigger against them, including `ß`, a final sigma and a dotted capital I. The
  `mismatch` list holds replies that fit the sentence but are not the question shown.

Otherwise the stage is renamed to `av-events/outcome-ask/armed/<execution>.claim`. The rename is
the claim, so two processes cannot both take it. The claim is then written as `<execution>.json`
with the reply's keyed hash and the keyed hash of the question key (`question_hash`, never the
text). The question hash goes with the ask into `outcome-ask/asks.json`. The flusher's stale-stage
sweep also removes a stage no run reached.

**Confirm and emit** (`tick`). The tick holds an exclusive non-blocking `flock`, because every
plugin-loading process ticks. It reads Hermes's executions ledger (`read_ledger`), which tells a
failed read (no file, a lock held past the timeout) from an empty one.

The armed file is re-checked against the ledger row. Then, when the run is terminal, `completed`
and `delivery_outcome` is `delivered` or `queued`, the tick does three things:

- emits one `outcome.asked` per subject;
- records the subject in `av-events/proactive/outcome-asked.json`, the only thing that makes the
  trigger treat a subject as asked;
- removes the armed file.

When the asked ledger exists but is refused on read (wrong mode after a restore, say), is not
JSON, or is not the ledger's shape, the tick leaves it alone and logs `asked_ledger_refused`.
Replacing it with only the new entry would make every subject in it due again. The event is
emitted as usual, and the trigger asks nobody while the ledger stays unreadable (§1). A write that
fails is logged as `asked_ledger_unwritable`.

On a Hermes without the column, any completed run counts. Every other end drops the armed file
with no event (`not_delivered`), and the subject stays due the next evening: `failed`,
`suppressed`, `not_configured`, a null outcome, or a `failed`/`unknown` status. An armed run the
ledger never finishes is dropped after 72 hours.

The `outcome.asked@1` fields (`src/schemas/index.ts:1716-1727`):

- `message_hash`: the keyed hash of the model's reply, equal to that turn's `message.out`
  `content_hash`. Null in `metadata` capture.
- `window_days`: 1.
- `asked_by`: `outcome_cron`.
- Envelope `outcome_id` (required, `REQUIRED_REFS`) and `opportunity_id`, so
  `opportunity_outcome` links it and the funnel reaches the intention through the opportunity.
- `session_id`: the cron run's, accepted only in Hermes's `cron_<that job>_<stamp>` form.
- `run_id`: built from the ledger row.
- Envelope `intention_id` and payload `intention_reason` (M2b, §8): the intention the stage named,
  carried through the armed file, or null with a code. Null with `not_recorded` on every ask while
  the trigger writes version 1.
- `occurred_at`: the ledger's `finished_at`; `occurred_at_earliest` is the ledger's claim time.
- `evidence_class`: `agent_report`. An ask never classifies.
- `event_id`: a uuid7 derived from the execution and the outcome (`derived_uuid7`), so a second
  process derives the same row.

**The hash is of the reply, not of the Telegram text.** Unless `cron.wrap_response` is false,
Hermes wraps a cron delivery in a "Cronjob Response: <name>" header (with the job id) and a
"To stop or manage this job, send me a new message ..." footer (`cron/scheduler_delivery.py:1944-1966`).
Since DATA-373 the installer and the digest-cron reconcile set it false, so a delivery carries the
reply with no header or footer; Hermes still extracts MEDIA tags from it and redacts credentials at
the same chokepoint (`:1973-1978`). Each delivering prompt ends its reply with its own manage line
(the evening job: `(Evening questions message - you can ask me to stop or manage it)`, never on the
outcome question, which stays the whole reply). Hermes may also prepend a fallback-model notice
(`cron/scheduler.py:2531-2535`), which the overlay does not turn off.

## 3. The answer

**Noting** (`_outcome_note_answer` in `__init__.py`, then `note_answer`). Only these turns are
considered: the resident's own message (`pre_llm_call`) in a Telegram session whose Hermes chat
type is `dm` (`HERMES_SESSION_CHAT_TYPE` from `gateway/session_context.py`, else the environment).
Never these:

- a cron run;
- a subagent's goal;
- a turn Hermes injected;
- another platform;
- a group, channel or thread;
- a chat whose type is unknown;
- anything in `metadata` capture.

While an ask may be open (an armed file or a delivered ask on file), **every** such message is
noted in this process's memory as a time and a sequence number, never its text. That is what lets
the tick tell whether an answer was the resident's next message.

**The reply pointer.** A message sent as a Telegram reply carries Hermes's
`[Replying to (your previous message): "…"]` pointer (`gateway/run_inbound.py:1581-1590` at the
tag). The pointer is removed and the rest is matched.

The question sentence is then looked for in the quote with the unanchored `sentence`, and its key
is hashed the same way as at arm time (`quoted_question_key`). The note keeps that hash, in memory
only. It decides which ask the pointer addresses (see Counting).

What Hermes quotes, at the tag:

- `_prepend_inbound_reply_context` does not truncate. It deliberately keeps the whole quoted text
  ("a preview here silently loses later list items").
- The Telegram adapter (`plugins/platforms/telegram/adapter.py` `_reply_context`) passes
  Telegram's native partial quote when the resident selected part of the message. Otherwise it
  passes the full replied-to text as Telegram returns it: plain text, markup rendered away,
  Hermes's cron header included.
- The Telegram adapter never sets `reply_to_is_own_message`, so the pointer reads
  `[Replying to: "…"]`.

So a full question survives in the quote unless the resident quoted only part of it. That is why
the key drops markup: the model's `**Maya**` comes back as `Maya`.

**The matcher** (`outcome_reply_v2`, `parse_answer`). The message is trimmed, case-folded, and
stripped of trailing `.`, `!`, whitespace and emoji only. A message containing `?`, or starting
with `>` or a quote mark, is not an answer. The whole normalised message must be one of these:

| Normalised message | Value |
|---|---|
| `met`, `we met`, `yes`, `yes we met`, `yep` | `met` |
| `useful`, `very useful`, `met and useful` | `useful` |
| `not useful`, `met not useful`, `met but not useful` | `not_useful` |
| `missed`, `missed it`, `no`, `nope`, `not met`, `did not meet`, `didn't meet`, `didnt meet` | `missed` |
| `didn't happen`, `did not happen` | `did_not_happen` |

The values are the registered `outcome.reported@1` list (`src/schemas/index.ts:1729-1741`).
`core.outcomes` reads `met` and `useful` as `reported_useful`, and `not_useful`, `missed` and
`did_not_happen` as `not_useful` (`dbt/models/core/outcomes.sql:125-126`). A phone types the
apostrophe as `’`; both spellings count. Anything else is not an answer: "met, and it was great",
"met?", "> met", "met\n\nthanks".

A match is noted in memory with the value, the time, its sequence number, whether it carried a
passing pointer and the keyed hash of the question it quoted, and the session and turn ids. A
restart drops notes the tick has not taken yet.

**Counting** (in `tick`). An answer note counts for the latest ask **delivered** before it, ordered
and compared by the ledger's finish, and only when that ask meets all of these:

- it is the installer's evening job and was delivered, re-checked against the ledger;
- it is not yet answered;
- the message came within 24 hours of it;
- one of these holds:
  - the quoted question's hash equals this ask's `question_hash`, so it is a Telegram reply to
    this ask's own question; or
  - the message quotes no question this plugin knows, and it is the resident's first message
    after the ask was delivered.

A pointer whose quoted question's hash equals another delivered ask's is never counted for the open
ask, even as the next message (`answer_other_ask`). A quoted question whose hash matches more than
one delivered ask on file emits nothing (`answer_ambiguous`). The asks counted are those delivered
before the message and within the 48 hours asks are kept. This happens when two people with the
same cleaned name were asked on consecutive evenings: their questions are identical.

A pointer whose quote holds no question sentence, or one that matches no ask, gives no bypass, and
the message is judged by the next-message rule alone. Examples are a native partial quote, a reply
to the follow-up or the brief, or the resident's own message.

**After a restart.** The message log starts empty and its floor is the process start time. "Next
message" cannot be shown for an ask delivered before the restart, so a plain match for it does not
count: the answer is lost, never assigned wrongly. A reply to that ask's own question still counts.

A note whose candidate ask is armed but not yet confirmed waits, when that ask armed before the
message and after the latest delivered ask. An armed ask is delivered after its arm time, so a
message before its arm time can never be its answer.

When the tick's ledger read failed, no answer is judged: each pending answer is kept for the next
tick, up to 24 hours after it was sent (`ledger_unreadable`, then `answer_expired`).

It then emits `outcome.reported@1`:

- `value` and `matcher_version: outcome_reply_v2`;
- `evidence_class: self_report`, `actor: participant`;
- the ask's `outcome_id` and `opportunity_id`;
- the ask's envelope `intention_id` and payload `intention_reason`, read from the ask on file
  (never recomputed), so an answer always names what its ask named (§8);
- `in_reply_to_event_id` = the ask's event id;
- an event id derived from the ask, so ingest keeps at most one answer per ask.

There is no text and no hash of the reply. These cases emit nothing:

- a note older than 24 hours;
- a second answer to the same ask;
- a note with no ask delivered before it;
- a note whose ask was never delivered;
- a match that is not the resident's next message and does not reply to this ask's question
  (`answer_not_next`). This includes a plain match for an ask delivered before this process
  started, or before message times were dropped from memory (more than 500 kept);
- a reply to another ask's question (`answer_other_ask`), or to a question two asks share
  (`answer_ambiguous`).

An answer to yesterday's question sent while tonight's run is in progress stays with yesterday's
subject: tonight's run has asked nothing until Hermes delivers it. An answer sent after a newer
ask was delivered belongs to the newer ask.

**Self-report never raises a verified measure.** `core.outcomes` maps `reported` only to
`reported_useful` or `not_useful` (`dbt/models/core/outcomes.sql:125`). `verified_useful` needs an
`outcome.verified` at `platform_record` or stronger from a corroborating token (`outcomes.sql:145-146`),
and a plugin token may not send `outcome.verified` at all (`src/evidence.ts:225-237`).

## 4. Trust boundary

**Everything in the agent's home is writable by the agent.** The model has terminal and file
tools there, and text that steered it can use them. That covers every file this module reads or
writes: the stage, the armed files, the asks on file and the asked ledger. It covers Hermes's
executions ledger, the event buffer, the tenant's hash key, and the plugin's own source. None of
the file checks below stops a forger. A forger who can write the home can write a well-formed file,
insert a ledger row, drop a finished event into the buffer, or edit the plugin.

**The only boundary is the data side.** Events sent with a plugin token are capped there:

- an ask is stored at the plugin cap, `agent_report`, and never classifies;
- an answer is `self_report` from `actor: participant`;
- `core.outcomes` maps a report to `reported_useful` at most;
- `verified_useful` needs an `outcome.verified` at `platform_record` or stronger from a
  corroborating token, and a plugin token may not send `outcome.verified` at all
  (`src/evidence.ts:225-237`).

So the most a forger in the home can produce is agent-asserted asks and self-reported answers,
which never count as verified.

**What the file checks still do.** They catch accidents, not forgers: a stale stage from an
earlier run, a stage no run reached, a half-written file, a run that was never delivered, two
processes racing for one stage. These checks remain (whether to cut any is the owner's decision):

- a file must be a regular file (a symlink is removed, never followed), owned by this user, with no
  group or other bits, under a size cap (2 KB for a stage or armed file, 16 KB for the asks,
  256 KB for the asked ledger), in a directory owned by this user that others cannot write;
- exactly the expected keys, each of the expected shape: ids by pattern, one subject whose
  `outcome_id` is `opp-outcome:` plus its own `opportunity_id` and whose intention is an id with a
  null reason or a null id with a known reason (§8), constants where the value is fixed,
  a stage `date` that is the village date of its `staged_at`, a 64-hex hash, an armed file named
  for its own execution with a session id of its own job's form;
- the event type, `actor`, `evidence_class`, `asked_by`, `window_days`, `run_id` and every
  timestamp come from this code and from Hermes's ledger, not from this module's files;
- a stage must fall inside the run the plugin saw, and an armed file inside its ledger row's
  window, for the installer's evening job, delivered, at most once per execution;
- in memory, when this process saw a run's reply, the armed file must be what it armed, and an ask
  it emitted cannot have its subject switched on file;
- each ask on file is re-checked against the ledger every time it could take an answer;
- each answer's event id is derived from its ask, so ingest keeps at most one answer per ask.

**The asked ledger.** An altered `outcome-asked.json` can mark a subject asked, so it is never
asked (denial). Or it can drop one, so it is asked again, which the trigger caps at three
evenings. One the plugin refuses stops every ask until it is fixed (§1, §2).

## 5. The data half

No schema change and no new registration: both payloads fit `@1` as registered, M2b's
`intention_reason` included (§8). The plugin's
producer-allowlist row (`src/evidence.ts:409-451`) lacks `outcome.asked` and `outcome.reported`;
`agentvillage-d4` has taken that change, and data PR #254 (DATA-327) carries it, merged at
`86ece39`. **Until it is released, ingest quarantines both types as `producer_not_allowed`.** `quarantine:replay` re-checks the allowlist with the original token's
provenance (`src/ingest/replay.ts:155`), so they are replayed after it.

## 6. Switches, logs, files

- `outcome_ask` in `AV_HOOKS_DISABLED` turns off arming, answers and the tick, and the trigger
  then asks nobody. A blank `AV_EVENTS_TOKEN` idles the plugin, and the trigger asks nobody either.
  A failure in any of them never costs the turn's `message.*` event.
- Logs carry codes and counts only: `outcome_ask armed`, `outcome_ask not_the_question`,
  `outcome_ask_tick asked=1 answered=1`, `answer_not_next`, `answer_other_ask`, `answer_ambiguous`, `question_mismatch`, `ledger_unreadable`,
  `asked_ledger_refused`, and the trigger's `detail` codes.
- Files, all under `$HERMES_HOME/av-events/`, ids, times and codes only:
  - `proactive/outcome-ask-evening.json`: the stage, written by the trigger.
  - `proactive/outcome-asked.json`: the asked ledger, written by the plugin and read by the trigger.
  - `outcome-ask/armed/`, `outcome-ask/asks.json` (delivered asks: execution, subject and the
    question's keyed hash, kept for 48 hours) and `outcome-ask/.lock`: the plugin's own.
  - Answers and the resident's message times are never written to disk.
- `plugins/av-events/outcome_question.json`: the fixed question's sentence, normalise steps, key
  rule and shared cases, shipped with the plugin.

## 7. Tests and the canary

**Bun:**

- `skills/index-network/scripts/tests/outcome-ask.test.ts`:
  - the question exactly, with the cleaned name, and the 0600 ids-only stage;
  - each fallback, with the subject staying due, including the plugin off (blank token in the
    environment or `.env`, token nowhere, `outcome_ask` disabled) and an asked ledger the plugin
    would refuse (mode, not JSON, wrong shape, symlink, shared directory);
  - the `withheld` count on a fallback;
  - the plugin off also by `AV_EVENTS_ENABLED` or `post_llm_call` disabled;
  - an unconfirmed ask due again, on two evenings at most;
  - an asked subject never asked again;
  - an old stage removed;
  - `done-today` leaving the earlier stage, and two racing triggers leaving one stage;
  - the backfill;
  - M2b fix round 1: with `STAGE_FORMAT_V2` off, the stage file is byte for byte the frozen
    stage from `dbabadad` for four asks, with or without a link, and end to end;
  - M2b, with the writer turned on through the option: the stage names one known intention, says
    `ambiguous` for several and `not_linked` for none, holds exactly its keys and no text;
    `intentionLink` and `stageFor` refuse anything that is not an id, and never write
    `not_recorded`.
- `install/tests/proactive_jobs.test.ts`: the 14:00 prompt no longer asks; the evening prompt
  carries the fixed sentence, and it and `outcomeQuestion` match the shared pattern in
  `outcome_question.json`; no prompt of the six needs a tool call.
- `delivery-cooldown.test.ts`: the follow-up records `announcedOn`.

**Pytest** (`plugins/av-events/tests/test_outcome_ask.py`):

- The ask:
  - emitted only when the run is delivered or queued, with the hash equal to `message.out`'s;
  - nothing on `[SILENT]`, and nothing on a reply that is not exactly the fixed question; every
    entry of `outcome_question.json`'s `cases` (also checked by the bun prompt test), with the
    hash still the reply's own;
  - nothing on any failed delivery, and the subject stays due;
  - a refused asked ledger left alone, with the ask still emitted;
  - no delivery column means a completed run counts;
  - a stale or future stage is removed;
  - two runs arm one stage once;
  - only the installer's evening job arms;
  - cron sessions are handled explicitly;
  - `metadata` capture sends a null hash;
  - an armed run survives a restart;
  - the kill switch; fail-open.
- The answer:
  - every value in the table, with the right ids and `self_report`, and the non-answers;
  - the note's keys, and the resident's message times held as times only;
  - a reply pointer quoting the open ask's question counts, from the delivered text as Telegram
    quotes it; a reply to any other message does not;
  - a reply to yesterday's question is never counted for tonight's ask, even as the next message;
  - a pointer quoting the resident's own message, or a truncated quote, gives no bypass;
  - only the resident's next message after the ask counts, unless it replies to that question;
  - after a restart, a plain match for an earlier ask does not count, and a reply to its question
    still does;
  - nothing after 24 hours;
  - after a newer ask was delivered, it goes to the newer ask; while the newer run is in
    progress, it stays with the ask the resident saw; a message before a delivery is not its answer;
  - an earlier answer keeps its own ask;
  - an answer kept through a failed ledger read, and dropped after 24 hours;
  - no ask open; a second answer; an answer before confirmation; an undelivered ask;
  - group, channel, thread or unknown chat; CLI, subagent and injected turns;
  - nothing in `metadata` capture;
  - after a restart, a second answer reuses the first one's event id.
- The intention (M2b, §8): one known intention, several and none, on both events; an answer after
  a restart still carries the ask's intention from file; a version 1 stage (what the trigger
  writes), a version 1 armed file and a four-key ask on file each give `not_recorded` without a
  crash, and are written back in their own shape; an intention switched in the armed file or on
  file after the ask takes nothing; both events stay schema version 1 with exactly their envelope
  and payload keys; a stage with a bad intention field, an id with a trailing, leading or embedded
  newline or space, or a version that is not an integer is refused.
- The roll (§8): the plugin module from `dbabadad` (a frozen test vector) arms, confirms, records
  and answers the stage the new trigger writes; after a roll-back it confirms an ask this plugin
  armed and answers one this plugin asked; this plugin confirms and answers one the old plugin
  armed; the old plugin refuses a version 2 stage, the reason the writer is off.
- The file checks (§4): forged or altered stage files, armed files and asks on file are refused.
  Each forged armed-file case builds its times from the finish it writes, and a control case shows
  the same file without its fault is accepted.

**Live canary** (Carter's dogfood tenant, after the roll):

1. Have an accepted connection announced at 14:00 two days earlier. At 19:00, `triggers.jsonl`
   shows `detail: outcome-ask`, and the stage file appears and is gone within the run.
2. The buffer holds one `outcome.asked` whose `message_hash` equals that session's `message.out`
   `content_hash`. The same execution's `cron.run` shows `delivered`, and the subject is in
   `outcome-asked.json`.
3. Reply `met` in the DM as the next message. One `outcome.reported` follows with
   `in_reply_to_event_id` = the ask.
4. Reply `met` again. Nothing more is emitted.
5. On the data side, `producer_not_allowed` quarantine rows until d4's release. After the replay,
   one `core.outcomes` row with `reported_useful`, linked through `opportunity_outcome`.
6. Check one thing only a live gateway can show: that `HERMES_SESSION_CHAT_TYPE` reads `dm` inside
   `pre_llm_call`. If it does not, no answer is ever noted.

## 8. The intention an ask is about (M2b): the reader ships, the writer is off

**Why.** The headline metric is verified useful outcomes per eligible intention, and
`marts.intention_funnel` assigns each outcome to exactly one intention: the one the outcome's own
bridge names (`intention_outcome`), else the action's, else the opportunity's
(`dbt/models/marts/intention_funnel.sql`, the header). As built in §2 and §3, both events named
only the outcome and the opportunity. `opportunity_outcome` then needs `intention_opportunity`,
which has no rows ("Catalogue Q7 (does Index record the matched intents?) is open",
`dbt/models/core/_bridges.yml`). So these asks credit no intention, and no change in this
section alters that today.

**What ships now: the reader, not the writer.**

- The plugin reads both versions of every file: a version 1 or version 2 stage, a version 1 or
  version 2 armed file, and an ask on file with the four keys from before or the six keys with the
  intention. When a file carries an intention id or a reason, both events carry it unchanged. A
  file with no intention keys reads as a null id with `not_recorded`.
- The plugin writes the armed file and the ask on file in the shape of the stage they came from: a
  version 1 stage gives a version 1 armed file (the two-key subject) and a four-key ask, a version
  2 stage gives version 2 and six keys. A version 1 stage therefore never leaves a file that the
  plugin from before M2b cannot read.
- The trigger writes version 1, byte for byte what it wrote before M2b. The version 2 writer and
  the `matchedIntentIds` seam that feeds it stay in the code behind one constant that is off,
  `STAGE_FORMAT_V2 = false` in `outcome-ask.ts`. The link `intentionLink` computes is not written
  anywhere while it is off.
- The proof that the bytes are unchanged is in `outcome-ask.test.ts`. It compares the trigger's
  stage, through `stageFor` and `writeStage` and end to end through the evening run, with
  `skills/index-network/scripts/tests/fixtures/outcome-stage-v1-origin-main.json`. That frozen
  fixture was produced by the trigger at overlay commit `dbabadad` (main before M2b) for four asks:
  milliseconds in the stamp, the longest id, punctuation in the id, a non-ASCII name, and both
  edges of a village day. It holds the key set, the key order and the trailing newline, and it
  holds them with and without a link.

**What the events carry.** Each `outcome.asked` and `outcome.reported` carries the envelope's
`intention_id` and the payload's `intention_reason`. One of the two is always null, and neither is
ever a guess:

| `intention_id` | `intention_reason` | When |
|---|---|---|
| the id | null | a version 2 stage named exactly one of the resident's intentions |
| null | `not_linked` | a version 2 stage said no intention is known for the connection |
| null | `ambiguous` | a version 2 stage said the connection names more than one, and not the one it was matched on |
| null | `not_recorded` | the stage carried no intention information (a version 1 stage, armed file or four-key ask): **every ask while the writer is off** |

That is the closed vocabulary: `not_linked`, `ambiguous`, `not_recorded` (the plugin's
`INTENTION_REASONS`, the trigger's `IntentionReason`). A version 2 stage may carry only the first
two. Only the plugin sets `not_recorded`, and a file that has the intention keys and says
`not_recorded` is refused.

`not_recorded` says only that the stage carried no intention information. It does not say that no
link exists. The first version of this section had a fourth code, `predates_link`, for files from
before M2b. It is removed: a stage without intention keys is now written by this release's trigger
as well as by the one before, so the plugin cannot tell from the file whether the ask predates the
link, and no remaining case needs that code.

**In production after this ships**, until the writer is turned on, every `outcome.asked` and every
`outcome.reported` carries `intention_id: null` and `intention_reason: "not_recorded"`. This path
credits no intention to anything.

**Why the writer is off.** During a roll the installer copies skills and plugins first and
restarts the gateway last (`install/install.ts`, `main`: `copySkillFiles` and `copyPluginFiles`
come before `restartGateway`). For a while a new trigger therefore runs beside the plugin from
before, which is still in memory. A version 2 stage met by that plugin is refused
(`stage_refused`), and by then the question has already gone out: no `outcome.asked` is emitted,
nothing is recorded as asked, and the resident gets the same question the next evening (up to
`MAX_ATTEMPTS`, two evenings). A roll-back does the same. And nothing can set a link yet, so a
version 2 stage would carry only `not_linked` and buy nothing measurable.

The roll section of `plugins/av-events/tests/test_outcome_ask.py` checks both directions. It runs
the plugin module from `dbabadad`, kept byte for byte as a frozen test vector
(`plugins/av-events/tests/vectors/outcome_ask_dbabadad.py`), against the frozen stage bytes:

- a skewed roll, where the plugin from before arms, confirms, records and takes the answer for the
  stage the new trigger writes;
- a roll-back after this plugin armed, where the plugin from before confirms the ask;
- a roll-back after this plugin asked, where the plugin from before takes the answer for the same
  ask;
- a roll forward, where an ask armed by the plugin from before is confirmed and answered here with
  `not_recorded`;
- the cost the constant avoids: the plugin from before refuses a version 2 stage, while this one
  arms it.

None of these cases gives `stage_refused` or a question asked twice.

**When to turn the writer on.** Both of these must hold:

1. One full release has passed since every tenant first ran a plugin that reads version 2 (this
   release's `_outcome_ask.py`). Neither a skewed roll nor a roll-back can then put a plugin that
   refuses version 2 beside a version 2 stage.
2. Something can actually set a link. A parser sets `BriefOpportunity.matchedIntentIds` from a
   field Index documents as the viewer's matched intent or intents, **and** the data side has
   settled how it reads a plugin-observed intention link (below).

Turning it on means flipping the constant and replacing the byte-identity test against the
fixture with the same test pinned to the version 1 option. The fixture itself is never edited.
The version 2 tests already run with the writer on, through the injectable option
(`stageFor`'s `formatV2`, `ProactiveOptions.stageFormatV2`), never by editing the constant.

**Where a link would come from, and why there is none today.** Read on overlay main at `dbabada`:

- The evening job picks an accepted connection from Index's `list_opportunities`
  (`listAcceptedConnections` in `outcome-ask.ts`, rows parsed by `listedCard` in
  `build-daily-brief-context.ts`). The row shape verified against production on 2026-10-03
  (`skills/index-network/scripts/tests/fixtures/index-mcp-2026-07-28.json`) is `id`, `url`,
  `status`, `viewerRole`, `headline`, `summary`, `peer {name, userId, url}`. It has no intent
  reference.
- `BriefOpportunity.intentId` is set only by the legacy transcript parser
  (`parseOpportunityTranscript`, the `--opportunities-file` replay path), never by the live list.
  Nothing says whose signal it names, and a peer's intent would credit the wrong intention. It is
  not used here.
- The overlay records no intent per opportunity anywhere: not in the delivery log
  (`delivery-state.ts`), not in `negotiationSummary`, not in the plugin. No re-file path for voided
  inferred intents exists on overlay main at `dbabada`, so it gives no link either.
- The plugin knows intentions only as captures (`_intentions.py`, `_record_intention.py`). Picking
  one of them (the most recent, the closest text) would be a heuristic, and a wrong credit is worse
  than none.

**The seam (kept, unused).** `BriefOpportunity.matchedIntentIds` holds the resident's own intent
ids that Index says the opportunity was matched on. No parser sets it today, and **no parser may
set it until the data side has settled how it reads a plugin-observed link** (below).
`intentionLink` in `outcome-ask.ts` decides the link from it:

- none: `not_linked`;
- one distinct, valid id: that id;
- more than one distinct entry: `ambiguous`;
- a single entry that is not an id: `not_linked`.

The envelope carries one `intention_id` (agentvillage-data `src/envelope.ts`), and a payload list
would form no bridge row (`chain_ref_observations` reads envelope ids only). So several intentions
cannot all be named. When Index says which one the match was made on, the parser lists that one
alone. A version 2 `stageFor` writes only a link of `intentionLink`'s shape, never `not_recorded`.

**The id space.** `intention.captured`'s envelope `intention_id` is Index's intent id (a uuid) for
a capture through Index's `create_intent` or Index's Hermes plugin's `index_create_intent`
(`_intentions.py`, "the intention id is Index's intent id"). For `record_intention` it is the call's
id, else the plugin's own uuid v7, with Index's id only as the payload's `index_intent_id`
(`_record_intention.py`). An Index intent id on the ask therefore matches the capture for the
first path. For a `record_intention` capture it would land on the Index id, which the data side
does not merge with the plugin's id (plugin `same_as` claims never merge, DATA-117 and DATA-149).
When a link arrives, the overlay must translate an Index id to the id its own `intention.captured`
used: the `record_intention` entry whose `index_intent_id` it is. Otherwise the data side must
corroborate that merge. Both events validate the id as a whole value against the envelope's id
pattern (`[A-Za-z0-9._:-]{1,128}`, with `fullmatch`, so a trailing newline is refused too), so no
wording can ride in the field.

**Carried, not recomputed.** With the writer on, the trigger writes the link into a version 2
stage. `arm` copies the subject into a version 2 armed file, and the tick emits `outcome.asked`
from it and stores it with the ask in `asks.json`. `outcome.reported` takes `intention_id` and
`intention_reason` from that ask. With the writer off, all of this happens in the version 1 shapes,
with `not_recorded` read back at each step.

**Files without intention keys** are accepted, and each reads as a null id with `not_recorded`:

- a version 1 stage, which is what this trigger writes and what the trigger from before wrote;
- a version 1 armed file;
- an ask on file with the four keys.

Each is written back in its own shape, so the ask on file of a version 1 ask keeps its four keys
even when a version 2 ask is stored beside it. The version of every file must be an integer: `2.0`,
`1.0` and `true` are refused.

**What the tamper checks do and do not prevent.** Within one process, an armed file this process
wrote cannot be changed (`armed_tampered`), and an ask it emitted cannot have its subject or its
intention switched on file (`ask_tampered`). These checks hold only within one process, because
the memory they compare with is empty after a restart. After a plugin restart, an intention
switched in `asks.json` (or in an armed file) by the resident's own agent, which can write every
file in its home (§4), is accepted and carried onto `outcome.reported`. Both events are therefore
plugin-asserted (`agent_report` asks, `self_report` answers, §4). The data side must treat the
intention on them as the plugin's claim, never as an observed link.

**The data side today.** Checked read-only at agentvillage-data origin/main `10ef97b`, and again
at `86ece39`, where data PR #254 (DATA-327) merged on 2026-10-05. That merge is not yet released.

- **Quarantined until the data release.** At `10ef97b` the plugin's row in the producer allowlist
  (`PRODUCER_ALLOWLIST`, `src/evidence.ts`) does not list `outcome.asked` or `outcome.reported`.
  Its header says the plugin "emits none of them", so ingest quarantines both as
  `producer_not_allowed` (`src/ingest/events.ts`). PR #254 adds both to that row (`86ece39`), so
  production quarantines them until that data release is live. `quarantine:replay` re-checks the
  allowlist with the original token's provenance (`src/ingest/replay.ts`), so events held until
  then are replayed after it.
- **Schema.** `intention_id` is an envelope field of every event type, nullable and validated as
  an id (`src/envelope.ts`). `outcome.asked@1` and `outcome.reported@1` are open payloads
  (`additionalProperties: true`, `src/schemas/index.ts`), so `intention_reason` is stored and not
  quarantined once the type is allowed. Optionally, the data side can name `intention_reason` in
  both schemas as a nullable string whose vocabulary (`not_linked`, `ambiguous`, `not_recorded`) is
  watched by a warn-level test.
- **Three bridge rows from one event.** An `outcome.*` event that names both `outcome_id` and a
  non-null `intention_id` would form three bridge rows (`dbt/macros/av_bridge.sql`,
  `chain_ref_observations` with `run_key = coalesce(run_id, session_id)`):
  - `intention_outcome`, method `outcome_ask_ref`, confidence 1.0;
  - `intention_opportunity` (the event also names `opportunity_id`), method
    `tool_result_carries_both`, confidence 1.0;
  - `run_intention`, method `same_run`. The model overrides the method for every row, so this one
    is confidence 0.5, not 1.0.

  Today none of the three forms, because every intention id is null.
- **How DATA-327 reads a plugin-observed link.** It keeps the link out of the strict columns. The
  strict rule (`funnel_path_v2`) follows only corroborated hops, and an outcome reached through a
  plugin hop is listed as unverified. It is never `verified_useful` and never brings a
  corroborating judgement onto the row. Beside that rule, `funnel_first_declared_v1` counts the
  link only as a first-declared claim for an outcome verified independently. Such a link is labelled
  `agent_declared` and may make an intention the owner of an outcome only when all of these hold:
  - the outcome was verified by a corroborating token at `platform_record` or stronger;
  - the plugin event was ingested before that verification;
  - it names an eligible intention of the tenant that was captured before it;
  - no corroborated path reaches the outcome;
  - it is the earliest declaration.

  That rule is merged on data main and not yet released. A link is not settled until it is live and
  the data side has confirmed how this overlay's links will be read under it. Until then, no
  parser may set `matchedIntentIds`, and the writer stays off.

**What would have to change to know the intention.** Any one of these, and then both conditions
above:

- **Index** exposes, on the viewer's side of an opportunity, the viewer's own intent id or ids it
  was matched on, in the `list_opportunities` row or in `get_opportunity` (catalogue Q7). Then
  `listedCard` sets `matchedIntentIds` from that documented field (and the fixture records it),
  and `intentionLink` does the rest.
- **The data side's Index poller** already reads Index's per-intent opportunity list,
  `GET /api/intents/:id/opportunities`, for each live intent of the tenant
  (`src/jobs/index-poller.ts`, `intent_opportunities`), but uses it only to find card ids. Emitting
  the pair it sees as an `intention_opportunity` link (`index_match_record`) would let the existing
  `opportunity_outcome` credit through the funnel with no overlay change, and as a corroborated hop.
  Before anyone relies on it, someone has to confirm that the endpoint lists an opportunity only
  under the intents it was matched on.
- **The overlay** could read that same endpoint with the resident's key when the evening picks a
  connection. That needs a read-only probe of the endpoint's shape and meaning first: it is not in
  the overlay's verified Index contract, and this change makes no production reads.
