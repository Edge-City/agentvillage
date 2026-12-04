"""B2 of the box image: the supervisor owns approvald and the Hermes gateway (box image plan, section 7).

Run directly, without Docker and not as root, with stub children (box_world.py says how the stand-in box is made).
The test's uid stands in for both users; where approvald's uid must differ from a file's owner, the test sets
APPROVALD_UID to another uid, or reports another owner through a recorded os.fstat, as test_home.py does. No test
sleeps past a real default: every grace and bound that elapses here is set small through the host env settings.
"""
import importlib.util
import json
import os
import pwd
import re
import shutil
import signal
import stat
import subprocess
import sys
import time
from pathlib import Path

import pytest

pytestmark = pytest.mark.skipif(os.geteuid() == 0, reason="written for an unprivileged run: the fake users are this uid")

_spec = importlib.util.spec_from_file_location("av_box_world", Path(__file__).with_name("box_world.py"))
bw = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(bw)

SUPERVISOR = bw.SUPERVISOR
OTHER_UID = os.getuid() + 4242
#: Small graces, so a test that waits one waits well under a second.
FAST = {"AV_BOX_STOP_GRACE_S": "0.5", "AV_BOX_APPROVALD_STOP_GRACE_S": "0.4"}
HOLD_WORDS = ["store-missing", "store-not-dir", "store-owner", "store-mode", "env-missing", "env-owner", "env-mode",
              "install-ref-missing", "install-ref-mismatch"]


@pytest.fixture()
def world(tmp_path):
    w = bw.World(tmp_path)
    yield w
    w.cleanup()


def load_supervisor(w=None, monkeypatch=None):
    """The supervisor module; pointed at the world `w` (its constants and its fake users) when given."""
    spec = importlib.util.spec_from_file_location("av_test_box_supervisor_b2", SUPERVISOR)
    sup = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(sup)
    if w is not None:
        cfg = w.config()
        for name, value in cfg["set"].items():
            setattr(sup, name, Path(value) if name in ("COMMUNITY_FILE", "POLICY_FILE") else value)
        real = pwd.getpwnam

        def getpwnam(name):
            if name in cfg["users"]:
                uid, gid, home = cfg["users"][name]
                return pwd.struct_passwd((name, "x", uid, gid, "", home, "/bin/sh"))
            return real(name)

        monkeypatch.setattr(sup.pwd, "getpwnam", getpwnam)
    return sup


def owned_by_someone_else(monkeypatch, sup, path, uid=OTHER_UID + 1):
    """`os.fstat` in the supervisor reports `path` as owned by `uid` (another user than this process)."""
    real_fstat, ino = os.fstat, os.lstat(path).st_ino

    def fstat(fd):
        st = real_fstat(fd)
        if st.st_ino != ino:
            return st
        fields = list(st)
        fields[stat.ST_UID] = uid
        return os.stat_result(fields)

    monkeypatch.setattr(sup.os, "fstat", fstat)


def snapshot(root):
    """Everything inside `root`, by lstat: owner, mode, inode and times (a chown or chmod would change ctime)."""
    out = {}
    for dirpath, dirnames, filenames in os.walk(root):
        for name in dirnames + filenames:
            p = os.path.join(dirpath, name)
            st = os.lstat(p)
            out[os.path.relpath(p, root)] = (st.st_uid, st.st_gid, st.st_mode, st.st_ino, st.st_mtime_ns, st.st_ctime_ns)
    return out


def record_changes(monkeypatch, sup):
    """Every call the supervisor could make to create, change or remove a file, recorded instead of made."""
    calls = []
    for name in ["mkdir", "makedirs", "fchown", "chown", "lchown", "fchmod", "chmod", "unlink", "remove", "rmdir",
                 "rename", "replace", "symlink", "mkfifo", "write"]:
        monkeypatch.setattr(sup.os, name, lambda *a, _n=name, **k: calls.append(_n))
    return calls


def end_running(w, sig=signal.SIGTERM):
    w.signal(sig)
    return w.finish()


# --- A. the settings ------------------------------------------------------------------------------------------------

def test_the_settings_defaults_and_caps():
    sup = load_supervisor()
    assert sup.grace_seconds({}) == 15.0
    assert sup.approvald_grace_seconds({}) == 12.0
    assert sup.ready_seconds({}) == 30.0
    assert sup.stop_timeout_seconds({}) == 30.0
    assert sup.READY_POLL_S == 0.2
    for fn, var, most in [(sup.grace_seconds, "AV_BOX_STOP_GRACE_S", 300), (sup.approvald_grace_seconds,
                          "AV_BOX_APPROVALD_STOP_GRACE_S", 60), (sup.ready_seconds, "AV_BOX_APPROVALD_READY_S", 120),
                          (sup.stop_timeout_seconds, "AV_BOX_STOP_TIMEOUT_S", 300)]:
        assert fn({var: "9"}) == 9.0 and fn({var: str(most)}) == most and fn({var: " "}) == fn({})
        for bad in ["0", "-1", "nan", "inf", str(most + 1), "soon", "1e400"]:
            with pytest.raises(ValueError) as err:
                fn({var: bad})
            assert str(err.value) == f"{var} is not a number of seconds in (0, {most:g}]"  # the name, never the value


def test_the_two_graces_plus_2s_must_fit_in_the_stop_timeout():
    sup = load_supervisor()
    assert sup.stop_settings({}) == (15.0, 12.0, 30.0)  # 15 + 12 + 2 = 29 <= 30
    with pytest.raises(ValueError) as err:
        sup.stop_settings({"AV_BOX_STOP_GRACE_S": "20"})
    assert "AV_BOX_STOP_TIMEOUT_S" in str(err.value)
    assert sup.stop_settings({"AV_BOX_STOP_GRACE_S": "20", "AV_BOX_STOP_TIMEOUT_S": "60"}) == (20.0, 12.0, 30.0)
    assert sup.stop_settings({"AV_BOX_STOP_GRACE_S": "16"}) == (16.0, 12.0, 30.0)  # exactly 30
    with pytest.raises(ValueError):
        sup.stop_settings({"AV_BOX_STOP_GRACE_S": "300", "AV_BOX_APPROVALD_STOP_GRACE_S": "60",
                           "AV_BOX_STOP_TIMEOUT_S": "300"})  # the caps never combine into a stop the host would cut


