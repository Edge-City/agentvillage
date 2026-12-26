"""v3 O1b: the supervisor's side of the Fly proxy: the setup before HOLD, the third child, the way out.

Run in the stand-in box of box_world.py, not as root. The setup runs only as root, so a test that wants it turns it on
(World.fly_on: the stand-in says it is root) and makes Fly's socket itself (box_world.FakeFly at World.fly_api). The two
mounts are replaced as the store pin's is: a bind of a socket file over a path moves what was there aside and
hard-links the source in its place (the same inode, so a connect reaches the same socket), and the detach puts it
back; every call goes to mounts.log. The proxy child is a stub that records how it was started, then runs the real
fly_proxy.py. Unix socket paths must stay short, so each box is made under a short temp prefix, not tmp_path.
"""
import importlib.util
import json
import os
import re
import shutil
import signal
import stat
import subprocess
import time
from pathlib import Path

import pytest

pytestmark = pytest.mark.skipif(os.geteuid() == 0, reason="written for an unprivileged run: the fake users are this uid")

_spec = importlib.util.spec_from_file_location("av_box_world_fly_setup", Path(__file__).with_name("box_world.py"))
bw = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(bw)

SUPERVISOR = bw.SUPERVISOR
APP, MACHINE = "av-box-test", "e7843d2c0f1a98"
FLY_ENV = {"FLY_APP_NAME": APP, "FLY_MACHINE_ID": MACHINE}
SUSPEND = f"/v1/apps/{APP}/machines/{MACHINE}/suspend".encode()
HERMES = b"POST " + SUSPEND + b" HTTP/1.1\r\nHost: flaps\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
FAST = {"AV_BOX_STOP_GRACE_S": "0.5", "AV_BOX_APPROVALD_STOP_GRACE_S": "0.4", **FLY_ENV}
#: Names a Python child adds to its own environment, or macOS adds to every process (box_world.SHELL_NOISE).
NOISE = {"__CF_USER_TEXT_ENCODING", "LC_CTYPE"}


@pytest.fixture()
def box():
    folder = bw.short_folder()
    w = bw.World(folder)
    w.fakes = []
    yield w
    w.cleanup()
    for fake in w.fakes:
        fake.close()
    shutil.rmtree(folder, ignore_errors=True)


def on_fly(w, provision="ready", **fly):
    """A provisioned stand-in box on Fly: the setup on, Fly's socket faked at fly_api. The fake."""
    if provision:
        w.provision(provision)
    w.fly_on(**fly)
    fake = bw.FakeFly(w.fly_api)
    w.fakes.append(fake)
    return fake


def av_lines(err):
    return [line for line in err.splitlines() if line.startswith("av-box:")]


def started_lines(w):
    """The mount calls a setup that succeeded makes, in order."""
    return [f"unmount {w.fly_real} none", f"bind {w.fly_api} {w.fly_real}", f"bind {w.fly_proxy_sock} {w.fly_api}"]


def way_out_lines(w):
    return [f"unmount {w.fly_api}", f"unmount {w.fly_real}"]


def load_supervisor(w=None, monkeypatch=None):
    spec = importlib.util.spec_from_file_location("av_test_box_supervisor_fly", SUPERVISOR)
    sup = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(sup)
    if w is not None:
        for name, value in w.config()["set"].items():
            setattr(sup, name, Path(value) if name == "COMMUNITY_FILE" else value)
    return sup


# --- on Fly: the setup, then the box as before ----------------------------------------------------------------------

