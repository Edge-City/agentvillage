"""The late reminder patch (box-image/patch_late_reminder.py): a one-time job the box slept through runs at the next look
of the scheduler, up to 12 hours late, once, and its message says when it was due.

Two halves. The first runs everywhere: how the Dockerfile carries the patch, and the patch on excerpts of the three Hermes
files it edits, their gate run on a made-up clock. The second is Hermes-backed (AV_HERMES_JOBAPI_TEST_DIR, the pinned
checkout, and AV_HERMES_TEST_PYTHON, an interpreter that can import its scheduler) and skips without them: the real
scheduler in a temporary home with its clock moved, patched and not. The model is a stand-in that keeps what it was told,
the delivery one that keeps what it was given, and no connection can be opened.
"""
import importlib.util
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import textwrap
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest

BOX = Path(__file__).resolve().parents[1]
SCRIPT = BOX / "patch_late_reminder.py"
FIXTURES = Path(__file__).resolve().parent / "fixtures"
IN_IMAGE = "/opt/av-box/build/patch_late_reminder.py"
FILES = ("cron/jobs.py", "cron/scheduler_prompt.py", "cron/scheduler.py")


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


patch = _load("box_patch_late_reminder", SCRIPT)
_entry = _load("box_entrypoint_tests_lr", Path(__file__).with_name("test_entrypoint.py"))


def excerpt(rel):
    return (FIXTURES / f"hermes_cron_{Path(rel).stem}.v2026.9.24.py.fixture").read_text(encoding="utf-8")


# ---- how the image carries it -----------------------------------------------------------------------------------------

def test_the_build_copies_the_script_root_owned_and_runs_it_before_the_bytecode():
    found = _entry.instructions((BOX / "Dockerfile").read_text())
    runs = [i for i, (keyword, args) in enumerate(found) if keyword == "RUN" and IN_IMAGE in args]
    copies = [i for i, (keyword, args) in enumerate(found) if keyword == "COPY" and args.split()[-1] == IN_IMAGE]
    bytecode = [i for i, (keyword, args) in enumerate(found) if keyword == "RUN" and "-m compileall" in args]
    assert len(runs) == len(copies) == len(bytecode) == 1 and copies[0] < runs[0] < bytecode[0]
    assert "--chown=root:root" in found[copies[0]][1] and "box-image/patch_late_reminder.py" in found[copies[0]][1]
    args = re.sub(r"\s+", " ", found[runs[0]][1])
    # The script's exit status is the step's: `set -eu`, and the call is the last command.
    assert args.startswith("set -eu;") and "||" not in args
    assert args.endswith(f'/usr/bin/python3 -I {IN_IMAGE} "$root"')
    assert {text.strip() for keyword, text in found[:runs[0]] if keyword == "USER"} == {"root"}
    # The patched package must compile, or the build fails.
    assert '"$root/cron"' in found[bytecode[0]][1]


def test_the_script_reaches_the_build():
    assert "!box-image/patch_late_reminder.py" in (BOX.parent / ".dockerignore").read_text().splitlines()


# ---- the patch on the files -------------------------------------------------------------------------------------------

def run_script(root):
    proc = subprocess.run([sys.executable, "-I", str(SCRIPT), str(root)], capture_output=True, text=True, timeout=60)
    return proc.returncode, proc.stdout.strip()


def checkout(tmp_path, **changed):
    """A checkout holding the three excerpts; `changed` gives another text for one, by its file's stem."""
    root = tmp_path / "hermes"
    (root / "cron").mkdir(parents=True)
    for rel in FILES:
        (root / rel).write_text(changed.get(Path(rel).stem, excerpt(rel)), encoding="utf-8", newline="")
        (root / rel).chmod(0o644)
    return root


def texts(root):
    return {rel: (root / rel).read_text(encoding="utf-8") for rel in FILES}