@pytest.mark.parametrize("setting", [{"AV_BOX_STOP_GRACE_S": "20"}, {"AV_BOX_APPROVALD_STOP_GRACE_S": "soon"},
                                     {"AV_BOX_APPROVALD_READY_S": "121"}, {"AV_BOX_STOP_TIMEOUT_S": "301"},
                                     {"AV_BOX_STOP_GRACE_S": "nan"}])
def test_a_malformed_setting_or_graces_over_the_timeout_stop_the_box_with_78_and_start_nothing(world, setting):
    world.provision()
    code, _out, err = world.run(env_extra=setting)
    assert code == 78, err
    assert len([line for line in err.splitlines() if "refused to start" in line]) == 1
    assert "soon" not in err and "nan" not in err
    assert world.approvald_starts() == 0 and world.gateway_starts() == 0
    assert not (world.root / "community.json").exists()  # refused before anything is written


def test_raising_the_stop_timeout_lets_a_longer_grace_start(world):
    world.provision()
    world.start(env_extra={"AV_BOX_STOP_GRACE_S": "20", "AV_BOX_STOP_TIMEOUT_S": "60"})
    world.wait_event("gateway start")
    code, _out, err = end_running(world)
    assert code == 128 + signal.SIGTERM, err


def test_the_settings_never_reach_either_child(world):
    world.provision()
    world.start(env_extra={**FAST, "AV_BOX_APPROVALD_READY_S": "9", "AV_BOX_STOP_TIMEOUT_S": "40",
                           "AV_HOST_ONLY_MARK": "x"})
    world.wait_event("gateway start")
    end_running(world)
    gateway = json.loads((world.stubs / "gateway.1.json").read_text())
    approvald = json.loads((world.stubs / "approvald.json").read_text())
    for names in (gateway["names"], approvald["names"]):
        assert not {n for n in names if n.startswith("AV_BOX_")} and "AV_HOST_ONLY_MARK" not in names


def test_the_b2_paths_and_users_are_constants_no_env_variable_moves_them(monkeypatch):
    for name in ["STORE_DIR", "ENV_FILE", "SOCKET", "SOCKET_DIR", "APPROVALD_BIN", "APPROVALD_UID", "AV_BOX_STORE_DIR"]:
        monkeypatch.setenv(name, "/tmp/elsewhere")
    sup = load_supervisor()
    assert (sup.APPROVALD_USER, sup.APPROVALD_UID, sup.APPROVALD_BIN) == ("approvald", 10001, "/opt/approvald/bin/approvald")
    assert (sup.STORE_DIR, sup.ENV_FILE) == ("/home/hermes/.approvald", "/home/hermes/.approvald/env")
    assert (sup.SOCKET_DIR, sup.SOCKET) == ("/run/av-approvald", "/run/av-approvald/serve.sock")
    assert sup.OVERLAY_REF_FILE == "/opt/av-box/OVERLAY_REF"
    assert sup.INSTALLED_REF_FILE == "/home/hermes/.hermes/av-events/installed-overlay-ref"
    assert (sup.STORE_MODE, sup.ENV_MODE, sup.SOCKET_DIR_MODE) == (0o700, 0o600, 0o755)
    assert (sup.STORE_PIN, sup.STORE_PIN_MODE) == ("/run/av-approvald-store", 0o755)
    src = SUPERVISOR.read_text()
    for const in ["APPROVALD_USER", "APPROVALD_UID", "APPROVALD_BIN", "STORE_DIR", "ENV_FILE", "SOCKET_DIR", "SOCKET",
                  "OVERLAY_REF_FILE", "INSTALLED_REF_FILE", "APPROVALD_SHELL", "APPROVALD_PATH", "CLOCK",
                  "STORE_PIN"]:
        assigned = re.findall(rf"^{const}\s*=.*$", src, re.M)
        assert len(assigned) == 1, const
        assert "environ" not in assigned[0] and "getenv" not in assigned[0] and "read_text" not in assigned[0]
    assert sup.DEFAULT_COMMAND == ["hermes", "gateway", "run", "--external-supervisor"]


# --- B1. the ready check and its HOLD words --------------------------------------------------------------------------

def _break(w, monkeypatch, sup, word, how):
    """Break the provisioned world `w` the way `how` names, for the word `word`."""
    if word == "store-missing":
        shutil.rmtree(w.store)
    elif word == "store-not-dir" and how == "a file":
        shutil.rmtree(w.store)
        w.store.write_text("not a folder")
    elif word == "store-not-dir" and how == "a link to a good store":
        w.store.rename(w.home / "real-store")
        w.store.symlink_to(w.home / "real-store")
    elif word == "store-owner":  # the store is this uid's (the stand-in hermes); approvald is another uid
        sup.APPROVALD_UID = OTHER_UID
        monkeypatch.setattr(sup.pwd, "getpwnam", lambda name: pwd.struct_passwd(
            (name, "x", OTHER_UID, os.getgid(), "", "/nonexistent", "/bin/sh")))
    elif word == "store-mode":
        os.chmod(w.store, {"0750": 0o750, "01700": 0o1700}[how])
    elif word == "env-missing" and how == "none":
        w.env_file.unlink()
    elif word == "env-missing" and how == "a link":
        w.env_file.rename(w.store / "real-env")
        w.env_file.symlink_to(w.store / "real-env")
    elif word == "env-missing" and how == "a fifo":  # opened without blocking
        w.env_file.unlink()
        os.mkfifo(w.env_file, 0o600)
    elif word == "env-missing" and how == "a folder":
        w.env_file.unlink()
        w.env_file.mkdir(mode=0o700)
    elif word == "env-owner":
        owned_by_someone_else(monkeypatch, sup, w.env_file)
    elif word == "env-mode":
        os.chmod(w.env_file, 0o640)
    elif word == "install-ref-missing" and how == "none":
        w.installed_ref.unlink()
    elif word == "install-ref-missing" and how == "empty":
        w.installed_ref.write_text("\n")
    elif word == "install-ref-missing" and how == "a linked folder":
        hermes = w.home / ".hermes"
        hermes.rename(w.home / "real-hermes")
        hermes.symlink_to(w.home / "real-hermes")
    elif word == "install-ref-mismatch" and how == "another ref":
        w.write_installed_ref("0" * 40)
    elif word == "install-ref-mismatch" and how == "overlong":
        w.installed_ref.write_text(bw.IMAGE_REF + "\n" + "x" * 5000)