def test_on_fly_the_proxy_is_set_up_before_the_children_and_one_suspend_passes(box):
    fake = on_fly(box)
    box.start(env_extra=FAST)
    box.wait_event("gateway start")
    err = box.err()
    assert av_lines(err) == ["av-box: fly-proxy state=started"]
    assert box.fly_lines() == started_lines(box)
    assert box.mounts().index(started_lines(box)[-1]) < next(i for i, m in enumerate(box.mounts()) if str(box.pin) in m)
    # The three paths: the folder root's (here: this uid's) and 0700; Fly's socket behind it; the proxy's over /.fly/api.
    folder = os.lstat(box.fly_dir)
    assert stat.S_ISDIR(folder.st_mode) and stat.S_IMODE(folder.st_mode) == 0o700 and folder.st_uid == os.getuid()
    assert os.lstat(box.fly_real).st_ino == fake.ino and stat.S_ISSOCK(os.lstat(box.fly_real).st_mode)
    api, proxy_sock = os.lstat(box.fly_api), os.lstat(box.fly_proxy_sock)
    assert stat.S_ISSOCK(api.st_mode) and api.st_ino == proxy_sock.st_ino != fake.ino
    assert stat.S_IMODE(api.st_mode) == 0o660 and api.st_gid == os.getgid()  # the gateway user's group (the stand-in's)
    # As Hermes would: the one suspend reaches Fly's socket as the proxy's own bytes; anything else does not.
    assert bw.ask(box.fly_api, HERMES) == bw.FLY_OK and fake.got == [HERMES]
    assert bw.ask(box.fly_api, b"GET " + SUSPEND + b" HTTP/1.1\r\n\r\n").startswith(b"HTTP/1.1 403 ")
    assert fake.got == [HERMES]
    proxy = box.fly_proxy_pids()[0]
    code, _out, err = (box.signal(signal.SIGTERM), box.finish())[1]
    assert code == 128 + signal.SIGTERM, err
    assert av_lines(err) == ["av-box: fly-proxy state=started", "av-box: fly-proxy forwarded status=200",
                             "av-box: fly-proxy refused method=GET path=suspend-other"]  # no "exited": its own kill
    assert box.fly_lines() == started_lines(box) + way_out_lines(box)
    assert bw.gone(proxy) and os.lstat(box.fly_api).st_ino == fake.ino  # Fly's socket back as it was


def test_the_setup_runs_before_hold_and_a_stop_in_hold_takes_it_down(box):
    fake = on_fly(box)
    box.installed_ref.unlink()
    box.start(env_extra=FAST)
    box.wait_err("av-box: hold reason=install-ref-missing")
    assert av_lines(box.err()) == ["av-box: fly-proxy state=started", "av-box: hold reason=install-ref-missing"]
    assert bw.ask(box.fly_api, HERMES) == bw.FLY_OK  # the box can sleep while it waits
    proxy = box.fly_proxy_pids()[0]
    box.signal(signal.SIGTERM)
    code, _out, err = box.finish()
    assert code == 128 + signal.SIGTERM, err
    assert box.fly_lines() == started_lines(box) + way_out_lines(box)
    assert bw.gone(proxy) and fake.got == [HERMES] and box.approvald_starts() == 0


def test_a_folder_and_a_mount_left_from_an_earlier_start_are_cleared_first(box):
    on_fly(box, premounted=[box.fly_real])
    box.fly_dir.mkdir(mode=0o700)
    (box.fly_dir / "real.sock.under").write_text("")  # what the earlier mount hid
    (box.fly_dir / "real.sock").write_text("an earlier mount")
    (box.fly_dir / "proxy.sock").write_text("an earlier proxy socket")
    box.start(env_extra=FAST)
    box.wait_event("gateway start")
    assert box.fly_lines()[:3] == [f"unmount {box.fly_real}", f"bind {box.fly_api} {box.fly_real}",
                                   f"bind {box.fly_proxy_sock} {box.fly_api}"]
    assert av_lines(box.err()) == ["av-box: fly-proxy state=started"]
    assert sorted(os.listdir(box.fly_dir)) == ["proxy.sock", "real.sock", "real.sock.under"]  # all made fresh
    assert bw.ask(box.fly_api, HERMES) == bw.FLY_OK
    box.signal(signal.SIGTERM)
    assert box.finish()[0] == 128 + signal.SIGTERM


@pytest.mark.parametrize("how", ["no FLY_APP_NAME", "no FLY_MACHINE_ID", "an empty FLY_APP_NAME", "no socket at /.fly/api"])
def test_off_fly_nothing_is_made_and_no_line_is_written(box, how):
    on_fly(box)
    env = dict(FAST)
    if how == "no FLY_APP_NAME":
        del env["FLY_APP_NAME"]
    elif how == "no FLY_MACHINE_ID":
        del env["FLY_MACHINE_ID"]
    elif how == "an empty FLY_APP_NAME":
        env["FLY_APP_NAME"] = ""
    else:
        box.fakes.pop().close()
        box.fly_api.unlink()
    box.start(env_extra=env)
    box.wait_event("gateway start")
    code, _out, err = (box.signal(signal.SIGTERM), box.finish())[1]
    assert code == 128 + signal.SIGTERM, err
    assert "fly" not in err and box.fly_lines() == [] and not box.fly_dir.exists()
    assert box.fly_proxy_pids() == []


