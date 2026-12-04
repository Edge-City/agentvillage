"""The supervisor's pidfile (supervisor.py PID_FILE, write_pidfile, remove_pidfile).

The control plane sends the go signal (SIGUSR1) to the pid it reads from this file, then checks the process before it
signals: on a host whose own init is pid 1, the image's entry point is not. Run directly, without Docker and not as
root, in the stand-in box of box_world.py: the file goes to the box's own run folder, and the uid it is written for
(PID_FILE_UID, root in the image) is set to this one, as the box's other paths and users are. The in-image check of
the real file is image_check.sh's start_pidfile (test_ci_image_build.py).
"""
import importlib.util
import json
import os
import re
import signal
import stat
from pathlib import Path

import pytest

pytestmark = pytest.mark.skipif(os.geteuid() == 0, reason="written for an unprivileged run: the fake users are this uid")

_spec = importlib.util.spec_from_file_location("av_box_world_pidfile", Path(__file__).with_name("box_world.py"))
bw = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(bw)

SUPERVISOR = bw.SUPERVISOR
#: Small graces, so a test that waits one waits well under a second.
FAST = {"AV_BOX_STOP_GRACE_S": "0.5", "AV_BOX_APPROVALD_STOP_GRACE_S": "0.4"}
FAIL_LINE = re.compile(r"^\[supervisor\] pidfile (\S+): not written \(([A-Z0-9]+)\)$", re.M)


@pytest.fixture()
def world(tmp_path):
    w = bw.World(tmp_path)
    w.pidfile = tmp_path / "run" / "av-supervisor.pid"
    yield w
    w.cleanup()


def load_supervisor():
    spec = importlib.util.spec_from_file_location("av_test_box_supervisor_pidfile", SUPERVISOR)
    sup = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(sup)
    return sup


def pidfile_lines(err):
    return [line for line in err.splitlines() if "pidfile" in line]


def running(world, env_extra=None):
    """The supervisor started in the provisioned box, once the gateway runs."""
    world.start(env_extra=dict(FAST, **(env_extra or {})))
    world.wait_event("gateway start")
    return world.proc.pid


# --- what it is and when it is written --------------------------------------------------------------------------------

def test_the_path_is_a_constant_in_run_written_for_root_only():
    sup = load_supervisor()
    assert sup.PID_FILE == "/run/av-supervisor.pid" and sup.PID_FILE_UID == 0
    assert os.path.dirname(sup.PID_FILE) == os.path.dirname(sup.SOCKET_DIR) == os.path.dirname(sup.STORE_PIN)
    src = SUPERVISOR.read_text()
    for const in ["PID_FILE", "PID_FILE_UID"]:
        (assigned,) = re.findall(rf"^{const}\s*=.*$", src, re.M)
        assert "environ" not in assigned and "getenv" not in assigned and "read_text" not in assigned


@pytest.mark.parametrize("umask", [0o077, 0o000])
def test_written_after_arm_with_the_supervisors_pid_root_owned_0644_whatever_the_umask(world, umask):
    """Its content is the decimal pid and one newline, nothing else; its mode 0644 exactly; this uid stands in for
    root. On success nothing new is logged."""
    world.provision()
    world.umask = umask
    pid = running(world)
    st = os.lstat(world.pidfile)
    assert stat.S_ISREG(st.st_mode) and stat.S_IMODE(st.st_mode) == 0o644, oct(st.st_mode)
    assert st.st_uid == os.geteuid()
    assert world.pidfile.read_bytes() == f"{pid}\n".encode()
    assert not list(world.pidfile.parent.glob(".av-supervisor.pid*"))  # no temp left beside it
    world.signal(signal.SIGTERM)
    code, _out, err = world.finish()
    assert code == 128 + signal.SIGTERM
    assert pidfile_lines(err) == []
    assert not world.pidfile.exists()  # a normal run ended by a stop: removed


