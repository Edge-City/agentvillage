"""The box image's supervisor, run directly (no Docker).

Covers the two acceptance checks of plan 2.7 B1: the child sees only the named variables (names only: no test
here prints or compares a value from the host env), and the supervisor exits within 5 s of SIGINT and of SIGTERM,
also when the child ignores the signal. Not root here, so the uid drop is tested as a refusal only; the drop
itself needs the built image (see box-image/README.md).

Since B2 the supervisor starts the command (the gateway) only after approvald is up and the box is ready, so these
tests run it in the stand-in box of box_world.py (a stub approvald, a provisioned store, the refs), with no user
named (AV_BOX_USER empty, as before). B2's own tests are in test_b2.py.
"""
import importlib.util
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

import pytest

#: Off root only: as root an empty AV_BOX_USER is refused (the uid drop needs the built image).
pytestmark = pytest.mark.skipif(os.geteuid() == 0, reason="the supervisor refuses an empty AV_BOX_USER as root")

BOX = Path(__file__).resolve().parents[1]
SUPERVISOR = BOX / "supervisor.py"
NAMES_FILE = BOX / "hermes-env.names"

_spec = importlib.util.spec_from_file_location("av_box_world_b1", Path(__file__).with_name("box_world.py"))
bw = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(bw)

#: Host-side names that must never reach Hermes (BA:137). FLY_MACHINE_ID was here until 3 Dec: the lead ruled that it
#: may reach Hermes (an id, not a credential; Carter ruled the agent sleeps itself, and Hermes's self-suspend needs it
#: with FLY_APP_NAME, gateway/scale_to_zero.py self_suspend_available). FLY_API_TOKEN, a credential, stays here.
HOST_ONLY = ["MARITIME_INTERNAL_TOKEN", "FLY_API_TOKEN", "AV_RATE_CARDS", "BOX_AGENT_KEY", "PYTHONPATH"]

#: macOS adds this to every process; nothing else may be outside the list.
OS_NOISE = {"__CF_USER_TEXT_ENCODING"}

#: `env` prints the environment exactly as it was handed over (a Python child adds LC_CTYPE to its own).
PRINT_ENV = ["/usr/bin/env"]


def names_in(env_output):
    return {line.split("=", 1)[0] for line in env_output.splitlines() if line}


def names():
    lines = NAMES_FILE.read_text().splitlines()
    return [line.strip() for line in lines if line.strip() and not line.startswith("#")]


#: An image box always names its community (review S2 on ov#647: neither name set, it does not start).
COMMUNITY = {"AV_COMMUNITY_AUDIENCE_ID": "agentvillage/mox2026", "AV_COMMUNITY_SHARE_LABEL": "Mox 2026"}

_WORLDS = []


@pytest.fixture(autouse=True)
def _cleanup_worlds():
    yield
    while _WORLDS:
        _WORLDS.pop().cleanup()


def run_supervisor(tmp_path, child, env_extra=None):
    """Start the supervisor over a command (a list) or a Python child (its source); stdout is the child's. The host
    env names a community, and the record goes to tmp_path / "community.json". The supervisor's main() runs in a
    provisioned stand-in box (box_world.py), so it starts the stub approvald first, then the command."""
    if isinstance(child, str):
        (tmp_path / "child.py").write_text(child)
        child = [sys.executable, str(tmp_path / "child.py")]
    box = tmp_path / f"world{len(list(tmp_path.glob('world*')))}"  # one stand-in box per run (a test may run two)
    box.mkdir(mode=0o700)
    world = bw.World(box, user=False).provision()
    world.community_file = tmp_path / "community.json"
    _WORLDS.append(world)
    return world.start(child, env_extra, err_pipe=True)


def wait_for(path, seconds=10.0):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if path.exists() and path.read_text():
            return
        time.sleep(0.02)
    raise AssertionError(f"{path.name} never appeared")