CASES = [("store-missing", "none"), ("store-not-dir", "a file"), ("store-not-dir", "a link to a good store"),
         ("store-owner", "a hermes-owned folder"), ("store-mode", "0750"), ("store-mode", "01700"),
         ("env-missing", "none"), ("env-missing", "a link"), ("env-missing", "a fifo"), ("env-missing", "a folder"),
         ("env-owner", "another uid"), ("env-mode", "0640"), ("install-ref-missing", "none"),
         ("install-ref-missing", "empty"), ("install-ref-missing", "a linked folder"),
         ("install-ref-mismatch", "another ref"), ("install-ref-mismatch", "overlong")]


@pytest.mark.parametrize("word, how", CASES, ids=[f"{w}-{h}" for w, h in CASES])
def test_each_hold_word_and_the_check_only_looks(tmp_path, monkeypatch, word, how):
    w = bw.World(tmp_path).provision()
    sup = load_supervisor(w, monkeypatch)
    assert sup.ready_check(str(w.home)) is None  # the control: provisioned, it is ready
    _break(w, monkeypatch, sup, word, how)
    before = snapshot(tmp_path)
    calls = record_changes(monkeypatch, sup)
    assert sup.ready_check(str(w.home)) == word
    assert calls == [] and snapshot(tmp_path) == before


def test_the_hold_words_come_in_the_specified_order(tmp_path, monkeypatch):
    """Everything broken at once, then mended one at a time: each check names the first word that still applies."""
    w = bw.World(tmp_path).provision()
    sup = load_supervisor(w, monkeypatch)
    w.installed_ref.write_text("0" * 40 + "\n")
    os.chmod(w.env_file, 0o640)
    os.chmod(w.store, 0o750)
    seen = [sup.ready_check(str(w.home))]
    os.chmod(w.store, 0o700)
    seen.append(sup.ready_check(str(w.home)))
    os.chmod(w.env_file, 0o600)
    seen.append(sup.ready_check(str(w.home)))
    w.write_installed_ref()
    seen.append(sup.ready_check(str(w.home)))
    assert seen == ["store-mode", "env-mode", "install-ref-mismatch", None]
    assert sorted({word for word, _how in CASES}, key=HOLD_WORDS.index) == HOLD_WORDS  # every word has a case


@pytest.mark.parametrize("fault", ["no approvald user", "approvald with another uid", "approvald is root",
                                   "no image ref", "an empty image ref", "the env file outside the store",
                                   "the store outside the home"])
def test_a_refusal_is_not_a_hold(tmp_path, monkeypatch, fault):
    w = bw.World(tmp_path).provision()
    sup = load_supervisor(w, monkeypatch)
    if fault == "no approvald user":
        sup.APPROVALD_USER = "av-no-such-approvald"
    elif fault == "approvald with another uid":
        sup.APPROVALD_UID = OTHER_UID
    elif fault == "approvald is root":
        sup.APPROVALD_UID = 0
        monkeypatch.setattr(sup.pwd, "getpwnam", lambda name: pwd.struct_passwd((name, "x", 0, 0, "", "/", "/bin/sh")))
    elif fault == "no image ref":
        w.image_ref.unlink()
    elif fault == "an empty image ref":
        w.image_ref.write_text("\n")
    elif fault == "the env file outside the store":
        sup.ENV_FILE = str(w.home / "env")
    elif fault == "the store outside the home":
        sup.STORE_DIR = str(tmp_path / "opt" / ".approvald")
        sup.ENV_FILE = sup.STORE_DIR + "/env"
    with pytest.raises(ValueError):
        sup.ready_check(str(w.home))


def test_with_no_approvald_user_the_box_exits_78_before_anything_starts_with_one_line_naming_it(world):
    """The staged contract: an image built from the B1 Dockerfile has no approvald user. With this supervisor it is
    buildable and not runnable: 78, one line naming the user, nothing started, the store untouched."""
    assert load_supervisor().APPROVALD_USER == "approvald"
    world.provision()
    world.approvald_user = "av-no-such-approvald"
    before = snapshot(world.home)
    code, _out, err = world.run(env_extra=FAST)
    assert code == 78, err
    assert len([line for line in err.splitlines() if "av-no-such-approvald" in line]) == 1
    assert "refused to start" in err and "hold reason" not in err and "started" not in err
    assert world.approvald_starts() == 0 and world.gateway_starts() == 0
    assert not world.socket_dir.exists() and snapshot(world.home) == before


def test_an_image_without_its_overlay_ref_exits_78(world):
    world.provision()
    world.image_ref.unlink()
    code, _out, err = world.run(env_extra=FAST)
    assert code == 78 and "overlay ref" in err and "hold reason" not in err
    assert world.approvald_starts() == 0 and world.gateway_starts() == 0


def test_a_store_swapped_for_a_hermes_owned_folder_is_hold_store_owner_and_nothing_is_started_or_created(world):
    """The lead's test. The agent owns its home, so it can move approvald's store aside and put its own folder (with
    an env file of its own) in its place. That is HOLD store-owner: approvald and the gateway never start, and
    nothing is created, chowned or initialised: no run folder, no store, no data, the folder exactly as it was."""
    world.approvald_uid = OTHER_UID  # approvald is another uid; the folder and its env file are this (hermes's) uid
    world.provision()
    before = snapshot(world.home)
    world.start(env_extra=FAST)
    world.wait_err("av-box: hold reason=store-owner")
    time.sleep(0.3)
    code, _out, err = end_running(world)
    assert code == 128 + signal.SIGTERM, err
    assert err.count("av-box: hold reason=") == 1
    assert world.approvald_starts() == 0 and world.gateway_starts() == 0 and "started" not in err
    assert snapshot(world.home) == before
    assert not world.socket_dir.exists() and not (world.store / "run").exists() and not (world.store / "data").exists()


# --- B2. HOLD and SIGUSR1 --------------------------------------------------------------------------------------------