def test_not_root_there_is_no_setup_even_on_fly(box):
    """The setup is root's alone: with the stand-in not saying it is root, the Fly names and socket change nothing."""
    box.provision()
    (box.root / ".fly").mkdir(mode=0o755)
    box.fakes.append(bw.FakeFly(box.fly_api))
    box.start(env_extra=FAST)
    box.wait_event("gateway start")
    code, _out, err = (box.signal(signal.SIGTERM), box.finish())[1]
    assert code == 128 + signal.SIGTERM and "fly" not in err and not box.fly_dir.exists()
    assert box.mounts() and box.fly_lines() == []


# --- a setup that fails: undone in reverse, one line, and the box starts all the same --------------------------------

FAILS = [
    # (case, step, errno name, the Fly mount calls, in order, after the step 3 look)
    ("a misshapen app name", 2, "none", []),
    ("a link at /.fly/api", 2, "none", []),
    ("a plain file at /.fly/api", 2, "none", []),
    ("/.fly writable by its group", 2, "none", []),
    ("a link at /run/av-fly", 3, "none", None),
    ("an old mount that will not detach", 3, "EBUSY", None),
    ("the bind of Fly's socket refused", 4, "EPERM", ["bind api real"]),
    ("the mount is not the socket checked", 4, "none", ["bind api real", "unmount real"]),
    ("the proxy's socket cannot be made", 5, "EADDRINUSE", ["bind api real", "unmount real"]),
    ("the bind over /.fly/api refused", 6, "EPERM", ["bind api real", "bind proxy api", "unmount real"]),
    ("/.fly/api is not the proxy's socket", 6, "none",
     ["bind api real", "bind proxy api", "unmount api", "unmount real"]),
    ("the proxy cannot be started", 7, "ENOENT",
     ["bind api real", "bind proxy api", "unmount api", "unmount real"]),
]
WORDS = {2: "fly-socket", 3: "folder", 4: "mount-real", 5: "proxy-socket", 6: "mount-api", 7: "proxy-child"}


def _fail(w, case):
    """Turn the Fly proxy on in `w`, broken as `case` says. The env to run with."""
    env = dict(FAST)
    fly = {}
    if case == "an old mount that will not detach":
        fly = {"fail": {f"unmount {w.fly_real}": "EBUSY"}, "premounted": [w.fly_real]}
    elif case == "the bind of Fly's socket refused":
        fly = {"fail": {f"bind {w.fly_real}": "EPERM"}}
    elif case == "the mount is not the socket checked":
        fly = {"decoy": w.fly_real}
    elif case == "the proxy's socket cannot be made":
        fly = {"raise_in": ["make_proxy_socket"]}
    elif case == "the bind over /.fly/api refused":
        fly = {"fail": {f"bind {w.fly_api}": "EPERM"}}
    elif case == "/.fly/api is not the proxy's socket":
        fly = {"decoy": w.fly_api}
    elif case == "the proxy cannot be started":
        fly = {"python": str(w.root / "no-such-python")}
    fake = on_fly(w, provision=None, **fly)
    if case == "a misshapen app name":
        env["FLY_APP_NAME"] = "Bad_App"
    elif case == "a link at /.fly/api":
        os.rename(w.fly_api, w.root / ".fly" / "real-api")
        w.fly_api.symlink_to(w.root / ".fly" / "real-api")
    elif case == "a plain file at /.fly/api":
        w.fakes.pop().close()
        w.fly_api.unlink()
        w.fly_api.write_text("not a socket")
    elif case == "/.fly writable by its group":
        os.chmod(w.root / ".fly", 0o775)
    elif case == "a link at /run/av-fly":
        (w.root / "elsewhere").mkdir()
        w.fly_dir.symlink_to(w.root / "elsewhere")
    return env, fake


def _expand(w, calls):
    names = {"api": str(w.fly_api), "real": str(w.fly_real), "proxy": str(w.fly_proxy_sock)}
    out = []
    for call in calls:
        verb, *paths = call.split()
        out.append(" ".join([verb, *(names[p] for p in paths)]))
    return out