def test_applied_once_modes_kept_then_refused(tmp_path):
    root = checkout(tmp_path)
    assert run_script(root) == (0, "late_reminder_patch=applied")
    patched = texts(root)
    for rel in FILES:
        assert patched[rel] != excerpt(rel) and patched[rel].count(patch.MARKER) >= 2
        assert stat.S_IMODE((root / rel).stat().st_mode) == 0o644
    assert sorted(os.listdir(root / "cron")) == sorted(Path(rel).name for rel in FILES)
    assert run_script(root) == (1, "late_reminder_patch=already-applied")
    assert texts(root) == patched


@pytest.mark.parametrize("stem", ["jobs", "scheduler_prompt", "scheduler"])
@pytest.mark.parametrize("edit, word", [
    (lambda text, old: text.replace(old, ""), "anchor-missing"),
    (lambda text, old: text.replace(old, old * 2), "anchor-twice"),
    (lambda text, old: text + "# " + patch.MARKER + "\n", "foreign-patch"),
    (lambda text, old: text + "def (\n", "compile-failed"),
])
def test_anything_unexpected_in_any_file_fails_the_build_and_writes_no_file(tmp_path, stem, edit, word):
    rel = f"cron/{stem}.py"
    for n, (old, _new) in enumerate(dict(patch.EDITS)[rel]):
        root = checkout(tmp_path / str(n), **{stem: edit(excerpt(rel), old)})
        before = texts(root)
        assert run_script(root) == (1, f"late_reminder_patch={word}"), old
        assert texts(root) == before


def test_a_missing_file_fails_the_build_and_writes_no_file(tmp_path):
    root = checkout(tmp_path)
    (root / FILES[2]).unlink()
    assert run_script(root) == (1, "late_reminder_patch=file-not-found")
    assert (root / FILES[0]).read_text(encoding="utf-8") == excerpt(FILES[0])


def test_a_write_that_fails_puts_back_the_files_before_it(tmp_path, monkeypatch):
    root = checkout(tmp_path)
    write, calls = patch._write, []

    def failing(path, text):
        calls.append(path)
        return len(calls) != 3 and write(path, text)

    monkeypatch.setattr(patch, "_write", failing)
    assert patch.patch_tree(str(root)) == ("write-failed", FILES[2])
    assert texts(root) == {rel: excerpt(rel) for rel in FILES}


# ---- the gate, on a made-up clock -------------------------------------------------------------------------------------

DUE = datetime(2027, 1, 2, 18, 0, tzinfo=ZoneInfo("Asia/Tokyo"))
DEAD, LIVE = "box:999", "box:1"


def gate(late_s, patched=True, zone="Asia/Tokyo", **fields):
    """The scan's one-shot gate on a job `late_s` seconds past its time: (thrown away or left, the record)."""
    source = excerpt(FILES[0])
    if patched:
        source, word = patch.patch_source(source, dict(patch.EDITS)[FILES[0]])
        assert word == "applied"
    now = DUE.astimezone(timezone.utc) + timedelta(seconds=late_s)
    wrote = []
    space = {"__name__": "late_reminder_excerpt", "_hermes_now": lambda: now.astimezone(ZoneInfo(zone)),
             "_claim_owner_is_dead": lambda claim: claim.get("by") == DEAD,
             "_write_oneshot_diagnostic": lambda job, text, what: wrote.append(text)}
    sys.modules["late_reminder_excerpt"] = type(sys)("late_reminder_excerpt")  # dataclass looks its module up
    exec(compile(source, "jobs.py", "exec"), space)  # noqa: S102 - Hermes's own text, and the patch's
    job = {"id": "a1b2c3d4e5f6", "name": "call", "schedule": {"kind": "once"}, "next_run_at": DUE.isoformat(),
           "repeat": {"times": 1, "completed": 0}, **fields}
    scan = space["_DueScan"]([job], space["_hermes_now"]())
    due = space["_DueJob"](job, scan, job["next_run_at"], DUE, space["_ensure_aware"](DUE))
    held = space["_retire_expired_oneshot"](due)
    return ("runs" if not held else "thrown away" if scan.removed else "left"), job, space, due, wrote


