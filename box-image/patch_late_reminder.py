"""Let a one-time job that the box slept through still run, late, and say so, at build time (the Dockerfile runs this as root).

Usage: /usr/bin/python3 -I patch_late_reminder.py <hermes-agent root>

The fault. Hermes throws a one-time job away when its time is over 120 s past at the scheduler's next look
(v2026.9.24, cron/jobs.py `_retire_expired_oneshot`): on a machine that is always up, that is a job nobody can want any
more. This box sleeps. A reminder whose time passes while it is asleep, and whose wake did not come or came late, was
dropped without a word to the person who asked for it. A repeating job is not: it runs once at the next look.

The patch, three files:

  cron/jobs.py              the scheduler's look: a one-time job over 120 s and at most 12 hours past its time runs at
                            that look, if its run never began. Later than that it is thrown away as upstream, its file
                            in the job's output folder naming the 12 hours. It runs once: no claim on it is live, and no
                            dispatch of it is counted (`claim_dispatch` counts one before the run does anything). A claim
                            that a dead process left before its run began does not hold the job back. The due time of a
                            late run is kept on the job's record (`av_late_for`) when the run is handed out. Creating,
                            editing or resuming a job for a time over 120 s past is refused as upstream, and the
                            catch-up sweep for an outside scheduler (cron/scheduler_provider.py `fire_overdue_jobs`)
                            still leaves such a job alone: this box has the built-in one, which does the running.
  cron/scheduler_prompt.py  the instruction of a late run says that it is late and when the job was due, in the box's own
                            time zone, and that the message opens by saying so in the language the person writes.
  cron/scheduler.py         a one-time job with no model (`no_agent`: the script's output is the message) has nobody to
                            choose a language, so its late message gets one line before it that needs none: the time it
                            was due, an arrow, the time it is, the zone. A run that says nothing still says nothing.

A run at most 120 s late, and every repeating job, is as upstream.

Prints one line, late_reminder_patch=<word>. Exit 0 only for `applied`. Any other word (anchor-missing, anchor-twice,
already-applied, foreign-patch, file-not-found, compile-failed, write-failed) fails the build, so a Hermes whose code
moved never yields an image that drops reminders unseen. All three files are patched in memory and must compile before
any is written; each is replaced whole (a temp file beside it, then a rename) and keeps its mode and owner, and a write
that fails puts back the files written before it. Standard library only.
"""

import os
import sys

#: In every file this patch writes: what marks a file as patched.
MARKER = "agentvillage overlay patch (box-image/patch_late_reminder.py)"

# ---- cron/jobs.py -----------------------------------------------------------------------------------------------------

#: The due scan's one-shot gate (:3044 at v2026.9.24), its head and its first rule.
RETIRE_ANCHOR = "def _retire_expired_oneshot(d: _DueJob) -> bool:\n"
GRACE_ANCHOR = (
    "    if _elapsed_seconds(d.scan.now, d.next_run_dt) <= ONESHOT_GRACE_SECONDS:\n"
    "        return False\n"
)
#: The run claim at the end of a one-shot's way through the scan (:3182).
CLAIM_ANCHOR = '        scan.persist(job["id"], run_claim=claim)\n'
#: The file a thrown away one-shot leaves (:2489).
TRACE_ANCHOR = '        f"- grace window: {ONESHOT_GRACE_SECONDS}s\\n"\n'