@pytest.mark.parametrize("case, step, err_name, calls", FAILS, ids=[f[0] for f in FAILS])
def test_a_failed_setup_is_undone_in_reverse_and_the_box_starts_all_the_same(box, case, step, err_name, calls):
    box.provision()
    env, fake = _fail(box, case)
    before = os.lstat(box.fly_api).st_ino if os.path.lexists(box.fly_api) else None
    box.start(env_extra=env)
    box.wait_event("gateway start")  # the box reaches the start
    err = box.err()
    assert av_lines(err) == ["av-box: fly-proxy state=failed"]
    assert [line for line in err.splitlines() if "fly-proxy setup failed" in line] == [
        f"[supervisor] fly-proxy setup failed at step {step} ({WORDS[step]}): errno={err_name}"]
    fly = box.fly_lines()
    if calls is None:  # step 3: nothing mounted, nothing to detach
        assert all(m.startswith("unmount ") and m.split()[1] == str(box.fly_real) for m in fly)
    elif step == 2:
        assert fly == []
    else:
        assert fly == [f"unmount {box.fly_real} none", *_expand(box, calls)]
    if step >= 4:
        assert not os.path.lexists(box.fly_dir)  # the folder made at step 3 is removed again
    if case == "a link at /run/av-fly":
        assert os.listdir(box.root / "elsewhere") == [] and box.fly_dir.is_symlink()  # refused, not followed
    if before is not None:
        assert os.lstat(box.fly_api).st_ino == before  # /.fly/api as it was
    assert box.fly_proxy_pids() == [] and (fake is None or fake.got == [])
    mounts = len(box.mounts())
    code, _out, err = (box.signal(signal.SIGTERM), box.finish())[1]
    assert code == 128 + signal.SIGTERM, err
    assert box.fly_lines() == fly and len(box.mounts()) == mounts + 1  # the way out: only the pin's detach


def test_a_failed_setup_still_reaches_hold(box):
    box.provision()
    env, _fake = _fail(box, "the bind over /.fly/api refused")
    box.installed_ref.unlink()
    box.start(env_extra=env)
    box.wait_err("av-box: hold reason=install-ref-missing")
    assert av_lines(box.err()) == ["av-box: fly-proxy state=failed", "av-box: hold reason=install-ref-missing"]
    box.signal(signal.SIGTERM)
    assert box.finish()[0] == 128 + signal.SIGTERM


def test_setup_fly_proxy_never_raises(tmp_path, monkeypatch, capsys):
    """Unit: whatever a step raises (here a RuntimeError, a stand-in for a bug), the setup is undone, `state=failed` is
    written, and the setup returns None for the box to start."""
    w = bw.World(tmp_path).fly_on()
    sup = load_supervisor(w, monkeypatch)
    monkeypatch.setattr(sup, "on_fly", lambda env: True)

    def boom(events, fly, gid):
        fly.step = 5
        raise RuntimeError("a bug")

    monkeypatch.setattr(sup, "_fly_steps", boom)
    assert sup.setup_fly_proxy(sup.Events(), FLY_ENV, os.getgid()) is None
    err = capsys.readouterr().err
    assert "av-box: fly-proxy state=failed" in err.splitlines()
    assert "fly-proxy setup failed at step 5 (proxy-socket): errno=none" in err


# --- the third child --------------------------------------------------------------------------------------------------

def test_the_proxy_child_gets_exactly_three_names_and_its_socket_as_descriptor_3(box):
    on_fly(box)
    box.start(env_extra={**FAST, "FLY_API_TOKEN": "x", "OPENROUTER_API_KEY": "x", "TZ": "UTC"})
    box.wait_event("gateway start")
    box.wait_until(lambda: (box.stubs / "fly-proxy.json").exists(), "the proxy's record")
    seen = json.loads((box.stubs / "fly-proxy.json").read_text())
    assert set(seen["names"]) - NOISE == {"FLY_APP_NAME", "FLY_MACHINE_ID", "PATH"}
    assert seen["fd3_socket"] and seen["fd3_name"] == str(box.fly_proxy_sock)
    assert {0, 1, 2, 3} <= set(seen["fds"]) and len(set(seen["fds"]) - {0, 1, 2, 3}) <= 1  # listdir's own, at most
    assert seen["stdin_null"] and seen["isolated"] == 1 and "-I" in seen["orig_argv"]
    assert seen["pid"] == seen["pgid"] == seen["sid"]  # its own session
    assert seen["cwd"] == "/" and seen["uid"] == os.getuid()  # the supervisor's own user: root in the image
    box.signal(signal.SIGTERM)
    assert box.finish()[0] == 128 + signal.SIGTERM