@pytest.mark.parametrize("late_s, want, upstream", [
    (-60, "runs", "runs"), (0, "runs", "runs"), (120, "runs", "runs"),
    (121, "runs", "thrown away"), (3000, "runs", "thrown away"), (12 * 3600, "runs", "thrown away"),
    (12 * 3600 + 1, "thrown away", "thrown away"), (13 * 3600, "thrown away", "thrown away"),
])
def test_a_one_time_job_runs_up_to_12_hours_late(late_s, want, upstream):
    assert gate(late_s)[0] == want
    assert gate(late_s, patched=False)[0] == upstream


def test_a_job_thrown_away_leaves_a_file_that_names_the_12_hours():
    assert "- grace window: 43200s\n" in gate(13 * 3600)[4][0]


def claim(by, late_s, age=60):
    return {"at": (DUE + timedelta(seconds=late_s - age)).isoformat(), "by": by}


@pytest.mark.parametrize("fields, want", [
    # Nothing began: handed out by a process that died before the run did anything.
    ({"run_claim": claim(DEAD, 3000)}, "runs"),
    ({"run_claim": claim(DEAD, 3000), "fire_claim": claim(DEAD, 3000)}, "runs"),
    ({"run_claim": claim(LIVE, 3000, 1900), "fire_claim": claim(LIVE, 3000, 301)}, "runs"),  # both past their lease
    # Its dispatch is counted: it ran, or may have, so never again; the record is left as upstream leaves it.
    ({"repeat": {"times": 1, "completed": 1}, "run_claim": claim(DEAD, 3000), "fire_claim": claim(DEAD, 3000)}, "left"),
    ({"repeat": {"times": 1, "completed": 1}}, "thrown away"),
    # Another process is at it.
    ({"fire_claim": claim(LIVE, 3000)}, "left"),
    # No repeat limit, so nothing counts a dispatch: a fire claim, even a dead one, may be a run that sent its message.
    ({"repeat": {"times": None, "completed": 0}, "fire_claim": claim(DEAD, 3000)}, "left"),
    ({"repeat": None, "run_claim": claim(DEAD, 3000)}, "runs"),
])
def test_a_late_job_runs_only_if_its_run_never_began(fields, want):
    assert gate(3000, **fields)[0] == want


def test_the_due_time_is_kept_for_a_late_run_only_and_told_in_the_zone_of_now():
    _, job, space, due, _ = gate(3000, zone="America/New_York")
    assert space["av_late_times"](job) is None  # not handed out yet
    space["_av_note_late_run"](due)
    due_at, now = space["av_late_times"](job)
    assert (due_at, now) == (DUE, DUE + timedelta(seconds=3000))
    assert f"{due_at:%Y-%m-%d %H:%M} {due_at.tzinfo.key}" == "2027-01-02 04:00 America/New_York"
    assert due.scan.needs_save and job["av_late_for"] == DUE.isoformat()
    # Set anew since, or no one-time job: the note is not about this run.
    assert space["av_late_times"]({**job, "next_run_at": (DUE + timedelta(days=1)).isoformat()}) is None
    assert space["av_late_times"]({**job, "schedule": {"kind": "interval", "minutes": 30}}) is None
    # At most 120 s late: none, and an older one (the clock was wrong) is dropped. With none to drop nothing is written.
    _, job, space, due, _ = gate(120, av_late_for=DUE.isoformat())
    space["_av_note_late_run"](due)
    assert job["av_late_for"] is None and space["av_late_times"](job) is None
    _, job, space, due, _ = gate(120)
    space["_av_note_late_run"](due)
    assert "av_late_for" not in job and not due.scan.needs_save


# ---- Hermes-backed ----------------------------------------------------------------------------------------------------

HERMES_SRC = os.environ.get("AV_HERMES_JOBAPI_TEST_DIR", "")
HERMES_PY = os.environ.get("AV_HERMES_TEST_PYTHON") or sys.executable