#: The box agent design's list (2.1, N4; tenantEnv's keys), 26 names, plus the community's zone and the sleep-mode
#: switch (docs/sleep-mode.md: the image's Telegram conflict patch reads it in Hermes's own environment).
DESIGN_NAMES = {
    "HERMES_HOME", "HOME", "TZ", "OPENROUTER_API_KEY", "INDEX_API_KEY", "INDEX_MCP_URL", "HERMES_MODEL",
    "HERMES_MAX_TOKENS", "TELEGRAM_BOT_TOKEN", "GROQ_API_KEY", "EDGEOS_API_KEY", "EDGEOS_BEARER_TOKEN", "TENANT_ID",
    "TENANT_EMAIL", "CONTROL_PLANE_URL", "LANDING_URL", "EDGEOS_API_BASE", "AV_POPUP_ID", "AV_PORTAL_URL",
    "AV_WELCOME_REASON", "HERMES_TIMEZONE", "AV_EVENTS_URL", "AV_BACKUP_URL", "AV_MINI_APPS_OFFERED", "PATH", "LANG",
}


#: The relay connector's names (spec v8 3.1, S:110), each read by Hermes v2026.9.24 from its own environment:
#: gateway/relay/__init__.py (GATEWAY_RELAY_URL, _ID, _SECRET, _PLATFORMS, _BOT_IDS, _WAKE_URL) and
#: gateway/scale_to_zero.py (HERMES_SCALE_TO_ZERO: Hermes suspends its own machine when idle; FLY_APP_NAME and
#: FLY_MACHINE_ID: its self-suspend arms only with both, self_suspend_available).
RELAY_NAMES = {
    "GATEWAY_RELAY_URL", "GATEWAY_RELAY_ID", "GATEWAY_RELAY_SECRET", "GATEWAY_RELAY_PLATFORMS",
    "GATEWAY_RELAY_BOT_IDS", "GATEWAY_RELAY_WAKE_URL", "HERMES_SCALE_TO_ZERO", "FLY_APP_NAME", "FLY_MACHINE_ID",
}
#: A child that prints the NAMES of its relay variables, one per line, and never a value.
PRINT_RELAY_NAMES = (
    "import os\n"
    "print('\\n'.join(sorted(k for k in os.environ if k.startswith(('GATEWAY_RELAY_', 'HERMES_SCALE_TO_ZERO', 'FLY_')))))\n"
)


def test_the_named_list_is_the_design_notes_list_the_community_zone_and_sleep_mode_less_home():
    """HOME is the design note's but not the list's: the supervisor gives the child its user's passwd home whatever
    the host env says (test_home.py)."""
    listed = names()
    assert len(DESIGN_NAMES) == 26
    assert len(listed) == len(set(listed))
    # AV_GATE_HARDEN: the gate hardening switch (box-image/patch_gate_harden.py), read by Hermes from its own env only.
    assert set(listed) == ((DESIGN_NAMES - {"HOME"}) | {"AV_COMMUNITY_TIMEZONE", "AV_SLEEP_MODE"} | RELAY_NAMES
                           | {"AV_GATE_HARDEN"})
    assert not set(listed) & set(HOST_ONLY)
    for setting in ["AV_BOX_STOP_GRACE_S", "AV_BOX_APPROVALD_STOP_GRACE_S", "AV_BOX_APPROVALD_READY_S",
                    "AV_BOX_STOP_TIMEOUT_S"]:
        assert setting not in listed  # the supervisor's own settings, never Hermes's


@pytest.mark.parametrize("set_on_host", [True, False])
def test_the_sleep_mode_switch_reaches_hermes_only_when_the_host_sets_it(tmp_path, set_on_host):
    """AV_SLEEP_MODE in the host env reaches Hermes's environment (names only, as everywhere here)."""
    proc = run_supervisor(tmp_path, PRINT_ENV, {"AV_SLEEP_MODE": "1"} if set_on_host else {})
    out, err = proc.communicate(timeout=20)
    assert proc.returncode == 0, err
    assert ("AV_SLEEP_MODE" in names_in(out)) is set_on_host


@pytest.mark.parametrize("set_on_host", [True, False], ids=["host-sets-them", "host-sets-none"])
def test_the_relay_variables_reach_hermes_only_when_the_host_sets_them(tmp_path, set_on_host):
    """Spec v8 3.1 (S:110): the relay variables are on the named list, so the ones the host sets reach Hermes, and
    an unset one is not invented. Placeholder values only, and the child prints names only (never a value)."""
    host = {name: "placeholder" for name in RELAY_NAMES} if set_on_host else {}
    proc = run_supervisor(tmp_path, PRINT_RELAY_NAMES, host)
    out, err = proc.communicate(timeout=20)
    assert proc.returncode == 0, err
    assert names_in(out) == (RELAY_NAMES if set_on_host else set())
    # A relay name the list does not hold stops at the supervisor, and so does Fly's API token.
    proc = run_supervisor(tmp_path, PRINT_RELAY_NAMES, {"GATEWAY_RELAY_SLEEP_URL": "placeholder", "GATEWAY_RELAY_URL": "placeholder",
                                                        "FLY_API_TOKEN": "placeholder"})
    out, err = proc.communicate(timeout=20)
    assert proc.returncode == 0, err
    assert names_in(out) == {"GATEWAY_RELAY_URL"}