@pytest.mark.parametrize("hold", [False, True], ids=["running", "in HOLD"])
def test_after_the_start_the_supervisor_holds_no_descriptor_of_the_listening_socket(box, hold):
    """Spec v2, step 7: once the child holds it, the supervisor closes its own copy, so the child's descriptor 3 is
    the only one (the launcher lists every descriptor the supervisor holds on the proxy's socket after the setup)."""
    on_fly(box)
    if hold:
        box.installed_ref.unlink()
    box.start(env_extra=FAST)
    box.wait_err("av-box: hold reason=install-ref-missing" if hold else "av-box: fly-proxy state=started")
    box.wait_until(lambda: (box.stubs / "fly-held.json").exists(), "the descriptor count")
    assert json.loads((box.stubs / "fly-held.json").read_text()) == []
    assert bw.ask(box.fly_api, HERMES) == bw.FLY_OK  # and the child's own copy serves
    box.signal(signal.SIGTERM)
    assert box.finish()[0] == 128 + signal.SIGTERM


def test_a_proxy_that_cannot_start_leaves_no_descriptor_of_the_socket_either(box):
    box.provision()
    _fail(box, "the proxy cannot be started")
    box.start(env_extra=FAST)
    box.wait_event("gateway start")
    assert json.loads((box.stubs / "fly-held.json").read_text()) == []  # closed in the undo
    box.signal(signal.SIGTERM)
    assert box.finish()[0] == 128 + signal.SIGTERM


def test_the_proxy_childs_argv_environment_and_session_are_exactly_as_specified(tmp_path, monkeypatch):
    w = bw.World(tmp_path)
    sup = load_supervisor(w, monkeypatch)
    seen = {}

    def popen(argv, **kwargs):
        seen["argv"], seen["kwargs"] = argv, kwargs
        return "child"

    monkeypatch.setattr(sup.subprocess, "Popen", popen)
    monkeypatch.setenv("FLY_API_TOKEN", "x")
    listener = sup.socket.socket(sup.socket.AF_UNIX, sup.socket.SOCK_STREAM)
    try:
        assert sup.start_fly_proxy(listener, APP, MACHINE) == "child"
    finally:
        listener.close()
    assert seen["argv"] == ["/usr/bin/python3", "-I", "/opt/av-box/fly_proxy.py"]
    kwargs = dict(seen["kwargs"])
    assert callable(kwargs.pop("preexec_fn")) and 3 in kwargs.pop("pass_fds")
    assert kwargs == {"env": {"FLY_APP_NAME": APP, "FLY_MACHINE_ID": MACHINE, "PATH": "/usr/bin:/bin"}, "cwd": "/",
                      "stdin": subprocess.DEVNULL, "start_new_session": True}  # no user: root's, as the supervisor


@pytest.mark.parametrize("how", ["killed", "exits by itself"])
def test_the_proxy_exiting_while_the_box_runs_is_one_line_and_nothing_else(box, how):
    fake = on_fly(box)
    box.start(env_extra=FAST)
    box.wait_event("gateway start")
    box.wait_until(lambda: box.fly_proxy_pids(), "the proxy's start")
    proxy = box.fly_proxy_pids()[0]
    approvald, gateway = (box.stubs / "approvald.pid").read_text(), (box.stubs / "gateway.pid").read_text()
    os.kill(proxy, signal.SIGKILL if how == "killed" else signal.SIGTERM)
    box.wait_err("av-box: fly-proxy exited")
    time.sleep(0.5)
    assert box.proc.poll() is None  # never a reason to exit
    assert box.err().count("av-box: fly-proxy exited") == 1
    assert box.fly_proxy_pids() == [proxy]  # not restarted
    assert box.approvald_starts() == 1 and box.gateway_starts() == 1
    assert (box.stubs / "approvald.pid").read_text() == approvald and (box.stubs / "gateway.pid").read_text() == gateway
    assert not bw.gone(int(approvald), 0.1) and not bw.gone(int(gateway), 0.1)
    assert "approvald got" not in " ".join(box.texts()) and "gateway got" not in " ".join(box.texts())
    t0 = time.monotonic()
    with pytest.raises(ConnectionRefusedError):  # Hermes's suspend fails closed: refused at once, not queued
        bw.ask(box.fly_api, HERMES)
    assert time.monotonic() - t0 < 0.5 and fake.got == []
    code, _out, err = (box.signal(signal.SIGTERM), box.finish())[1]
    assert code == 128 + signal.SIGTERM, err
    assert err.count("av-box: fly-proxy exited") == 1
    assert box.fly_lines() == started_lines(box) + way_out_lines(box)