def _hermes_ready():
    if not HERMES_SRC or not (Path(HERMES_SRC) / FILES[0]).is_file():
        return False
    probe = subprocess.run([HERMES_PY, "-c", "import croniter, cron.scheduler"], cwd=HERMES_SRC,
                           env={**os.environ, "PYTHONPATH": HERMES_SRC}, capture_output=True, timeout=120)
    return probe.returncode == 0


hermes_backed = pytest.mark.skipif(not _hermes_ready(), reason="needs the pinned Hermes checkout "
                                   "(AV_HERMES_JOBAPI_TEST_DIR) and an interpreter that imports its scheduler")

#: The box: the real scheduler, its clock set by `at`, a model that keeps its instruction and answers "done", a delivery
#: that keeps the message. What they kept is a line each in the home's seen.jsonl, so it outlives a killed process.
PRELUDE = '''
import json, os, socket, sys, threading, time, types
from datetime import datetime, timedelta, timezone
from pathlib import Path
home = Path(os.environ["HERMES_HOME"])

def refuse(*_args, **_kwargs):
    raise OSError("no connection in this test")
socket.socket.connect = socket.socket.connect_ex = socket.create_connection = refuse

import hermes_time
clock = [datetime(2027, 1, 2, 17, 0, tzinfo=timezone(timedelta(hours=9)))]  # Tokyo's afternoon, whatever the box's zone
hermes_time.now = lambda: clock[0].astimezone(hermes_time.get_timezone() or timezone.utc)
def at(text):  # "18:00:30", or "+1 06:00" for the day after; Tokyo's
    days, _, text = text.rpartition(" ")
    hour, minute, second = ([int(n) for n in text.split(":")] + [0])[:3]
    clock[0] = datetime(2027, 1, 2, hour, minute, second, tzinfo=timezone(timedelta(hours=9))) + timedelta(days=int(days or 0))
def zone(name):
    (home / "config.yaml").write_text("timezone: " + name + "\\nmodel:\\n  default: test/model\\n  provider: openrouter\\ncron:\\n  wrap_response: false\\n")
    hermes_time.reset_cache()

seen = home / "seen.jsonl"
def keep(**what):
    with open(seen, "a") as handle:
        handle.write(json.dumps(what) + "\\n")
def kept(kind):
    lines = [json.loads(line) for line in seen.read_text().splitlines()] if seen.exists() else []
    return [line[kind] for line in lines if kind in line]
during = [lambda: None]
class Agent:
    def __init__(self, *_args, **_kwargs): pass
    def __getattr__(self, name): raise AttributeError(name)
    def run_conversation(self, prompt, **_kwargs):
        keep(told=prompt)
        during[0]()
        return {"final_response": "done", "completed": True, "messages": []}
sys.modules["run_agent"] = types.ModuleType("run_agent")
sys.modules["run_agent"].AIAgent = Agent

if not (home / "config.yaml").exists():
    zone("Asia/Tokyo")
import cron.jobs as jobs
import cron.scheduler as scheduler
def deliver(job, content, **_kwargs):
    keep(sent=content)
scheduler._deliver_result = deliver
def tick(text=None, **kwargs):
    if text: at(text)
    return scheduler.tick(verbose=False, **kwargs)
def remind(text="Call the dentist", when="2027-01-02T18:00:00", **kwargs):
    return jobs.create_job(prompt=text, schedule=when, name="call", deliver="local", **kwargs)
def stored():
    return [job for job in jobs.load_jobs() if not jobs.is_terminal_job(job)]
def refused(call, *args, **kwargs):
    try:
        call(*args, **kwargs)
    except ValueError as error:
        return "past" in str(error)
    return False
out = {}
'''


@pytest.fixture(scope="session")
def trees(tmp_path_factory):
    """Hermes's `cron` package as the image has it ("patched", by the script itself) and as upstream has it ("plain");
    everything else comes from the checkout."""
    base = tmp_path_factory.mktemp("hermes-cron")
    for name in ("patched", "plain"):
        shutil.copytree(Path(HERMES_SRC) / "cron", base / name / "cron", ignore=shutil.ignore_patterns("__pycache__"))
    assert run_script(base / "patched") == (0, "late_reminder_patch=applied")
    return base