def test_child_environ_is_names_only(tmp_path):
    host = {name: "x" for name in names() + HOST_ONLY}
    host["PATH"] = os.environ.get("PATH", "/usr/bin:/bin")
    proc = run_supervisor(tmp_path, PRINT_ENV, host)
    out, err = proc.communicate(timeout=20)
    assert proc.returncode == 0, err
    assert names_in(out) - OS_NOISE == set(names()) | set(GATEWAY_CONSTANTS)


def test_an_unset_name_is_not_invented(tmp_path):
    proc = run_supervisor(tmp_path, PRINT_ENV, {"TZ": "x", "FLY_API_TOKEN": "x", "FLY_REGION": "x"})
    out, err = proc.communicate(timeout=20)
    assert proc.returncode == 0, err
    assert names_in(out) - OS_NOISE == {"PATH", "TZ"} | set(GATEWAY_CONSTANTS)


#: Set by the supervisor in the gateway's environment whatever the host env says (supervisor.GATEWAY_CONSTANTS).
GATEWAY_CONSTANTS = {"HERMES_GATEWAY_EXTERNAL_SUPERVISOR": "1", "HERMES_HOME_MODE": "0701"}


def test_the_gateway_is_marked_supervised_from_its_first_line_whatever_the_host_env_says(tmp_path):
    """The marker that makes Hermes keep the home the supervisor gives it (a profile pointer file in the home is not
    followed): a constant in the gateway's environment, never the host's value, never from the named list."""
    for host in ({}, {"HERMES_GATEWAY_EXTERNAL_SUPERVISOR": "0", "HERMES_HOME_MODE": "0777"}):
        proc = run_supervisor(tmp_path, PRINT_ENV, host)
        out, err = proc.communicate(timeout=20)
        assert proc.returncode == 0, err
        env = dict(line.split("=", 1) for line in out.splitlines() if "=" in line)
        assert {k: env.get(k) for k in GATEWAY_CONSTANTS} == GATEWAY_CONSTANTS
    spec = importlib.util.spec_from_file_location("av_test_box_supervisor_marker", SUPERVISOR)
    supervisor = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(supervisor)
    assert supervisor.GATEWAY_CONSTANTS == GATEWAY_CONSTANTS
    assert not set(GATEWAY_CONSTANTS) & set(names())


def test_child_exit_code_is_the_supervisors(tmp_path):
    proc = run_supervisor(tmp_path, "import sys\nsys.exit(7)\n")
    proc.communicate(timeout=20)
    assert proc.returncode == 7


def test_a_named_community_starts_the_command_after_its_record_is_written(tmp_path):
    proc = run_supervisor(tmp_path, "import pathlib, sys\npathlib.Path(sys.argv[0]).with_name('ran').write_text('up')\n")
    _out, err = proc.communicate(timeout=20)
    assert proc.returncode == 0, err
    assert (tmp_path / "ran").read_text() == "up"
    assert (tmp_path / "community.json").read_text() == (
        '{"version": 1, "audience_id": "agentvillage/mox2026", "share_label": "Mox 2026"}\n')


POLITE = """
import pathlib, signal, sys, time
here = pathlib.Path(__file__).parent
def stop(signum, _frame):
    (here / "flushed").write_text(signal.Signals(signum).name)
    sys.exit(0)
signal.signal(signal.SIGINT, stop)
signal.signal(signal.SIGTERM, stop)
(here / "ready").write_text("up")
while True:
    time.sleep(0.05)
"""

DEAF = """
import os, pathlib, signal, subprocess, sys, time
signal.signal(signal.SIGINT, signal.SIG_IGN)
signal.signal(signal.SIGTERM, signal.SIG_IGN)
here = pathlib.Path(__file__).parent
# A grandchild in the same process group, deaf too: the group kill must take it as well.
grand = subprocess.Popen([sys.executable, "-c", "import signal, time; signal.signal(signal.SIGINT, signal.SIG_IGN); signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(600)"])
(here / "grandchild").write_text(str(grand.pid))
(here / "ready").write_text(str(os.getpid()))
while True:
    time.sleep(0.05)
"""