def test_the_sigusr1_handler_is_installed_before_the_write(world):
    """The file's presence means SIGUSR1 is handled from now on: the write, hooked, sees the handlers already armed
    (before arm(), the signal's default action would end the supervisor)."""
    world.provision()
    world.pidfile_seen = True
    running(world)
    seen = json.loads(world.pidfile_seen_file.read_text())
    assert seen["SIGUSR1"] == "_on_recheck" and seen["SIGTERM"] == "_on_stop" and seen["SIGINT"] == "_on_stop"
    assert seen["wakeup_fd"] >= 0
    assert seen["returned"] == world.proc.pid and seen["content"] == f"{world.proc.pid}\n"


def test_only_root_writes_it_and_anyone_else_skips_it_silently(world):
    """PID_FILE_UID left at root's 0: this unprivileged run writes nothing and says nothing about it."""
    world.provision()
    world.pidfile_as_this_uid = False
    running(world)
    assert not world.pidfile.exists()
    world.signal(signal.SIGTERM)
    code, _out, err = world.finish()
    assert code == 128 + signal.SIGTERM and pidfile_lines(err) == []


# --- atomic and not followed ---------------------------------------------------------------------------------------------

def test_a_leftover_file_with_another_pid_is_replaced(world):
    world.provision()
    world.pidfile.write_text("99999999\n")
    pid = running(world)
    assert world.pidfile.read_text() == f"{pid}\n"


def test_a_link_at_the_name_or_at_the_temp_name_is_replaced_and_its_target_untouched(world, tmp_path):
    world.provision()
    target, temp_target = tmp_path / "target", tmp_path / "temp-target"
    target.write_text("someone else's\n")
    temp_target.write_text("someone else's too\n")
    os.chmod(target, 0o600)
    world.pidfile.symlink_to(target)
    (world.pidfile.parent / ".av-supervisor.pid.tmp").symlink_to(temp_target)
    pid = running(world)
    assert not world.pidfile.is_symlink() and world.pidfile.read_text() == f"{pid}\n"
    assert target.read_text() == "someone else's\n" and stat.S_IMODE(target.stat().st_mode) == 0o600
    assert temp_target.read_text() == "someone else's too\n"
    assert not (world.pidfile.parent / ".av-supervisor.pid.tmp").exists()


# --- a failed write does not stop the box ------------------------------------------------------------------------------

def test_a_missing_folder_is_one_line_and_the_box_runs_on(world, tmp_path):
    world.provision()
    world.pidfile = tmp_path / "no-such-run" / "av-supervisor.pid"
    running(world)
    world.signal(signal.SIGTERM)
    code, _out, err = world.finish()
    assert code == 128 + signal.SIGTERM  # its normal path: the gateway ran, the stop ended it
    assert pidfile_lines(err) == [f"[supervisor] pidfile {world.pidfile}: not written (ENOENT)"]
    assert not world.pidfile.parent.exists()


def test_a_folder_it_cannot_write_is_one_line_and_the_box_runs_on(world, tmp_path):
    world.provision()
    closed = tmp_path / "closed"
    closed.mkdir(mode=0o755)
    world.pidfile = closed / "av-supervisor.pid"
    os.chmod(closed, 0o555)
    try:
        running(world)
        world.signal(signal.SIGTERM)
        code, _out, err = world.finish()
    finally:
        os.chmod(closed, 0o755)
    assert code == 128 + signal.SIGTERM
    assert pidfile_lines(err) == [f"[supervisor] pidfile {world.pidfile}: not written (EACCES)"]
    assert list(closed.iterdir()) == []


def test_a_failed_write_removes_a_stale_file_at_the_name(world):
    """The write fails (a folder sits at the temp name, so the fresh temp cannot be made), while the folder itself
    can be written: the stale pid at the name is removed, never left to be read, and the box runs on."""
    world.provision()
    world.pidfile.write_text("4242\n")
    (world.pidfile.parent / ".av-supervisor.pid.tmp").mkdir()
    running(world)
    assert not world.pidfile.exists()
    world.signal(signal.SIGTERM)
    code, _out, err = world.finish()
    assert code == 128 + signal.SIGTERM
    (line,) = pidfile_lines(err)
    match = FAIL_LINE.fullmatch(line)
    assert match and match[1] == str(world.pidfile) and match[2] in ("EISDIR", "EPERM", "ENOTEMPTY"), line