def start(trees, kind, home, *bodies):
    home.mkdir(parents=True, exist_ok=True)
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": str(home), "HERMES_HOME": str(home),
           "PYTHONPATH": f"{trees / kind}{os.pathsep}{HERMES_SRC}", "OPENROUTER_API_KEY": "not-a-key", "TZ": "UTC",
           "PYTHONDONTWRITEBYTECODE": "1"}
    code = PRELUDE + "\n".join(textwrap.dedent(body) for body in bodies) + "\nprint('OUT ' + json.dumps({**out, 'told': kept('told'), 'sent': kept('sent')}))\n"
    return subprocess.Popen([HERMES_PY, "-c", code], cwd=home, env=env, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)


def finish(proc, code=0):
    stdout, stderr = proc.communicate(timeout=180)
    assert proc.returncode == code, stderr[-3000:]
    lines = [line for line in stdout.splitlines() if line.startswith("OUT ")]
    return json.loads(lines[-1][4:]) if lines else None


def box(trees, tmp_path, *bodies, kind="patched", code=0):
    return finish(start(trees, kind, tmp_path / kind, *bodies), code)


LATE = "THIS RUN IS LATE"


@hermes_backed
@pytest.mark.parametrize("kind", ["patched", "plain"])
def test_on_time_after_a_wake_two_minutes_before_is_as_upstream(trees, tmp_path, kind):
    got = box(trees, tmp_path, '''
        remind()
        out["early"] = [tick("17:58"), tick("17:59"), tick("17:59:59")]
        out["ran"] = tick("18:00:40")
        out["after"] = [tick("18:01:40"), tick("18:50"), len(stored())]
    ''', kind=kind)
    assert (got["early"], got["ran"], got["after"], got["sent"]) == ([0, 0, 0], 1, [0, 0, 0], ["done"])
    assert len(got["told"]) == 1 and got["told"][0].endswith("Call the dentist") and LATE not in got["told"][0]


@hermes_backed
def test_50_minutes_late_runs_once_and_is_told_when_it_was_due(trees, tmp_path):
    body = '''
        remind()
        tick("17:30")
        out["ran"] = [tick("18:50"), tick("18:50:05"), tick("18:51"), tick("19:30"), tick("+1 09:00")]
        out["left"] = len(stored())
    '''
    got = box(trees, tmp_path, body)
    assert (got["ran"], got["sent"], got["left"]) == ([1, 0, 0, 0, 0], ["done"], 0)
    (told,) = got["told"]
    # Hermes's own instruction, then ours, then the task.
    assert told.index("You are running as a scheduled cron job") < told.index(LATE) < told.index("Call the dentist")
    assert "set to run once, at 2027-01-02 18:00 (Asia/Tokyo, UTC+09:00)" in told and "it is now 2027-01-02 18:50." in told
    assert "in the language the user writes in" in told
    # Upstream: nothing runs, nothing is sent, the reminder is gone.
    got = box(trees, tmp_path, body, kind="plain")
    assert (got["ran"], got["sent"], got["told"], got["left"]) == ([0] * 5, [], [], 0)


@hermes_backed
@pytest.mark.parametrize("when, ran", [("18:02", True), ("18:02:01", True), ("+1 06:00", True), ("+1 06:00:01", False), ("+1 07:00", False)])
def test_the_edges_120_s_and_12_hours_and_13_hours(trees, tmp_path, when, ran):
    got = box(trees, tmp_path, f'''
        job = remind()
        out["ran"] = tick("{when}")
        out["left"] = len(stored())
        out["trace"] = [path.read_text() for path in (home / "cron" / "output" / job["id"]).glob("*.md")]
    ''')
    assert (got["ran"], len(got["sent"]), got["left"]) == (int(ran), int(ran), 0)
    assert [LATE in told for told in got["told"]] == ([when != "18:02"] if ran else [])
    if not ran:
        assert len(got["trace"]) == 1 and "removed before firing" in got["trace"][0] and "43200s" in got["trace"][0]