def gone(pid, seconds=2.0):
    """True when `pid` no longer runs (or is a zombie no one will reap: not ours to wait for)."""
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        state = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()
        if not state or state.startswith("Z"):
            return True
        time.sleep(0.05)
    return False


@pytest.mark.parametrize("sig", [signal.SIGINT, signal.SIGTERM])
def test_exits_on_signal_and_the_child_gets_it(tmp_path, sig):
    """B2: a stop exits 128 + the signal (B1 returned the child's own code, 0 here), after approvald is stopped too."""
    proc = run_supervisor(tmp_path, POLITE)
    wait_for(tmp_path / "ready")
    t0 = time.monotonic()
    proc.send_signal(sig)
    proc.communicate(timeout=10)
    assert time.monotonic() - t0 < 5.0
    assert proc.returncode == 128 + sig
    assert (tmp_path / "flushed").read_text() == sig.name  # the child had its chance to flush


@pytest.mark.parametrize("sig", [signal.SIGINT, signal.SIGTERM])
def test_a_child_that_ignores_the_signal_is_killed_with_its_group_at_the_grace(tmp_path, sig):
    proc = run_supervisor(tmp_path, DEAF, {"AV_BOX_STOP_GRACE_S": "0.5"})
    wait_for(tmp_path / "ready")
    wait_for(tmp_path / "grandchild")
    child_pid = int((tmp_path / "ready").read_text())
    grand_pid = int((tmp_path / "grandchild").read_text())
    try:
        t0 = time.monotonic()
        proc.send_signal(sig)
        proc.communicate(timeout=10)
        took = time.monotonic() - t0
        assert 0.4 < took < 3.0
        assert proc.returncode == 128 + sig  # B2: 128 + the stop signal (B1 gave the killed child's 128 + SIGKILL)
        assert gone(child_pid) and gone(grand_pid)  # no orphan left behind, the grandchild included
    finally:
        for pid in (child_pid, grand_pid):  # a failing run leaves nothing behind either
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass


def test_the_default_grace_is_15s_and_a_bad_value_is_refused(tmp_path):
    """B2: the gateway's grace is 15 s by default (B1 had 4 s), and a malformed value is a refusal (exit 78), where
    B1 logged it and kept the default (box image plan B2, section 7: "a malformed setting" is a 78)."""
    spec = importlib.util.spec_from_file_location("av_test_box_supervisor_grace", SUPERVISOR)
    supervisor = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(supervisor)
    assert supervisor.grace_seconds({}) == 15.0
    assert supervisor.grace_seconds({"AV_BOX_STOP_GRACE_S": "9"}) == 9.0
    for bad in ["0", "-1", "nan", "inf", "301", "soon"]:
        with pytest.raises(ValueError):
            supervisor.grace_seconds({"AV_BOX_STOP_GRACE_S": bad})


def test_fly_machine_id_may_reach_hermes_when_the_named_list_carries_it():
    """Lead ruling on the B2 plan: FLY_MACHINE_ID is not host-only any more (see HOST_ONLY). The supervisor passes
    exactly what hermes-env.names lists, so carrying it is a change to that list alone."""
    assert "FLY_MACHINE_ID" not in HOST_ONLY
    spec = importlib.util.spec_from_file_location("av_test_box_supervisor_fly", SUPERVISOR)
    supervisor = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(supervisor)
    assert supervisor.child_env({"FLY_MACHINE_ID": "x", "PATH": "/bin"}, ["FLY_MACHINE_ID", "PATH"]) == {
        "FLY_MACHINE_ID": "x", "PATH": "/bin"}


def test_refuses_to_start_hermes_as_root_or_as_an_unknown_user(tmp_path):
    for user in ["root", "no-such-user-av"]:
        proc = run_supervisor(tmp_path, "print('ran')\n", {"AV_BOX_USER": user})
        out, err = proc.communicate(timeout=20)
        assert proc.returncode == 78 and "ran" not in out, (user, err)
        assert "AV_COMMUNITY" not in err  # the user's refusal, the community being named