# --- removed on every way out of main ------------------------------------------------------------------------------------

def test_removed_when_a_stop_ends_hold(world):
    world.make_home()  # no store: HOLD
    world.start(env_extra=FAST)
    world.wait_err("av-box: hold reason=store-missing")
    assert world.pidfile.read_text() == f"{world.proc.pid}\n"  # in HOLD, where the go signal is read
    world.signal(signal.SIGINT)
    code, _out, _err = world.finish()
    assert code == 128 + signal.SIGINT
    assert not world.pidfile.exists()


def test_removed_after_a_refusal(world):
    """Neither community name set: 78 from the one-time checks, after the file was written."""
    world.provision()
    world.pidfile_seen = True
    code, _out, err = world.run(env_extra={"AV_COMMUNITY_AUDIENCE_ID": "", "AV_COMMUNITY_SHARE_LABEL": ""})
    assert code == 78 and "refused to start" in err
    assert json.loads(world.pidfile_seen_file.read_text())["content"] == f"{world.proc.pid}\n"
    assert not world.pidfile.exists()


def test_removed_when_the_gateway_exits_by_itself(world):
    world.provision()
    world.pidfile_seen = True
    code, _out, _err = world.run(world.gateway_command("exit:7"), FAST)
    assert code == 7
    assert json.loads(world.pidfile_seen_file.read_text())["content"] == f"{world.proc.pid}\n"
    assert not world.pidfile.exists()


def test_removed_when_an_exception_leaves_main(world):
    world.provision()
    world.pidfile_seen = True
    world.raise_in_main = True
    code, _out, err = world.run(env_extra=FAST)
    assert code == 1 and "RuntimeError: raised by the test" in err
    assert json.loads(world.pidfile_seen_file.read_text())["content"] == f"{world.proc.pid}\n"
    assert not world.pidfile.exists()


def test_not_removed_when_it_holds_another_pid(world):
    """Another supervisor's file (or anything else written there since): left as it is."""
    world.provision()
    running(world)
    world.pidfile.write_text("31337\n")
    world.signal(signal.SIGTERM)
    code, _out, _err = world.finish()
    assert code == 128 + signal.SIGTERM
    assert world.pidfile.read_text() == "31337\n"


def test_not_removed_by_a_process_other_than_the_writer(tmp_path):
    """A forked child (one that never reaches its exec runs the same code on its way out) must never remove it,
    though the file holds the pid it was handed; the writer itself does."""
    sup = load_supervisor()
    path = str(tmp_path / "av-supervisor.pid")
    written = sup.write_pidfile(path)
    assert written == os.getpid() and Path(path).read_text() == f"{written}\n"
    child = os.fork()
    if child == 0:
        status = 1
        try:
            sup.remove_pidfile(written, path)
            status = 0
        finally:
            os._exit(status)
    _pid, status = os.waitpid(child, 0)
    assert os.WIFEXITED(status) and os.WEXITSTATUS(status) == 0
    assert Path(path).read_text() == f"{written}\n"
    sup.remove_pidfile(written, path)
    assert not Path(path).exists()


def test_removal_is_best_effort_and_follows_no_link(tmp_path):
    sup = load_supervisor()
    path = tmp_path / "av-supervisor.pid"
    sup.remove_pidfile(os.getpid(), str(path))  # nothing there: no error
    sup.remove_pidfile(None, str(path))  # never written: nothing to do
    target = tmp_path / "target"
    target.write_text(f"{os.getpid()}\n")
    path.symlink_to(target)
    sup.remove_pidfile(os.getpid(), str(path))  # a link at the name, even to the right content, is not this file
    assert path.is_symlink() and target.read_text() == f"{os.getpid()}\n"