LATE_HELPERS = '''# ''' + MARKER + ''', not upstream.
# How long after its time a one-time job still runs: this machine sleeps, so a passed time does not mean nobody wants it.
_AV_ONESHOT_LATE_SECONDS = 12 * 60 * 60


def _av_may_run_late(d: _DueJob) -> bool:
    """Whether a one-shot past the grace window runs now: at most _AV_ONESHOT_LATE_SECONDS late, and its run never
    began. ``claim_dispatch`` counts a finite one-shot's dispatch before any side effect, so a counted one is never run
    again; with no limit nothing is counted, and there any fire claim, live or dead, stops it. A claim left by a process
    that died before that point does not (the scan has already passed over a live ``run_claim``)."""
    if _elapsed_seconds(d.scan.now, d.next_run_dt) > _AV_ONESHOT_LATE_SECONDS:
        return False
    repeat = d.job.get("repeat") or {}
    fire_claim = d.job.get("fire_claim")
    if repeat.get("completed") or _claim_is_live(fire_claim, d.scan.now, FIRE_CLAIM_TTL_SECONDS):
        return False
    return not fire_claim or (repeat.get("times") or 0) > 0


def _av_note_late_run(d: _DueJob) -> None:
    """Keep the due time of a one-shot handed out past the grace window on its record, for ``av_late_times``; an on-time
    one drops an older note (a clock that was wrong and is right again)."""
    late = _elapsed_seconds(d.scan.now, d.next_run_dt) > ONESHOT_GRACE_SECONDS
    if late or d.job.get("av_late_for"):
        d.job["av_late_for"] = d.next_run if late else None
        d.scan.persist(d.job["id"], av_late_for=d.job["av_late_for"])


def av_late_times(job: Dict[str, Any]) -> Optional[tuple[datetime, datetime]]:
    """``(due, now)`` in the configured timezone when this run of a one-time job was handed out past the grace window,
    else None. The due time is the stored instant, so it holds after a change of timezone or clock; a note for another
    time than the record's own (the job was set anew since) does not count."""
    due = job.get("av_late_for")
    if not due or due != job.get("next_run_at") or (job.get("schedule") or {}).get("kind") != "once":
        return None
    due_dt = _parse_aware(due)
    return None if due_dt is None else (due_dt, _hermes_now())


'''

LATE_RULE = "    if _av_may_run_late(d):  # " + MARKER + "\n        return False\n"
LATE_NOTE = "        _av_note_late_run(d)  # " + MARKER + "\n"
TRACE = '        f"- grace window: {_AV_ONESHOT_LATE_SECONDS}s\\n"\n'

# ---- cron/scheduler_prompt.py -----------------------------------------------------------------------------------------

BUILD_ANCHOR = "def _build_job_prompt(\n"
#: Where the scheduler's own instruction goes before the task (:298).
HINT_ANCHOR = "    prompt = _CRON_HINT + prompt\n"

PROMPT_HELPER = '''def _av_late_note(job: dict) -> str:
    """''' + MARKER + ''', not upstream: what the model is told when this
    run of a one-time job is late; "" for every other run. The times are the box's own, with their zone."""
    from cron.jobs import av_late_times

    times = av_late_times(job)
    if times is None:
        return ""
    due, now = times
    offset = "UTC" + due.isoformat()[-6:]
    zone = getattr(due.tzinfo, "key", None)
    return (
        "[IMPORTANT: THIS RUN IS LATE. The job below was set to run once, at "
        f"{due:%Y-%m-%d %H:%M} ({f'{zone}, ' if zone else ''}{offset}). It could not run then, and there it is now "
        f"{now:%Y-%m-%d %H:%M}. Begin your message by saying that it comes late and when it was due, in the language "
        "the user writes in (not the language of this note, if that is another), then do the task. Words for time in "
        "the task, such as \\"now\\" or \\"in ten minutes\\", were meant for the time it was due. Being late is no reason "
        "to answer [SILENT].]\\n\\n"
    )


'''

HINT = "    prompt = _CRON_HINT + _av_late_note(job) + prompt  # " + MARKER + "\n"

# ---- cron/scheduler.py ------------------------------------------------------------------------------------------------

NO_AGENT_ANCHOR = "def _run_no_agent_job(\n"
#: A no_agent run's message: the script's output, as it is (:1535).
OUTPUT_ANCHOR = '    return True, f"{header}\\n---\\n\\n{output}\\n", output, None\n'