def test_no_listener():
    """No port and no network code. Since v3 O1b the one listener is the Fly proxy's unix-domain socket, which the
    supervisor binds at FLY_PROXY_SOCK for that child alone (test_fly_setup.py holds the rest)."""
    import re
    src = SUPERVISOR.read_text()
    for word in ["http", "asyncio", "AF_INET", "SOCK_DGRAM"]:
        assert word not in src
    assert re.findall(r"\bbind\(", src) == ["bind("] and "listener.bind(FLY_PROXY_SOCK)" in src
    assert re.findall(r"\blisten\(", src) == ["listen("] and "listener.listen(FLY_PROXY_BACKLOG)" in src
    # The socket module is used for that one listener and nothing else: no other call, constant or import form.
    assert set(re.findall(r"\bsocket\.(\w+)", src)) == {"socket", "AF_UNIX", "SOCK_STREAM"}
    assert not re.search(r"^\s*from\s+socket\b", src, re.M)


#: O.196: the gateway's child reports its own process cap and nice value to a file (a list: soft, hard, nice).
REPORT_LIMITS = (
    "import json, os, resource, sys\n"
    "soft, hard = resource.getrlimit(resource.RLIMIT_NPROC)\n"
    "open(sys.argv[1], 'w').write(json.dumps([soft, hard, os.nice(0)]))\n"
)


def load_plain_supervisor(name):
    spec = importlib.util.spec_from_file_location(name, SUPERVISOR)
    supervisor = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(supervisor)
    return supervisor


@pytest.mark.parametrize("hard, cap", [("infinity", 512), (100000, 512), (300, 300)])
def test_the_gateway_limits_set_the_process_cap_then_nice_10(monkeypatch, hard, cap):
    """O.196: the preexec sets RLIMIT_NPROC, soft and hard, to GATEWAY_NPROC (never above the hard limit it inherits,
    which the user cannot raise), then nice +GATEWAY_NICE. Recorded calls: nothing is changed in this process."""
    sup = load_plain_supervisor("av_test_box_supervisor_limits")
    import resource
    assert (sup.GATEWAY_NPROC, sup.GATEWAY_NICE) == (512, 10)
    hard = resource.RLIM_INFINITY if hard == "infinity" else hard
    calls = []
    monkeypatch.setattr(sup.resource, "getrlimit", lambda which: (calls.append(("getrlimit", which)), (64, hard))[1])
    monkeypatch.setattr(sup.resource, "setrlimit", lambda which, limits: calls.append(("setrlimit", which, limits)))
    monkeypatch.setattr(sup.os, "nice", lambda inc: calls.append(("nice", inc)))
    sup.gateway_limits()
    assert calls == [("getrlimit", resource.RLIMIT_NPROC), ("setrlimit", resource.RLIMIT_NPROC, (cap, cap)),
                     ("nice", 10)]


def test_the_gateway_popen_gets_the_limits_with_a_user_switch_and_approvald_never(monkeypatch):
    """O.196: with a switch of user (root to the agent's, as in the image) the gateway's Popen carries gateway_limits
    as its preexec_fn; with none (a run outside the image, as the user itself) it keeps its own limits. approvald's
    Popen never carries a preexec_fn (test_b2.py holds its whole call too)."""
    sup = load_plain_supervisor("av_test_box_supervisor_limits_popen")
    seen = []
    monkeypatch.setattr(sup.subprocess, "Popen", lambda argv, **kwargs: seen.append((argv, kwargs)) or "child")
    ids = {"user": 1, "group": 2, "extra_groups": [2]}
    assert sup.start_gateway_process(["hermes", "gateway"], {"PATH": "/bin"}, "/home/x", ids) == "child"
    assert sup.start_gateway_process(["hermes", "gateway"], {"PATH": "/bin"}, "/home/x", {}) == "child"
    assert sup.start_approvald(ids) == "child"
    switched, own, approvald = (kwargs for _argv, kwargs in seen)
    assert switched == {"env": {"PATH": "/bin"}, "cwd": "/home/x", "stdin": subprocess.DEVNULL,
                        "start_new_session": True, "preexec_fn": sup.gateway_limits, **ids}
    assert own["preexec_fn"] is None and not {"user", "group", "extra_groups"} & set(own)
    assert "preexec_fn" not in approvald and approvald["user"] == 1