def test_the_proxy_exiting_in_hold_is_one_line_and_hold_goes_on(box):
    on_fly(box)
    box.installed_ref.unlink()
    box.start(env_extra=FAST)
    box.wait_err("av-box: hold reason=install-ref-missing")
    os.kill(box.fly_proxy_pids()[0], signal.SIGKILL)
    box.wait_err("av-box: fly-proxy exited")
    time.sleep(0.3)
    assert box.proc.poll() is None and box.fly_proxy_pids() and len(box.fly_proxy_pids()) == 1
    box.write_installed_ref()
    box.signal(signal.SIGUSR1)
    box.wait_event("gateway start")
    code, _out, err = (box.signal(signal.SIGTERM), box.finish())[1]
    assert code == 128 + signal.SIGTERM, err
    assert av_lines(err) == ["av-box: fly-proxy state=started", "av-box: hold reason=install-ref-missing",
                             "av-box: fly-proxy exited"]


# --- every way out ----------------------------------------------------------------------------------------------------

WAYS = {"a stop": 143, "a stop in HOLD": 143, "the gateway's own exit": 7, "approvald not ready (69)": 69,
        "the gateway cannot start (127)": 127, "approvald cannot start (127)": 127, "approvald exits (69)": 69,
        "the gateway restart limit (69)": 69, "a refusal in HOLD (78)": 78, "the store's pin (78)": 78,
        "a bad run folder (78)": 78}


@pytest.mark.parametrize("way_out", list(WAYS))
def test_every_way_out_kills_the_proxy_and_detaches_both_mounts_in_order(box, way_out):
    """The exit codes of the stand-in box are the B2 table's; on each way out the proxy's group is killed and reaped,
    then /.fly/api is detached, then real.sock, after approvald has stopped (after the pin's own detach)."""
    fake = on_fly(box, provision={"approvald not ready (69)": "never", "approvald exits (69)": "exit-after-gateway"}.get(
        way_out, "ready"))
    command = {"the gateway's own exit": box.gateway_command("exit:7"),
               "the gateway cannot start (127)": [str(box.root / "no-such-hermes")],
               "the gateway restart limit (69)": box.gateway_command("75")}.get(way_out)
    config = box.config
    if way_out == "approvald cannot start (127)":
        box.config = lambda: {**config(), "set": {**config()["set"], "APPROVALD_SHELL": str(box.root / "no-sh")}}
    elif way_out == "the store's pin (78)":
        box.pin_mode = "fail"
    elif way_out == "a bad run folder (78)":
        box.socket_dir.symlink_to(box.root / "opt")
    elif way_out == "a refusal in HOLD (78)":
        box.installed_ref.unlink()
    elif way_out == "a stop in HOLD":
        box.installed_ref.unlink()
    env = {**FAST, "AV_BOX_APPROVALD_READY_S": "0.6"}
    box.start(command, env_extra=env)
    if way_out == "a stop":
        box.wait_event("gateway start")
        box.signal(signal.SIGTERM)
    elif way_out == "a stop in HOLD":
        box.wait_err("av-box: hold reason=install-ref-missing")
        box.signal(signal.SIGTERM)
    elif way_out == "a refusal in HOLD (78)":
        box.wait_err("av-box: hold reason=install-ref-missing")
        box.image_ref.unlink()  # the next ready check refuses (78): an image without its ref
        box.write_installed_ref()
        box.signal(signal.SIGUSR1)
    code, _out, err = box.finish()
    assert code == WAYS[way_out], err
    assert len(box.fly_proxy_pids()) == 1 and bw.gone(box.fly_proxy_pids()[0])
    assert "av-box: fly-proxy exited" not in err
    mounts = box.mounts()
    assert box.fly_lines() == started_lines(box) + way_out_lines(box)
    assert mounts[-2:] == way_out_lines(box)  # the last calls of all
    if box.pin_mode != "fail" and any(m.startswith("bind /proc/self/fd/") for m in mounts):
        assert mounts[-3] == f"unmount {box.pin}"  # pinned: the pin is detached first, approvald stopped by then
    assert os.lstat(box.fly_api).st_ino == fake.ino and stat.S_ISSOCK(os.lstat(box.fly_api).st_mode)