OUTPUT_HELPER = '''def _av_late_output(job: dict, output: str) -> str:
    """''' + MARKER + ''', not upstream: a no_agent job's message, under a
    line with the time it was due and the time it is when a one-time run is late. Figures only: no model is here to
    choose a language. Output that asks for silence stays silent."""
    from cron.jobs import av_late_times

    times = av_late_times(job)
    if times is None or _is_cron_silence_response(output):
        return output
    due, now = times
    until = f"{now:%H:%M}" if now.date() == due.date() else f"{now:%Y-%m-%d %H:%M}"
    zone = getattr(due.tzinfo, "key", None) or "UTC" + due.isoformat()[-6:]
    return f"\\u23f0 {due:%Y-%m-%d %H:%M} \\u2192 {until} ({zone})\\n\\n{output}"


'''

OUTPUT = ('    return True, f"{header}\\n---\\n\\n{output}\\n", _av_late_output(job, output), None'
          "  # " + MARKER + "\n")

#: Each file, and its (anchor, what takes its place); every anchor exactly once.
EDITS = (
    ("cron/jobs.py", ((RETIRE_ANCHOR, LATE_HELPERS + RETIRE_ANCHOR), (GRACE_ANCHOR, GRACE_ANCHOR + LATE_RULE),
                      (CLAIM_ANCHOR, CLAIM_ANCHOR + LATE_NOTE), (TRACE_ANCHOR, TRACE))),
    ("cron/scheduler_prompt.py", ((BUILD_ANCHOR, PROMPT_HELPER + BUILD_ANCHOR), (HINT_ANCHOR, HINT))),
    ("cron/scheduler.py", ((NO_AGENT_ANCHOR, OUTPUT_HELPER + NO_AGENT_ANCHOR), (OUTPUT_ANCHOR, OUTPUT))),
)


def patch_source(source, edits):
    """(new source, word) for one file: all or nothing."""
    if MARKER in source:
        ours = all(source.count(new) == 1 for _old, new in edits)
        return source, "already-applied" if ours else "foreign-patch"
    counts = [source.count(old) for old, _new in edits]
    if 0 in counts:
        return source, "anchor-missing"
    if max(counts) > 1:
        return source, "anchor-twice"
    for old, new in edits:
        source = source.replace(old, new, 1)
    return source, "applied"


def _write(path, text):
    tmp = os.path.join(os.path.dirname(path), "." + os.path.basename(path) + "." + str(os.getpid()) + ".av-tmp")
    try:
        info = os.stat(path)
        with open(tmp, "w", encoding="utf-8", newline="") as handle:
            handle.write(text)
        os.chmod(tmp, info.st_mode & 0o7777)
        if os.geteuid() == 0:
            os.chown(tmp, info.st_uid, info.st_gid)
        os.replace(tmp, path)
    except OSError:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        return False
    return True


def patch_tree(root):
    """(word, file): patch the checkout at `root`; writes only for `applied`."""
    files = []
    for rel, edits in EDITS:
        path = os.path.realpath(os.path.join(root, rel))
        if not os.path.isfile(path):
            return "file-not-found", rel
        try:
            with open(path, encoding="utf-8", newline="") as handle:
                source = handle.read()
        except (OSError, UnicodeDecodeError):
            return "write-failed", rel
        patched, word = patch_source(source, edits)
        if word != "applied":
            return word, rel
        try:
            compile(patched, rel, "exec", dont_inherit=True)
        except (SyntaxError, ValueError):
            return "compile-failed", rel
        files.append((rel, path, source, patched))
    for done, (rel, path, _source, patched) in enumerate(files):
        if not _write(path, patched):
            for _rel, earlier, source, _patched in files[:done]:
                _write(earlier, source)
            return "write-failed", rel
    return "applied", None


def main(argv):
    if len(argv) != 2:
        print("usage: patch_late_reminder.py <hermes-agent root>", file=sys.stderr)
        return 64
    word, where = patch_tree(os.path.abspath(argv[1]))
    print("late_reminder_patch=" + word)
    if word != "applied":
        print("error: the late reminder patch was not applied (" + word + (", " + where if where else "") + "); see "
              "box-image/README.md, \"The late reminder patch\"", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