def test_a_real_gateway_child_runs_under_the_cap_and_nice_10(tmp_path):
    """O.196, end to end through Popen: a real child started as this uid (Popen's own setreuid to the same uid, then
    the preexec, the order the image's root-to-hermes start runs in) reports RLIMIT_NPROC and its nice value. The
    child starts nothing, so a user with more processes than the cap (a laptop) runs it all the same."""
    import json
    import resource
    sup = load_plain_supervisor("av_test_box_supervisor_limits_real")
    script, report = tmp_path / "limits.py", tmp_path / "limits.json"
    script.write_text(REPORT_LIMITS)
    hard = resource.getrlimit(resource.RLIMIT_NPROC)[1]
    cap = 512 if hard == resource.RLIM_INFINITY else min(512, hard)
    proc = sup.start_gateway_process([sys.executable, str(script), str(report)], {"PATH": os.environ.get("PATH", "")},
                                     str(tmp_path), {"user": os.getuid()})
    assert proc.wait(timeout=20) == 0
    assert json.loads(report.read_text()) == [cap, cap, min(os.nice(0) + 10, 19)]


def fake_proc(root, entries):
    """A stand-in /proc: one folder per pid, each with a status file holding the given text (None: no file)."""
    root.mkdir()
    (root / "self").mkdir()  # not a pid: skipped
    for pid, text in entries.items():
        (root / str(pid)).mkdir()
        if text is not None:
            (root / str(pid) / "status").write_text(text)
    return root


def status(uid, threads, name="hermes"):
    return f"Name:\t{name}\nState:\tS (sleeping)\nUid:\t{uid}\t{uid}\t{uid}\t{uid}\nThreads:\t{threads}\n"


def test_the_users_tasks_are_counted_from_proc_threads_included_and_a_bad_entry_is_skipped(tmp_path):
    """O.196: the count RLIMIT_NPROC makes, the Threads of every pid whose real uid (the Uid line's
    first field) is the gateway user's. A pid with no status, a malformed one, another uid's: skipped, never raised."""
    sup = load_plain_supervisor("av_test_box_supervisor_tasks")
    proc = fake_proc(tmp_path / "proc", {
        1: status(0, 3), 10: status(10000, 5), 11: status(10000, 7, name="a:b Uid: 0"), 12: status(10001, 9),
        13: None, 14: "Name:\tx\nUid:\tnot-a-number\nThreads:\t40\n", 15: "Name:\tx\nThreads:\t40\n",
        16: "Name:\tx\nUid:\t10000\t0\t0\t0\nThreads:\t2\n",  # the real uid is the one counted
        17: "Name:\tx\nUid:\t0\t10000\t10000\t10000\nThreads:\t50\n",
    })
    assert sup.user_tasks(10000, str(proc)) == 14
    assert sup.user_tasks(0, str(proc)) == 53
    assert sup.user_tasks(10000, str(tmp_path / "no-proc")) is None


def test_the_cap_warning_is_one_line_on_crossing_80_percent_and_again_only_after_falling_back(monkeypatch, capsys):
    """O.196: `av-box: gateway-nproc-high tasks=<n> cap=512` once when the count passes 80 percent of the
    cap (409.6), not again while it stays high, again after it has fallen back. At most one count per NPROC_CHECK_S."""
    sup = load_plain_supervisor("av_test_box_supervisor_watch")
    assert sup.NPROC_CHECK_S == 60.0
    counts = iter([100, 409, 410, 500, 450, 300, 411, None, 600])
    counted = []
    monkeypatch.setattr(sup, "user_tasks", lambda uid, proc: counted.append(uid) or next(counts))
    watch = sup.TaskWatch(10000)
    lines = []
    for step in range(9):
        now = 1000.0 + step * 60.0
        assert watch.check(now) == 60.0
        assert watch.check(now + 59.0) == 1.0  # not due: no count
        lines.append(capsys.readouterr().err)
    assert counted == [10000] * 9
    assert lines == ["", "", "av-box: gateway-nproc-high tasks=410 cap=512\n", "", "", "",
                     "av-box: gateway-nproc-high tasks=411 cap=512\n", "", ""]  # None (no /proc): no change


def test_the_cap_warning_is_watched_only_with_a_user_switch():
    """No switch of user (a run outside the image): no limits, so no watch and no line."""
    sup = load_plain_supervisor("av_test_box_supervisor_watch_switch")
    assert sup.task_watch({}) is None
    watch = sup.task_watch({"user": 10000, "group": 10000, "extra_groups": [10000]})
    assert watch.uid == 10000 and watch.proc == "/proc"