def test_the_way_out_adds_no_time_to_the_stop(box):
    """The proxy holds no state: SIGKILL, no grace. The stop with deaf children takes what B2's does."""
    on_fly(box, provision="deaf")
    box.start(box.gateway_command("deaf"), env_extra=FAST)
    box.wait_event("gateway start")
    box.wait_until(lambda: (box.stubs / "grandchild.pid").exists(), "the gateway's descendant")
    t0 = time.monotonic()
    box.signal(signal.SIGTERM)
    code, _out, err = box.finish()
    assert code == 128 + signal.SIGTERM, err
    assert time.monotonic() - t0 < 0.5 + 0.4 + 2.0  # B2's own bound for this stop
    assert box.fly_lines()[-2:] == way_out_lines(box)


def test_a_detach_that_fails_on_the_way_out_is_one_line_and_changes_no_exit_code(box):
    on_fly(box, fail={f"unmount {box.fly_api}": "EBUSY"})
    box.start(box.gateway_command("exit:7"), env_extra=FAST)
    code, _out, err = box.finish()
    assert code == 7, err
    assert f"[supervisor] could not detach {box.fly_api}: EBUSY" in err.splitlines()
    assert box.fly_lines()[-2:] == way_out_lines(box)  # real.sock is still detached after it


# --- the source -------------------------------------------------------------------------------------------------------

def test_the_fly_paths_and_shapes_are_constants_no_env_variable_moves_them(monkeypatch):
    for name in ["FLY_API", "FLY_DIR", "FLY_REAL", "FLY_PROXY_SOCK", "FLY_PROXY_PYTHON", "FLY_PROXY_SCRIPT"]:
        monkeypatch.setenv(name, "/tmp/elsewhere")
    sup = load_supervisor()
    assert (sup.FLY_API, sup.FLY_DIR, sup.FLY_REAL, sup.FLY_PROXY_SOCK) == (
        "/.fly/api", "/run/av-fly", "/run/av-fly/real.sock", "/run/av-fly/proxy.sock")
    assert (sup.FLY_DIR_MODE, sup.FLY_PROXY_MODE, sup.FLY_PROXY_BACKLOG, sup.FLY_PROXY_FD) == (0o700, 0o660, 8, 3)
    assert (sup.FLY_PROXY_PYTHON, sup.FLY_PROXY_SCRIPT) == ("/usr/bin/python3", "/opt/av-box/fly_proxy.py")
    assert sup.FLY_APP_SHAPE.pattern == "[a-z0-9][a-z0-9-]{0,62}" and sup.FLY_MACHINE_SHAPE.pattern == "[a-z0-9]{1,32}"
    src = SUPERVISOR.read_text()
    for const in ["FLY_API", "FLY_DIR", "FLY_REAL", "FLY_PROXY_SOCK", "FLY_PROXY_PYTHON", "FLY_PROXY_SCRIPT",
                  "FLY_PROXY_PATH", "FLY_PROXY_MODE", "FLY_DIR_MODE"]:
        assigned = re.findall(rf"^{const}\s*=.*$", src, re.M)
        assert len(assigned) == 1, const
        assert "environ" not in assigned[0] and "getenv" not in assigned[0] and "read_text" not in assigned[0]


def test_the_setup_is_root_only_and_needs_a_real_user():
    src = SUPERVISOR.read_text()
    assert src.count("setup_fly_proxy(events, os.environ, user.pw_gid) if user is not None and as_root() else None") == 1
    sup = load_supervisor()
    assert sup.as_root() is (os.geteuid() == 0)