@pytest.mark.parametrize("sig", [signal.SIGTERM, signal.SIGINT])
def test_a_stop_signal_in_hold_exits_promptly(world, sig):
    world.provision()
    world.installed_ref.unlink()
    world.start(env_extra=FAST)
    world.wait_err("av-box: hold reason=install-ref-missing")
    t0 = time.monotonic()
    world.signal(sig)
    code, _out, err = world.finish()
    assert time.monotonic() - t0 < 2.0
    assert code == 128 + sig, err
    assert world.approvald_starts() == 0 and world.gateway_starts() == 0


def test_hold_then_sigusr1_after_the_repair_starts_exactly_one_pair(world):
    world.provision()
    world.installed_ref.unlink()
    world.start(env_extra=FAST)
    world.wait_err("av-box: hold reason=install-ref-missing")
    world.signal(signal.SIGUSR1)  # still broken: checks again, stays in HOLD, writes nothing new
    world.wait_err("SIGUSR1: checking again")
    assert world.err().count("av-box: hold reason=") == 1 and world.approvald_starts() == 0
    world.write_installed_ref()
    for _ in range(3):  # three in a row after the repair
        world.signal(signal.SIGUSR1)
    world.wait_event("gateway start")
    time.sleep(0.5)
    world.signal(signal.SIGUSR1)  # while running: ignored
    time.sleep(0.3)
    assert world.proc.poll() is None
    assert world.approvald_starts() == 1 and world.gateway_starts() == 1
    code, _out, err = end_running(world)
    assert code == 128 + signal.SIGTERM, err
    assert world.approvald_starts() == 1 and world.gateway_starts() == 1


def test_a_changed_hold_word_is_written_again_and_an_unchanged_one_is_not(world):
    world.provision()
    os.chmod(world.store, 0o750)
    world.start(env_extra=FAST)
    world.wait_err("av-box: hold reason=store-mode")
    world.signal(signal.SIGUSR1)
    world.wait_err("SIGUSR1: checking again", 1)
    os.chmod(world.store, 0o700)
    world.installed_ref.unlink()
    world.signal(signal.SIGUSR1)
    world.wait_err("av-box: hold reason=install-ref-missing")
    world.signal(signal.SIGUSR1)
    world.wait_err("SIGUSR1: checking again", 3)
    code, _out, err = end_running(world)
    assert [line for line in err.splitlines() if line.startswith("av-box:")] == [
        "av-box: hold reason=store-mode", "av-box: hold reason=install-ref-missing"]


def test_a_recheck_runs_only_the_ready_check_not_the_one_time_checks(world):
    """SIGUSR1 re-runs the ready check only: the community record is not written again, the home not checked again."""
    world.provision()
    world.installed_ref.unlink()
    world.start(env_extra=FAST)
    world.wait_err("av-box: hold reason=install-ref-missing")
    (world.root / "community.json").unlink()
    world.write_installed_ref()
    world.signal(signal.SIGUSR1)
    world.wait_event("gateway start")
    assert not (world.root / "community.json").exists()
    end_running(world)


def test_sigusr1_after_a_stop_in_hold_starts_nothing(world):
    world.provision()
    world.installed_ref.unlink()
    world.start(env_extra=FAST)
    world.wait_err("av-box: hold reason=install-ref-missing")
    world.write_installed_ref()  # repaired: a SIGUSR1 alone would start the pair
    world.signal(signal.SIGTERM)
    world.signal(signal.SIGUSR1)
    code, _out, err = world.finish()
    assert code == 128 + signal.SIGTERM, err
    assert world.approvald_starts() == 0 and world.gateway_starts() == 0


# --- B3-B6. the start ----------------------------------------------------------------------------------------------

def test_approvald_starts_first_and_the_gateway_only_once_its_endpoint_exists(world):
    world.provision()
    world.start(env_extra=FAST)
    world.wait_event("gateway start")
    texts = world.texts()
    assert texts.index("approvald bound") < next(i for i, t in enumerate(texts) if t.startswith("gateway start"))
    assert [t for t in texts if t.startswith("gateway start")][0].endswith("endpoint=True")
    end_running(world)


def test_approvalds_argv_environment_and_session_are_exactly_as_specified(tmp_path, monkeypatch):
    w = bw.World(tmp_path).provision()
    sup = load_supervisor(w, monkeypatch)
    seen = {}

    def popen(argv, **kwargs):
        seen["argv"], seen["kwargs"] = argv, kwargs
        return "child"

    monkeypatch.setattr(sup.subprocess, "Popen", popen)
    monkeypatch.setenv("FLY_API_TOKEN", "x")
    assert sup.start_approvald({"user": 1, "group": 2, "extra_groups": [2]}) == "child"
    assert seen["argv"] == ["/bin/sh", "-c", 'set -a; . "$1"; set +a; exec "$2"', "av-approvald", f"{w.pin}/env",
                            str(w.approvald_bin)]
    assert seen["kwargs"] == {"env": {"HOME": str(w.pin), "TMPDIR": f"{w.pin}/run",
                                      "PATH": "/usr/local/bin:/usr/bin:/bin"},
                              "cwd": str(w.pin), "stdin": subprocess.DEVNULL, "start_new_session": True,
                              "user": 1, "group": 2, "extra_groups": [2]}
    assert str(w.store) not in repr(seen) and str(w.home) not in repr(seen)  # only the pin: never a path in the home
    real = load_supervisor()
    assert real.STORE_PIN == "/run/av-approvald-store"
    assert "/home/hermes" not in repr((real.approvald_command(), real.approvald_env()))
    assert load_supervisor().approvald_command()[:4] == ["/bin/sh", "-c", 'set -a; . "$1"; set +a; exec "$2"',
                                                         "av-approvald"]


def test_approvald_gets_its_env_file_and_nothing_from_the_host(world):
    world.provision()
    host = {name: "x" for name in ["TZ", "OPENROUTER_API_KEY", "TELEGRAM_BOT_TOKEN", "FLY_API_TOKEN", "HOME", "LANG"]}
    world.start(env_extra={**FAST, **host})
    world.wait_event("gateway start")
    end_running(world)
    seen = json.loads((world.stubs / "approvald.json").read_text())
    from_file = {"STUB_DIR", "STUB_SOCKET_DIR", "STUB_APPROVALD", *bw.SECRETS}
    assert set(seen["names"]) - bw.SHELL_NOISE - from_file == {"HOME", "TMPDIR", "PATH"}
    assert from_file <= set(seen["names"])  # the env file was sourced, in the child
    # The pin, never the home's path: the pin's name, and the store's own directory (the fake mount put it back)
    assert seen["cwd"].endswith("/run/av-approvald-store") and seen["cwd_ino"] == os.stat(world.store).st_ino
    assert seen["sid"] == seen["pid"] == seen["pgid"]  # its own session and process group