@hermes_backed
@pytest.mark.parametrize("when", ["18:00:30", "18:50", "+1 07:00"])
@pytest.mark.parametrize("schedule", ["every 30m", "0 18 * * *"])
def test_a_repeating_job_is_as_upstream(trees, tmp_path, schedule, when):
    body = f'''
        job = remind(when="{schedule}")
        out["ran"] = [tick("{when}"), tick()]
        (left,) = stored()
        out["next"] = left["next_run_at"]
        out["fields"] = sorted(left)
    '''
    got = box(trees, tmp_path, body)
    assert got == box(trees, tmp_path, body, kind="plain")
    assert got["ran"] == [1, 0] and len(got["sent"]) == 1 and LATE not in got["told"][0]


@hermes_backed
@pytest.mark.parametrize("kind", ["patched", "plain"])
def test_making_moving_or_resuming_a_job_into_the_past_is_refused_after_120_s_as_upstream(trees, tmp_path, kind):
    got = box(trees, tmp_path, '''
        at("18:03")
        out["made"] = [refused(remind), refused(remind, when="2027-01-02T18:01:00"), refused(remind, when="2027-01-02T18:00:59")]
        job = remind(when="2027-01-02T20:00:00")
        out["moved"] = refused(jobs.update_job, job["id"], {"schedule": jobs.parse_schedule("2027-01-02T18:00:00")})
        jobs.pause_job(job["id"])
        at("20:02:01")
        out["resumed"] = refused(jobs.resume_job, job["id"])
        out["ran"] = tick()
        out["paused"] = [job["state"] for job in stored()]
    ''', kind=kind)
    assert got["made"] == [True, False, True] and got["moved"] is True and got["resumed"] is True
    # The one made 120 s past its time ran (121 minutes later, on the patched scheduler); the paused one never does.
    assert got["ran"] == len(got["sent"]) == (1 if kind == "patched" else 0) and got["paused"] == ["paused"]


@hermes_backed
def test_the_due_time_is_true_after_the_box_changes_its_zone_or_its_clock(trees, tmp_path):
    got = box(trees, tmp_path, '''
        remind()
        tick("17:30")
        zone("America/Los_Angeles")
        tick("18:50")
    ''')
    assert "at 2027-01-02 01:00 (America/Los_Angeles, UTC-08:00)" in got["told"][0]
    assert "it is now 2027-01-02 01:50." in got["told"][0]
    # A clock that runs ahead hands the job out too early, and the hand-over fails; set right, the job is on time.
    got = box(trees, tmp_path / "clock", '''
        remind()
        work, scheduler.create_execution = scheduler.create_execution, refuse
        tick("18:50")
        scheduler.create_execution = work
        out["ran"] = [tick("17:59"), tick("18:00:10")]
    ''')
    assert got["ran"] == [0, 1] and len(got["told"]) == 1 and LATE not in got["told"][0]


@hermes_backed
def test_a_process_killed_before_the_run_began_and_the_next_one_runs_it_once(trees, tmp_path):
    box(trees, tmp_path, '''
        remind()
        scheduler._submit_with_guard = lambda *_args: os._exit(9)
        tick("18:50")
    ''', code=9)
    got = box(trees, tmp_path, '''
        (job,) = stored()
        out["claimed"] = bool(job["run_claim"])
        out["ran"] = [tick("18:52"), tick("18:53"), tick("19:40")]
    ''')
    assert got["claimed"] is True and got["ran"] == [1, 0, 0] and got["sent"] == ["done"]
    assert "at 2027-01-02 18:00 (" in got["told"][0]


@hermes_backed
def test_a_process_killed_in_the_run_never_runs_it_twice(trees, tmp_path):
    box(trees, tmp_path, '''
        remind()
        during[0] = lambda: os._exit(9)
        tick("18:50")
    ''', code=9)
    got = box(trees, tmp_path, 'out["ran"] = [tick("18:52"), tick("18:56"), tick("19:40"), tick("+1 07:00")]')
    assert got["ran"] == [0, 0, 0, 0] and len(got["told"]) == 1 and got["sent"] == []


@hermes_backed
def test_looks_close_together_run_it_once(trees, tmp_path):
    # In one process, as the gateway looks: the run is still going, its claims past their lease even, when the next comes.
    got = box(trees, tmp_path, '''
        remind()
        go, began = threading.Event(), threading.Event()
        during[0] = lambda: (began.set(), go.wait(60))
        out["ran"] = [tick("18:50", sync=False)]
        began.wait(60)
        out["ran"] += [tick("18:50:01", sync=False), tick("18:51", sync=False), tick("19:40", sync=False)]
        go.set()
        for _ in range(600):
            if kept("sent") and not stored(): break
            time.sleep(0.05)
        out["ran"].append(tick("19:41"))
    ''')
    assert got["ran"] == [1, 0, 0, 0, 0] and len(got["told"]) == 1 and got["sent"] == ["done"]
    # Two processes on one home, at the same moment.
    home = tmp_path / "two"
    finish(start(trees, "patched", home, "remind()"))
    both = [start(trees, "patched", home, 'out["ran"] = [tick("18:50") for _ in range(20)]') for _ in range(2)]
    counts = [sum(finish(proc)["ran"]) for proc in both]
    assert sorted(counts) == [0, 1]
    assert (home / "seen.jsonl").read_text().count('"sent"') == 1


@hermes_backed
def test_the_misfire_sweep_leaves_a_late_one_time_job_to_the_look(trees, tmp_path):
    sweep = '''
        from cron.scheduler_provider import CronScheduler, InProcessCronScheduler, fire_overdue_jobs
        class Outside(CronScheduler):
            name = "outside"
            def start(self, stop_event, **_kwargs): pass
        sweep = lambda: [fire_overdue_jobs(Outside()), fire_overdue_jobs(InProcessCronScheduler())]
        remind()
        at("18:50")
    '''
    got = box(trees, tmp_path, sweep, '''
        out["got"] = [sweep(), tick(), sweep(), tick(), len(stored())]
    ''')
    assert got["got"] == [[0, 0], 1, [0, 0], 0, 0] and got["sent"] == ["done"]


@hermes_backed
def test_a_job_with_no_model_says_it_in_figures(trees, tmp_path):
    make = '''
        (home / "scripts").mkdir()
        (home / "scripts" / "say.sh").write_text("echo 'Llamar al dentista'\\n")
        (home / "scripts" / "quiet.sh").write_text("printf '[SILENT]\\\\nnothing new\\\\n'\\n")
        (home / "scripts" / "nothing.sh").write_text("true\\n")
        job = lambda script: remind(None, no_agent=True, script=script)
    '''
    got = box(trees, tmp_path, make, '''
        job("say.sh")
        tick("18:50")
        job = jobs.create_job(prompt=None, schedule="2027-01-02T23:30:00", name="call", deliver="local", no_agent=True, script="say.sh")
        tick("+1 00:10")
    ''')
    assert got["sent"] == ["\u23f0 2027-01-02 18:00 \u2192 18:50 (Asia/Tokyo)\n\nLlamar al dentista",
                           "\u23f0 2027-01-02 23:30 \u2192 2027-01-03 00:10 (Asia/Tokyo)\n\nLlamar al dentista"]
    assert got["told"] == []
    got = box(trees, tmp_path / "on-time", make, 'job("say.sh")\ntick("18:01:30")')
    assert got["sent"] == ["Llamar al dentista"]
    got = box(trees, tmp_path / "quiet", make, 'job("quiet.sh")\njob("nothing.sh")\nout["ran"] = tick("18:50")')
    assert got["ran"] == 2 and got["sent"] == []