def test_the_env_files_values_never_reach_the_gateway_a_log_or_an_argv(world):
    world.provision()
    world.start(env_extra=FAST)
    world.wait_event("gateway start")
    _code, out, err = end_running(world)
    gateway = json.loads((world.stubs / "gateway.1.json").read_text())
    assert gateway["secret_values"] == [] and not set(bw.SECRETS) & set(gateway["names"])
    assert not set(gateway["names"]) & {"STUB_DIR", "STUB_APPROVALD", "TMPDIR"}
    for value in bw.SECRETS.values():
        assert value not in err and value not in out


def test_the_run_folder_is_made_fresh_and_a_stale_endpoint_never_counts_as_ready(world):
    """A leftover endpoint from an earlier start is removed before approvald starts; an approvald that never binds
    is then not ready at the bound (69), and the gateway never starts."""
    world.provision(mode="never")
    world.socket_dir.mkdir(mode=0o700)
    subprocess.run([sys.executable, "-c", "import os, socket, sys; os.chdir(sys.argv[1]); "
                    "socket.socket(socket.AF_UNIX, socket.SOCK_STREAM).bind('serve.sock')", str(world.socket_dir)],
                   check=True)
    assert bw.is_endpoint(world.socket)
    code, _out, err = world.run(env_extra={**FAST, "AV_BOX_APPROVALD_READY_S": "0.6"})
    assert code == 69 and "av-box: approvald not ready" in err
    assert world.gateway_starts() == 0 and not os.path.lexists(world.socket)
    st = os.lstat(world.socket_dir)
    assert stat.S_ISDIR(st.st_mode) and stat.S_IMODE(st.st_mode) == 0o755 and st.st_uid == os.getuid()


@pytest.mark.parametrize("fault", ["a link", "a file", "someone else's folder", "the endpoint is a folder"])
def test_the_run_folder_refuses_what_it_must_not_take_over(tmp_path, monkeypatch, fault):
    w = bw.World(tmp_path).provision()
    sup = load_supervisor(w, monkeypatch)
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    if fault == "a link":
        w.socket_dir.symlink_to(elsewhere)
    elif fault == "a file":
        w.socket_dir.write_text("x")
    elif fault == "someone else's folder":
        w.socket_dir.mkdir()
        owned_by_someone_else(monkeypatch, sup, w.socket_dir)
    else:
        w.socket_dir.mkdir()
        w.socket.mkdir()
    with pytest.raises(ValueError):
        sup.make_endpoint_dir(os.getgid())
    assert os.listdir(elsewhere) == []


def test_the_endpoint_must_be_one_owned_by_approvald(tmp_path, monkeypatch):
    w = bw.World(tmp_path).provision()
    sup = load_supervisor(w, monkeypatch)
    sup.make_endpoint_dir(os.getgid())
    assert not sup.approvald_is_ready()
    w.socket.write_text("not an endpoint")
    assert not sup.approvald_is_ready()
    w.socket.unlink()
    subprocess.run([sys.executable, "-c", "import os, socket, sys; os.chdir(sys.argv[1]); "
                    "socket.socket(socket.AF_UNIX, socket.SOCK_STREAM).bind('serve.sock')", str(w.socket_dir)],
                   check=True)
    assert sup.approvald_is_ready()
    sup.APPROVALD_UID = OTHER_UID
    assert not sup.approvald_is_ready()


def test_not_ready_in_time_exits_69_and_never_starts_the_gateway(world):
    world.provision(mode="never")
    t0 = time.monotonic()
    code, _out, err = world.run(env_extra={**FAST, "AV_BOX_APPROVALD_READY_S": "0.6"})
    took = time.monotonic() - t0
    assert code == 69, err
    assert "av-box: approvald not ready" in err and 0.5 < took < 5.0
    assert world.gateway_starts() == 0
    assert any(t.startswith("approvald got SIGTERM") for t in world.texts())


def test_approvald_exiting_before_ready_exits_69_and_never_starts_the_gateway(world):
    world.provision(mode="exit")
    code, _out, err = world.run(env_extra=FAST)
    assert code == 69 and "av-box: approvald not ready" in err
    assert world.gateway_starts() == 0


def test_approvald_ready_then_gone_at_once_never_lets_the_gateway_start(world):
    """approvald binds and exits at once. The launcher's hook holds the readiness answer until that approvald has
    exited (unreaped), so the reap just before the gateway's start always finds it gone."""
    world.provision(mode="bound-exit")
    world.hold_hook = True
    code, _out, err = world.run(env_extra=FAST)
    assert code == 69, err
    assert "av-box: approvald exited" in err and world.gateway_starts() == 0


def test_approvald_exiting_with_0_once_the_gateway_runs_stops_it_and_exits_69(world):
    world.provision(mode="exit-after-gateway")
    code, _out, err = world.run(env_extra=FAST)
    assert code == 69, err
    assert "av-box: approvald exited" in err
    assert world.gateway_starts() == 1 and "gateway got SIGTERM" in world.texts()


def test_approvald_dying_while_running_stops_the_gateway_and_exits_69(world):
    world.provision()
    world.start(env_extra=FAST)
    world.wait_event("gateway start")
    os.kill(int((world.stubs / "approvald.pid").read_text()), signal.SIGKILL)
    code, _out, err = world.finish()
    assert code == 69, err
    assert "av-box: approvald exited" in err and "gateway got SIGTERM" in world.texts()
    assert world.approvald_starts() == 1 and world.gateway_starts() == 1  # never restarted


def test_the_gateway_that_cannot_be_started_stops_approvald_and_exits_127(world):
    world.provision()
    code, _out, err = world.run([str(world.root / "no-such-hermes")], env_extra=FAST)
    assert code == 127, err
    assert world.gateway_starts() == 0 and any(t.startswith("approvald got SIGTERM") for t in world.texts())


def test_approvald_that_cannot_be_started_exits_127_and_never_starts_the_gateway(world, tmp_path):
    world.provision()
    launch_cfg = world.config

    def config():
        cfg = launch_cfg()
        cfg["set"]["APPROVALD_SHELL"] = str(tmp_path / "no-such-shell")
        return cfg

    world.config = config
    code, _out, err = world.run(env_extra=FAST)
    assert code == 127 and "could not start approvald" in err
    assert world.approvald_starts() == 0 and world.gateway_starts() == 0


# --- The store's pin (the home is the agent's: after the check, approvald sees only the pin) ------------------------

def test_the_store_is_pinned_by_its_descriptor_and_approvald_sees_only_the_pin(world):
    world.provision()
    world.start(env_extra=FAST)
    world.wait_event("gateway start")
    end_running(world)
    mounts = world.mounts()
    assert mounts[0] == f"unmount {world.pin} none"  # an earlier pin looked for first
    assert re.fullmatch(rf"bind /proc/self/fd/\d+ {re.escape(str(world.pin))}", mounts[1])  # the descriptor, no path
    seen = json.loads((world.stubs / "approvald.json").read_text())
    assert seen["cwd"].endswith("/run/av-approvald-store") and seen["cwd_ino"] == os.stat(world.store).st_ino
    assert str(world.store) not in world.err()


def test_a_store_swapped_between_the_check_and_the_pin_is_refused_with_78(world):
    """Stands for a pin that is not the directory that was judged: the verify through the pin (device and inode)
    catches it, the pin is detached again, and nothing starts. (A real bind by descriptor would take the judged
    directory whatever the path then holds; this checks that the supervisor would notice if it did not.)"""
    world.provision()
    world.pin_mode = "swap"
    code, _out, err = world.run(env_extra=FAST)
    assert code == 78, err
    assert "av-box: refuse reason=store-pin" in err and "hold reason" not in err
    assert world.approvald_starts() == 0 and world.gateway_starts() == 0 and not world.socket_dir.exists()
    assert [m.split()[0] for m in world.mounts()] == ["unmount", "bind", "unmount"]
    assert world.mounts()[-1] == f"unmount {world.pin}"


def test_a_mount_failure_is_refused_with_78_and_starts_nothing(world):
    world.provision()
    world.pin_mode = "fail"
    code, _out, err = world.run(env_extra=FAST)
    assert code == 78, err
    assert "av-box: refuse reason=store-pin errno=EPERM" in err.splitlines()
    assert world.approvald_starts() == 0 and world.gateway_starts() == 0 and not world.socket_dir.exists()
    assert [m.split()[0] for m in world.mounts()] == ["unmount", "bind"]  # nothing was mounted, nothing to detach


def test_a_pin_left_from_an_earlier_start_is_detached_first(world):
    world.provision()
    world.pin_mode = "premounted"
    world.start(env_extra=FAST)
    world.wait_event("gateway start")
    end_running(world)
    mounts = world.mounts()
    assert mounts[0] == f"unmount {world.pin}" and mounts[1].startswith("bind /proc/self/fd/")


def test_a_gateway_restart_does_not_pin_again(world):
    world.provision()
    world.start(world.gateway_command("75x2"), env_extra=FAST)
    world.wait_event("gateway start", 3)
    end_running(world)
    assert sum(m.startswith("bind ") for m in world.mounts()) == 1


@pytest.mark.parametrize("way_out", ["a stop", "the gateway's own exit", "approvald not ready (69)",
                                     "the gateway cannot start (127)", "approvald cannot start (127)",
                                     "approvald exits (69)"])
def test_the_pin_is_detached_on_every_way_out(world, tmp_path, way_out):
    world.provision(mode={"approvald not ready (69)": "never", "approvald exits (69)": "exit-after-gateway"}.get(
        way_out, "ready"))
    command = {"the gateway's own exit": world.gateway_command("exit:7"),
               "the gateway cannot start (127)": [str(tmp_path / "no-such-hermes")]}.get(way_out)
    if way_out == "approvald cannot start (127)":
        config = world.config
        world.config = lambda: {**config(), "set": {**config()["set"], "APPROVALD_SHELL": str(tmp_path / "no-sh")}}
    env = {**FAST, "AV_BOX_APPROVALD_READY_S": "0.6"}
    if way_out == "a stop":
        world.start(env_extra=env)
        world.wait_event("gateway start")
        code, _out, err = end_running(world)
    else:
        code, _out, err = world.run(command, env_extra=env)
    assert code == {"a stop": 143, "the gateway's own exit": 7, "approvald not ready (69)": 69,
                    "approvald exits (69)": 69}.get(way_out, 127), err
    mounts = world.mounts()
    assert mounts[-1] == f"unmount {world.pin}" and sum(m == f"unmount {world.pin}" for m in mounts) == 1
    assert world.store.is_dir() and world.env_file.exists()  # (the fake detach puts the store back)


def test_pin_store_checks_the_pin_through_a_descriptor(tmp_path, monkeypatch):
    """Unit: a bind that left the pin an empty folder (not the store) is refused, and detached again."""
    w = bw.World(tmp_path).provision()
    sup = load_supervisor(w, monkeypatch)
    calls = []
    monkeypatch.setattr(sup, "bind_mount", lambda src, dst: calls.append(("bind", dst)))

    def unmount(path):
        calls.append(("unmount", path))
        raise OSError(22, "Invalid argument")

    monkeypatch.setattr(sup, "unmount", unmount)
    word, store = sup._ready(str(w.home))
    assert word is None and store is not None
    try:
        with pytest.raises(sup.StorePinError):
            sup.pin_store(store)
    finally:
        os.close(store)
    assert calls == [("unmount", str(w.pin)), ("bind", str(w.pin)), ("unmount", str(w.pin))]
    st = os.lstat(w.pin)
    assert stat.S_ISDIR(st.st_mode) and stat.S_IMODE(st.st_mode) == 0o755 and os.listdir(w.pin) == []


def test_the_mount_calls_name_no_program_and_use_libc():
    src = SUPERVISOR.read_text()
    body = src[src.index("def bind_mount"):src.index("def _open_pin")]
    assert "subprocess" not in body and "mount(8)" in body and "MS_BIND" in body and "MNT_DETACH" in body


# --- C. while both run ------------------------------------------------------------------------------------------------

def test_exit_75_restarts_only_the_gateway_and_approvald_keeps_its_pid(world):
    world.provision()
    world.start(world.gateway_command("75x2"), env_extra=FAST)
    world.wait_event("gateway start", 3)
    pid = (world.stubs / "approvald.pid").read_text()
    time.sleep(0.3)
    assert world.gateway_starts() == 3 and world.approvald_starts() == 1
    assert (world.stubs / "approvald.pid").read_text() == pid and world.proc.poll() is None
    code, _out, err = end_running(world)
    assert code == 128 + signal.SIGTERM and err.count("av-box:") == 0


def test_the_sixth_restart_inside_the_window_exits_69(world):
    world.provision()
    code, _out, err = world.run(world.gateway_command("75"), env_extra=FAST)
    assert code == 69, err
    assert "av-box: gateway restart limit" in err
    assert world.gateway_starts() == 6  # the first start and five restarts
    assert world.approvald_starts() == 1 and any(t.startswith("approvald got SIGTERM") for t in world.texts())


def test_the_restart_window_counts_restarts_only_and_frees_one_once_the_oldest_is_over_600s(monkeypatch):
    sup = load_supervisor()
    window = sup.RestartWindow()
    assert [window.allow(t) for t in [0, 100, 200, 300, 400]] == [True] * 5
    assert not window.allow(599.0) and not window.allow(600.0)  # the oldest is 600 s old, not more
    assert window.allow(600.5)  # the restart at 0 has left the window
    assert not window.allow(650)  # 100..400 and 600.5 remain: five
    assert window.allow(700.5) and not window.allow(700.6)


def test_a_restart_is_allowed_again_once_the_clock_has_moved_past_the_window(world):
    """The supervisor reads the window on CLOCK, which this test steps (no real wait of minutes): five quick
    restarts, then the clock moves 601 s, and the sixth restart is allowed."""
    world.provision()
    world.clock_file = world.root / "clock-step"
    world.start(world.gateway_command("75-step"), env_extra=FAST)
    world.wait_event("gateway start", 6)
    world.clock_file.write_text("601")
    (world.stubs / "go").write_text("go")
    world.wait_event("gateway start", 7)
    time.sleep(0.2)
    assert world.proc.poll() is None and "restart limit" not in world.err()
    code, _out, _err = end_running(world)
    assert code == 128 + signal.SIGTERM and world.gateway_starts() == 7


def test_any_other_gateway_exit_stops_approvald_and_returns_its_code(world):
    world.provision()
    code, _out, err = world.run(world.gateway_command("exit:7"), env_extra=FAST)
    assert code == 7, err
    assert "approvald got SIGTERM gateway=gone" in world.texts()


def test_approvald_and_the_gateway_found_exited_together_is_69_and_no_restart(world):
    world.provision()
    code, _out, err = world.run(world.gateway_command("75-kill-approvald"), env_extra=FAST)
    assert code == 69, err
    assert "av-box: approvald exited" in err and world.gateway_starts() == 1


def test_a_stop_beats_a_restart_and_leaves_no_child(world):
    world.provision()
    code, _out, err = world.run(world.gateway_command("75-stop"), env_extra=FAST)
    assert code == 128 + signal.SIGTERM, err
    assert world.gateway_starts() == 1 and "restart limit" not in err
    assert gone(int((world.stubs / "approvald.pid").read_text()))


def test_a_stop_between_an_exit_75_and_its_restart_starts_nothing(world):
    """The launcher's hook sends the stop exactly between the exit 75 and the restart: nothing starts again, approvald
    is stopped, no child is left, 128 + the signal."""
    world.provision()
    world.stop_at_restart = True
    code, _out, err = world.run(world.gateway_command("75x1"), env_extra=FAST)
    assert code == 128 + signal.SIGTERM, err
    assert world.gateway_starts() == 1 and world.approvald_starts() == 1
    assert any(t.startswith("approvald got SIGTERM") for t in world.texts())
    assert gone(int((world.stubs / "approvald.pid").read_text()))


def test_a_restarted_gateway_that_gets_an_earlier_childs_pid_is_not_read_as_exited(world):
    """Review S1. After an exit 75 the old gateway's pid is forgotten, and a child just started never carries an old
    status: the launcher's hook gives the restarted gateway exactly the state a reused pid would meet. It stays up,
    is not killed, and is stopped by the stop signal like any gateway."""
    world.provision()
    world.reuse_pid = True
    world.start(world.gateway_command("75x1"), env_extra=FAST)
    world.wait_event("gateway start", 2)
    time.sleep(0.5)
    assert json.loads((world.stubs / "reuse.json").read_text()) == {"old_in_exited": False, "old_in_ours": False}
    second = int((world.stubs / "gateway.pid").read_text())
    assert world.proc.poll() is None and world.gateway_starts() == 2
    assert not bw.gone(second, 0.2)  # the live gateway was not killed
    assert world.err().count("ended with 75") == 1
    code, _out, err = end_running(world)
    assert code == 128 + signal.SIGTERM, err
    assert "gateway got SIGTERM" in world.texts()


def test_events_drop_a_stale_status_when_a_pid_is_tracked_or_forgotten():
    sup = load_supervisor()
    events = sup.Events()
    try:
        events.ours.add(4242)
        events.exited[4242] = 75 << 8  # left by an earlier child with that pid
        events.track(type("Child", (), {"pid": 4242})())
        assert 4242 not in events.exited and 4242 in events.ours
        events.exited[4242] = 0
        events.forget(4242)
        assert 4242 not in events.exited and 4242 not in events.ours
    finally:
        os.close(events._r)
        os.close(events._w)


@pytest.mark.parametrize("mode", ["grand-exit:7", "grand-75x1"])
def test_a_process_the_gateway_started_is_killed_once_the_gateway_exits_by_itself(world, mode):
    """Review S2. The gateway's process group is killed after any exit of its own: an exit that ends the box (7) and
    an exit 75 before the restart. The descendant ignores SIGTERM, so only the group kill ends it."""
    world.provision()
    world.start(world.gateway_command(mode), env_extra=FAST)
    if mode == "grand-exit:7":
        code, _out, err = world.finish()
        assert code == 7, err
    else:
        world.wait_event("gateway start", 2)
    world.wait_until(lambda: (world.stubs / "grandchild.pid").exists(), "the gateway's descendant")
    assert bw.gone(int((world.stubs / "grandchild.pid").read_text()))
    if mode == "grand-75x1":
        assert world.proc.poll() is None  # the restarted gateway runs on
        end_running(world)


@pytest.mark.parametrize("who", ["the gateway's user", "approvald"])
def test_the_uid_drop_gives_the_user_its_own_uid_gid_and_supplementary_groups(monkeypatch, who):
    """Review S3. As root, drop_to returns exactly the Popen keys user, group and extra_groups, the groups being the
    user's own (getgrouplist), never root's: Popen then calls setgroups with them before the uid switch."""
    sup = load_supervisor()
    name, uid, gid = ("av-drop-hermes", 10000, 10000) if who == "the gateway's user" else (sup.APPROVALD_USER, 10001, 10001)
    monkeypatch.setattr(sup.pwd, "getpwnam", lambda n: pwd.struct_passwd((n, "x", uid, gid, "", "/nonexistent", "/bin/sh")))
    monkeypatch.setattr(sup.os, "geteuid", lambda: 0)
    asked = []

    def getgrouplist(user, group):
        asked.append((user, group))
        return [group, 4321, 5432]

    monkeypatch.setattr(sup.os, "getgrouplist", getgrouplist)
    monkeypatch.setattr(sup.os, "getgroups", lambda: [0, 1, 2])  # root's own groups: never passed on
    ids, entry = sup.drop_to(name) if who == "the gateway's user" else sup.drop_to(sup.APPROVALD_USER, "approvald")
    assert ids == {"user": uid, "group": gid, "extra_groups": [gid, 4321, 5432]}
    assert asked == [(name, gid)] and entry.pw_uid == uid


# --- D. the stop -------------------------------------------------------------------------------------------------------

def gone(pid):
    return bw.gone(pid)


@pytest.mark.parametrize("sig", [signal.SIGINT, signal.SIGTERM])
def test_the_stop_goes_to_the_gateway_first_and_to_approvald_only_once_the_gateway_is_gone(world, sig):
    world.provision()
    world.start(world.gateway_command("slow"), env_extra=FAST)
    world.wait_event("gateway start")
    code, _out, err = end_running(world, sig)
    assert code == 128 + sig, err
    texts = world.texts()
    got = texts.index(f"gateway got {sig.name}")
    assert texts.index("gateway exiting") > got
    assert texts.index("approvald got SIGTERM gateway=gone") > texts.index("gateway exiting")


def test_both_children_deaf_each_is_killed_after_its_own_grace_in_order(world):
    world.provision(mode="deaf")
    world.start(world.gateway_command("deaf"), env_extra=FAST)
    world.wait_event("gateway start")
    world.wait_until(lambda: (world.stubs / "grandchild.pid").exists(), "the gateway's descendant")
    gateway_pid = int((world.stubs / "gateway.pid").read_text())
    grand_pid = int((world.stubs / "grandchild.pid").read_text())
    approvald_pid = int((world.stubs / "approvald.pid").read_text())
    t0 = time.monotonic()
    code, _out, err = end_running(world)
    took = time.monotonic() - t0
    assert code == 128 + signal.SIGTERM, err
    assert took < 0.5 + 0.4 + 2.0
    gateway_got, approvald_got = world.time_of("gateway got SIGTERM"), world.time_of("approvald got SIGTERM")
    assert approvald_got - gateway_got >= 0.45  # approvald only after the gateway's grace and the kill
    assert "approvald got SIGTERM gateway=gone" in world.texts()
    assert gone(gateway_pid) and gone(grand_pid) and gone(approvald_pid)


def test_a_second_stop_signal_during_the_stop_changes_nothing(world):
    world.provision()
    world.start(world.gateway_command("slow"), env_extra=FAST)
    world.wait_event("gateway start")
    world.signal(signal.SIGINT)
    world.wait_event("gateway got SIGINT")
    world.signal(signal.SIGTERM)
    world.signal(signal.SIGUSR1)  # nor does a SIGUSR1 during a stop start anything
    code, _out, err = world.finish()
    assert code == 128 + signal.SIGINT, err
    assert [t for t in world.texts() if t.startswith("gateway got")] == ["gateway got SIGINT"]
    assert world.approvald_starts() == 1 and world.gateway_starts() == 1


def test_a_stop_during_the_readiness_wait_stops_approvald_and_starts_nothing(world):
    world.provision(mode="never")
    world.start(env_extra=FAST)
    world.wait_event("approvald start")
    t0 = time.monotonic()
    world.signal(signal.SIGTERM)
    code, _out, err = world.finish()
    assert code == 128 + signal.SIGTERM, err
    assert time.monotonic() - t0 < 3.0 and world.gateway_starts() == 0
    assert any(t.startswith("approvald got SIGTERM") for t in world.texts())
    assert gone(int((world.stubs / "approvald.pid").read_text()))


# --- F. what it never does -------------------------------------------------------------------------------------------

def test_the_supervisor_imports_no_network_code_and_runs_nothing_as_root_by_path_lookup():
    src = SUPERVISOR.read_text()
    assert not re.search(r"^\s*(import|from)\s+(socketserver|http|urllib|asyncio|ssl)\b", src, re.M)
    # socket (v3 O1b) only for the Fly proxy's one unix-domain listener, which the supervisor makes for that child:
    # no other socket, no network family, no outgoing connection.
    assert re.findall(r"socket\.socket\([^)]*\)", src) == ["socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)"]
    assert "AF_INET" not in src and ".connect(" not in src and "SOCK_DGRAM" not in src
    # Every use of the module, by name: the class and the two constants, nothing else (no create_connection,
    # create_server, socketpair, fromfd), and no `from socket import`.
    assert set(re.findall(r"\bsocket\.(\w+)", src)) == {"socket", "AF_UNIX", "SOCK_STREAM"}
    assert not re.search(r"^\s*from\s+socket\b", src, re.M) and len(re.findall(r"^import socket$", src, re.M)) == 1
    sup = load_supervisor()
    assert sup.APPROVALD_SHELL == "/bin/sh" and os.path.isabs(sup.APPROVALD_BIN)
