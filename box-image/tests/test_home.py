"""The agent's home: /home/hermes, the user's passwd home, on every host (lead ruling on ov#647 review N1; F-37 run 1c
item 5 found three homes: /root from the container runtime, /opt/data from the base's passwd entry, /home/hermes from
the control plane).

Run directly, not as root. The user the supervisor drops to is faked: `pwd.getpwnam` answers for AV_BOX_USER with this
process's own uid and gid (so no uid switch happens, as when the supervisor runs as the user) and a home in the test's
folder. The hand-over of a root-owned home cannot happen unprivileged, so that one is called directly with another
uid and with `os.fchown` recorded (its `os.fchmod` to 0700 is real); this process stands in for root (in the image the supervisor is root, and a fresh
volume's top is root's). The real chown and chmod are shown by CI's image check, start_home (box-image/README.md, "CI").

The walk that checks the directories above the home starts at the supervisor's WALK_ROOT, "/" in the image. These
tests point it at their own tmp_path (in the launcher, and by load_supervisor), so they pass wherever pytest's temp
folder lives: CI's /tmp is 1777, which the production walk rightly refuses. The production value, the production walk
under a 1777 directory, and the checks on the walk root itself are tested below.

Since B2 the command starts only once approvald is up and the box is ready, so the tests that run main() do it in the
stand-in box of box_world.py (its launcher fakes this user the same way, its home at tmp_path/home/hermes).
"""
import importlib.util
import json
import os
import re
import signal
import stat
import sys
import types
from pathlib import Path

import pytest

pytestmark = pytest.mark.skipif(os.geteuid() == 0, reason="written for an unprivileged run: the fake user is this uid")

BOX = Path(__file__).resolve().parents[1]
SUPERVISOR = BOX / "supervisor.py"
COMMUNITY = {"AV_COMMUNITY_AUDIENCE_ID": "agentvillage/mox2026", "AV_COMMUNITY_SHARE_LABEL": "Mox 2026"}
FAKE_USER = "av-home-test"
#: A uid and gid that are not this process's: the user a root-owned home is handed to.
OTHER_UID, OTHER_GID = os.getuid() + 4242, os.getgid() + 4242

_spec = importlib.util.spec_from_file_location("av_box_world_home", Path(__file__).with_name("box_world.py"))
bw = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(bw)
assert bw.HERMES_NAME == FAKE_USER

#: The child reports what it was given, then marks that it ran.
CHILD = """
import json, os, pathlib, sys
print(json.dumps({"HOME": os.environ.get("HOME"), "HERMES_HOME": os.environ.get("HERMES_HOME"), "cwd": os.getcwd(), "uid": os.getuid(), "names": sorted(os.environ)}))
pathlib.Path(sys.argv[1]).write_text("up")
"""


def load_supervisor(walk_root=None):
    """The supervisor module; its walk starting at `walk_root` (a test's own folder) when given, else at "/"."""
    spec = importlib.util.spec_from_file_location("av_test_box_supervisor_home", SUPERVISOR)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    if walk_root is not None:
        module.WALK_ROOT = str(walk_root)
    return module


def start(tmp_path, host_home="unset", user=FAKE_USER, host_hermes_home="unset"):
    """The supervisor's main() in the stand-in box, with the fake user whose passwd home is tmp_path/home/hermes (or
    no user); the host env's HOME as given. The box is provisioned when its home is already a real directory."""
    world = bw.World(tmp_path, user=bool(user))
    home = world.home
    if not user or (home.is_dir() and not home.is_symlink()):
        world.provision()
    (tmp_path / "child.py").write_text(CHILD)
    extra = {"AV_BOX_USER": user} if user else {}
    if host_home != "unset":
        extra["HOME"] = host_home
    if host_hermes_home != "unset":
        extra["HERMES_HOME"] = host_hermes_home
    world.start([sys.executable, str(tmp_path / "child.py"), str(tmp_path / "ran")], extra)
    return world


def finished(world):
    try:
        code, out, err = world.finish(timeout=30)
    finally:
        world.cleanup()
    done = types.SimpleNamespace(returncode=code, stdout=out, stderr=err)
    report = json.loads(out.splitlines()[0]) if code == 0 and out else None
    return done, report


def run(tmp_path, home, host_home="unset", user=FAKE_USER):
    """The supervisor's main() with the fake user whose passwd home is `home` (always tmp_path/home/hermes, the stand-in
    box's); the host env's HOME as given."""
    if user:
        assert home == tmp_path / "home" / "hermes"
    return finished(start(tmp_path, host_home, user))


def a_home(tmp_path):
    (tmp_path / "home").mkdir(mode=0o755)
    return tmp_path / "home" / "hermes"


@pytest.mark.parametrize("host_home", ["/root", "/opt/data", "unset", ""])
def test_the_childs_home_is_the_users_passwd_home_whatever_the_host_env_says(tmp_path, host_home):
    home = a_home(tmp_path)
    home.mkdir(mode=0o700)
    done, report = run(tmp_path, home, host_home)
    assert done.returncode == 0, done.stderr
    assert report["HOME"] == str(home)
    assert os.path.samefile(report["cwd"], home)  # cwd is the home too (compared by inode: the case of a path may differ)
    assert report["uid"] == os.getuid()


@pytest.mark.parametrize("host_value", ["/opt/data", "/root/.hermes", "unset", "", "own"])
def test_the_childs_hermes_home_is_the_homes_dot_hermes_whatever_the_host_env_says(tmp_path, host_value):
    """F-37 run 1c C24: the pinned base's image config sets HERMES_HOME=/opt/data, off the box's volume; the control
    plane's setEnv writes $HOME/.hermes/.env. The child's HERMES_HOME is under its HOME, always."""
    home = a_home(tmp_path)
    home.mkdir(mode=0o700)
    want = f"{home}/.hermes"
    done, report = finished(start(tmp_path, host_hermes_home=want if host_value == "own" else host_value))
    assert done.returncode == 0, done.stderr
    assert report["HERMES_HOME"] == want == os.path.join(report["HOME"], ".hermes")
    said = "HERMES_HOME: the host env's value is not the home's .hermes and is not used" in done.stderr
    assert said == (host_value in ("/opt/data", "/root/.hermes", ""))
    assert "/opt/data" not in done.stderr and "/root/.hermes" not in done.stderr  # named, its value never printed


def test_with_no_user_named_hermes_home_is_passed_on_as_the_host_sets_it(tmp_path):
    done, report = finished(start(tmp_path, user="", host_hermes_home="/somewhere/else"))
    assert done.returncode == 0, done.stderr
    assert report["HERMES_HOME"] == "/somewhere/else"


def test_the_image_sets_hermes_home_under_the_home_after_the_home_is_made():
    sup = load_supervisor()
    assert sup.HERMES_DIR == ".hermes"
    lines = [line.strip() for line in (BOX / "Dockerfile").read_text().splitlines() if not line.lstrip().startswith("#")]
    assert [line for line in lines if "HERMES_HOME" in line] == [
        "ENV HERMES_HOME=/home/hermes/.hermes", f"ENV HERMES_HOME_MODE={sup.GATEWAY_CONSTANTS['HERMES_HOME_MODE']}"]
    body = "\n".join(lines)
    assert body.index("usermod -d /home/hermes hermes") < body.index("ENV HERMES_HOME=") < body.index("ENTRYPOINT")
    # The supervisor's own paths under Hermes's data folder agree with it.
    assert sup.INSTALLED_REF_FILE.startswith("/home/hermes/.hermes/")


def test_home_is_not_taken_from_the_host_env():
    sup = load_supervisor()
    names = sup.named_list()
    assert "HOME" not in names
    assert "HERMES_HOME" in names  # passed on by the list only with no user; main() sets it under the home
    assert sup.child_env({"HOME": "/root", "HERMES_HOME": "/home/hermes/.hermes", "PATH": "/bin"}, names) == {
        "HERMES_HOME": "/home/hermes/.hermes", "PATH": "/bin"}


def test_with_no_user_named_the_host_env_home_still_never_reaches_the_child(tmp_path):
    """AV_BOX_USER empty (a run outside the image, not as root): no passwd home to give, and the host's is not passed."""
    done, report = run(tmp_path, tmp_path / "unused", "/root", user="")
    assert done.returncode == 0, done.stderr
    assert report["HOME"] is None and "HOME" not in report["names"]


def test_a_missing_home_is_created_closed_and_owned_by_the_user(tmp_path):
    """B2: a home made here is empty, so approvald's store is missing: HOLD (store-missing), and the store is not
    made. Once the control plane has provisioned it, SIGUSR1 starts the box, with the home made here as HOME."""
    home = a_home(tmp_path)
    world = start(tmp_path, "/root")
    try:
        world.wait_err("av-box: hold reason=store-missing")
        st = os.lstat(home)
        assert stat.S_ISDIR(st.st_mode) and st.st_uid == os.getuid()
        assert stat.S_IMODE(st.st_mode) == 0o710  # approvald's group may pass through (open_home), no one else
        assert os.listdir(home) == []  # HOLD makes nothing in it
        world.provision()
        world.signal(signal.SIGUSR1)
    except BaseException:
        world.cleanup()
        raise
    done, report = finished(world)
    assert done.returncode == 0, done.stderr
    assert report["HOME"] == str(home) and os.path.samefile(report["cwd"], home)


def snapshot(root):
    """Everything inside `root`, by lstat: owner, mode, inode and times (a chown or chmod would change ctime)."""
    out = {}
    for dirpath, dirnames, filenames in os.walk(root):
        for name in dirnames + filenames:
            p = os.path.join(dirpath, name)
            st = os.lstat(p)
            out[os.path.relpath(p, root)] = (st.st_uid, st.st_gid, st.st_mode, st.st_ino, st.st_mtime_ns, st.st_ctime_ns)
    return out


@pytest.mark.parametrize("mode", [0o755, 0o777])
def test_a_root_owned_home_has_its_top_closed_and_handed_to_the_user_and_nothing_inside_is_touched(
        tmp_path, monkeypatch, mode):
    """A fresh volume mounted at the home is root's, 0755 (Docker's empty volume; a Fly volume's top is taken to be
    the same): the top directory is set to 0700 and given to the user, each through the descriptor it was checked on,
    once, and nothing inside it is read for a chown, followed or changed."""
    sup = load_supervisor(tmp_path)
    home = a_home(tmp_path)
    home.mkdir()
    os.chmod(home, mode)  # whatever the umask
    assert stat.S_IMODE(os.lstat(home).st_mode) == mode
    (home / "lost+found").mkdir(mode=0o700)
    (home / "lost+found" / "f").write_text("x")
    (home / ".hermes").mkdir()
    (home / "note").write_text("kept")
    outside = tmp_path / "outside"
    outside.mkdir()
    (home / "link").symlink_to(outside)
    before, outside_before = snapshot(home), os.lstat(outside)
    calls = []

    def fchown(fd, uid, gid):
        st = os.fstat(fd)
        calls.append(((st.st_dev, st.st_ino), uid, gid))

    real_fchmod = os.fchmod

    def fchmod(fd, new_mode):
        st = os.fstat(fd)
        calls.append(("fchmod", (st.st_dev, st.st_ino), new_mode))
        real_fchmod(fd, new_mode)

    monkeypatch.setattr(sup.os, "fchown", fchown)
    monkeypatch.setattr(sup.os, "fchmod", fchmod)
    for name in ("chown", "lchown", "chmod", "lchmod"):
        monkeypatch.setattr(sup.os, name, lambda *a, _name=name, **k: calls.append((_name, a)), raising=False)
    assert sup.ensure_home(str(home), OTHER_UID, OTHER_GID) == "handed over"
    top = os.lstat(home)
    assert calls == [("fchmod", (top.st_dev, top.st_ino), 0o700), ((top.st_dev, top.st_ino), OTHER_UID, OTHER_GID)]
    assert stat.S_IMODE(top.st_mode) == 0o700
    assert snapshot(home) == before
    assert os.lstat(outside) == outside_before


@pytest.mark.parametrize("mode", [0o750, 0o755])
def test_a_home_the_user_already_owns_is_left_as_it_is_its_mode_too(tmp_path, monkeypatch, mode):
    sup = load_supervisor(tmp_path)
    home = a_home(tmp_path)
    home.mkdir()
    os.chmod(home, mode)
    calls = []
    monkeypatch.setattr(sup.os, "fchown", lambda *a: calls.append(a))
    monkeypatch.setattr(sup.os, "fchmod", lambda *a: calls.append(a))
    assert sup.ensure_home(str(home), os.getuid(), os.getgid()) == "kept"
    assert calls == [] and stat.S_IMODE(os.lstat(home).st_mode) == mode


@pytest.mark.parametrize("mode, want", [(0o700, 0o710), (0o755, 0o715), (0o770, 0o710), (0o2700, 0o710), (0o500, 0o510)])
def test_approvald_gets_search_on_the_home_and_nothing_else(tmp_path, monkeypatch, mode, want):
    """The home's group becomes approvald's and the group's bits exactly x; the other bits stay. The top directory
    only, through a descriptor; nothing inside it changes."""
    sup = load_supervisor(tmp_path)
    home = a_home(tmp_path)
    home.mkdir()
    (home / ".hermes").mkdir(mode=0o700)
    (home / "note").write_text("kept")
    (home / "link").symlink_to(tmp_path)
    before = snapshot(home)
    os.chmod(home, mode)
    seen = []

    def fchown(fd, uid, gid):
        assert os.path.samestat(os.fstat(fd), os.lstat(home))
        seen.append((uid, gid, stat.S_IMODE(os.fstat(fd).st_mode) & 0o070))

    monkeypatch.setattr(sup.os, "fchown", fchown)
    for name in ("chown", "lchown", "chmod", "lchmod"):
        monkeypatch.setattr(sup.os, name, lambda *a, _name=name, **k: seen.append((_name, a)), raising=False)
    assert sup.open_home(str(home), os.getuid(), OTHER_GID) is True
    assert seen == [(-1, OTHER_GID, 0)]  # the group changes while its bits are empty
    assert stat.S_IMODE(os.lstat(home).st_mode) == want
    os.chmod(home, 0o700)
    assert snapshot(home) == before


def test_a_home_already_open_to_approvald_is_left_alone(tmp_path, monkeypatch):
    sup = load_supervisor(tmp_path)
    home = a_home(tmp_path)
    home.mkdir()
    os.chmod(home, 0o710)
    calls = []
    monkeypatch.setattr(sup.os, "fchown", lambda *a: calls.append(a))
    monkeypatch.setattr(sup.os, "fchmod", lambda *a: calls.append(a))
    assert sup.open_home(str(home), os.getuid(), os.lstat(home).st_gid) is False and calls == []


@pytest.mark.parametrize("kind", ["a link to a directory", "a dangling link", "a file", "root's or another's"])
def test_a_home_that_is_not_the_users_own_directory_is_not_opened(tmp_path, monkeypatch, kind):
    sup = load_supervisor(tmp_path)
    uid = os.getuid()
    if kind == "root's or another's":
        home = a_home(tmp_path)
        home.mkdir(mode=0o700)
        uid = OTHER_UID
    else:
        home, _target = linked(tmp_path, kind)
    calls = []
    monkeypatch.setattr(sup.os, "fchown", lambda *a: calls.append(a))
    monkeypatch.setattr(sup.os, "fchmod", lambda *a: calls.append(a))
    with pytest.raises((OSError, ValueError)):
        sup.open_home(str(home), uid, OTHER_GID)
    assert calls == []


def test_the_agents_home_is_opened_to_approvalds_group_at_each_start(tmp_path):
    """The stand-in box, whose approvald is this user: its group on the home, search only, on a home that was already
    there; and the daemon's own HOME is still the store's pin, never this home."""
    home = a_home(tmp_path)
    home.mkdir(mode=0o700)
    done, _report = finished(start(tmp_path, "/root"))
    assert done.returncode == 0, done.stderr
    assert stat.S_IMODE(os.lstat(home).st_mode) == 0o710
    assert f"[supervisor] home {home}: search given to " in done.stderr
    sup = load_supervisor()
    assert sup.approvald_env()["HOME"] == sup.STORE_PIN and not sup.STORE_PIN.startswith("/home")
    source = SUPERVISOR.read_text()
    assert source.index("home_state = ensure_home(") < source.index("            share_home(user)\n")


@pytest.mark.parametrize("fails", ["the change", "no approvald user"])
def test_a_home_that_cannot_be_opened_to_approvald_never_stops_the_start(tmp_path, monkeypatch, capsys, fails):
    """approvald then guards the whole home, as before; the ready check names a missing user itself."""
    sup = load_supervisor(tmp_path)
    home = a_home(tmp_path)
    home.mkdir(mode=0o700)

    def refuse(*_a):
        raise PermissionError(1, "Operation not permitted")

    monkeypatch.setattr(sup.os, "fchown", refuse)
    me = types.SimpleNamespace(pw_dir=str(home), pw_uid=os.getuid(), pw_gid=OTHER_GID)
    if fails == "no approvald user":
        monkeypatch.setattr(sup, "APPROVALD_USER", "av-no-such-approvald")
    else:
        monkeypatch.setattr(sup, "approvald_entry", lambda: me)
    sup.share_home(me)
    said = capsys.readouterr().err
    assert said == ("" if fails == "no approvald user" else
                    f"[supervisor] home {home}: no search for approvald: [Errno 1] Operation not permitted\n")
    assert stat.S_IMODE(os.lstat(home).st_mode) == 0o700


def as_owned_by_someone_else(monkeypatch, sup, path):
    """`os.fstat` in the supervisor reports `path` as owned by a uid that is neither root, this process nor the user."""
    real_fstat, ino = os.fstat, os.lstat(path).st_ino

    def fstat(fd):
        st = real_fstat(fd)
        if st.st_ino != ino:
            return st
        fields = list(st)
        fields[stat.ST_UID] = OTHER_UID + 1
        return os.stat_result(fields)

    monkeypatch.setattr(sup.os, "fstat", fstat)


def test_a_home_owned_by_anyone_else_is_refused(tmp_path, monkeypatch):
    """Neither root's (a fresh mount) nor the user's: not taken over; the box does not start."""
    sup = load_supervisor(tmp_path)
    home = a_home(tmp_path)
    home.mkdir(mode=0o700)
    as_owned_by_someone_else(monkeypatch, sup, home)
    calls = []
    monkeypatch.setattr(sup.os, "fchown", lambda *a: calls.append(a))
    monkeypatch.setattr(sup.os, "fchmod", lambda *a: calls.append(a))
    with pytest.raises(ValueError) as err:
        sup.ensure_home(str(home), OTHER_UID, OTHER_GID)
    assert "owned by" in str(err.value) and calls == []
    assert stat.S_IMODE(os.lstat(home).st_mode) == 0o700


def linked(tmp_path, kind):
    home = a_home(tmp_path)
    target = tmp_path / "target"
    if kind == "a link to a directory":
        target.mkdir(mode=0o755)
        home.symlink_to(target)
    elif kind == "a dangling link":
        home.symlink_to(target)
    else:
        home.write_text("not a directory")
    return home, target


@pytest.mark.parametrize("kind", ["a link to a directory", "a dangling link", "a file"])
def test_a_home_that_is_a_link_or_not_a_directory_stops_the_box_with_78_and_starts_nothing(tmp_path, kind):
    home, target = linked(tmp_path, kind)
    before = os.lstat(target) if target.exists() else None
    done, _report = run(tmp_path, home, "/root")
    assert done.returncode == 78, done.stderr
    assert "refused to start" in done.stderr and str(home) in done.stderr
    assert "started" not in done.stderr and not (tmp_path / "ran").exists()
    assert (os.lstat(target) if target.exists() else None) == before
    assert not target.exists() or not any(target.iterdir())


@pytest.mark.parametrize("kind", ["a link to a directory", "a dangling link", "a file"])
def test_ensure_home_refuses_a_link_or_a_non_directory_and_changes_nothing(tmp_path, monkeypatch, kind):
    sup = load_supervisor(tmp_path)
    home, _target = linked(tmp_path, kind)
    calls = []
    monkeypatch.setattr(sup.os, "fchown", lambda *a: calls.append(a))
    with pytest.raises(ValueError):
        sup.ensure_home(str(home), OTHER_UID, OTHER_GID)
    assert calls == []


@pytest.mark.parametrize("parent", ["writable by others", "writable by its group", "owned by someone else", "a link"])
def test_a_home_reached_through_a_directory_others_could_change_is_refused(tmp_path, monkeypatch, parent):
    """Only root may be able to replace the entries the home is reached through (/ and /home in the image): else
    the agent could swap what root is about to hand over."""
    sup = load_supervisor(tmp_path)
    real = tmp_path / "real"
    real.mkdir(mode=0o755)
    (real / "hermes").mkdir(mode=0o755)
    if parent == "a link":
        (tmp_path / "home").symlink_to(real)
    else:
        (tmp_path / "home").mkdir()
        os.chmod(tmp_path / "home", {"writable by others": 0o777, "writable by its group": 0o775}.get(parent, 0o755))
        (tmp_path / "home" / "hermes").mkdir(mode=0o755)
        if parent == "owned by someone else":
            as_owned_by_someone_else(monkeypatch, sup, tmp_path / "home")
    calls = []
    monkeypatch.setattr(sup.os, "fchown", lambda *a: calls.append(a))
    with pytest.raises(ValueError):
        sup.ensure_home(str(tmp_path / "home" / "hermes"), OTHER_UID, OTHER_GID)
    assert calls == []


@pytest.mark.parametrize("home", ["/", "", "relative/hermes", "/home/../etc", "/home/./hermes", "/home//hermes",
                                  "/home/hermes/"])
def test_a_home_that_is_not_a_plain_absolute_path_below_root_is_refused(monkeypatch, home):
    sup = load_supervisor()
    calls = []
    monkeypatch.setattr(sup.os, "fchown", lambda *a: calls.append(a))
    monkeypatch.setattr(sup.os, "mkdir", lambda *a, **k: calls.append(a))
    with pytest.raises(ValueError):
        sup.ensure_home(home, OTHER_UID, OTHER_GID)
    assert calls == []


def test_the_walk_starts_at_root_in_the_image_and_nothing_outside_the_file_can_move_it(monkeypatch):
    """WALK_ROOT is "/" and a literal: no env variable (the host env's, an agent's .env) and no file sets it."""
    for name in ["WALK_ROOT", "AV_BOX_WALK_ROOT", "AV_WALK_ROOT"]:
        monkeypatch.setenv(name, "/tmp")
    assert load_supervisor().WALK_ROOT == "/"
    src = SUPERVISOR.read_text()
    assert re.findall(r"^WALK_ROOT\b.*$", src, re.M) == ['WALK_ROOT = "/"']
    assert len(re.findall(r"\bWALK_ROOT\s*=(?!=)", src)) == 1  # assigned once, at module level
    for line in src.splitlines():
        if "WALK_ROOT" in line:
            assert "environ" not in line and "getenv" not in line and "read_text" not in line
    assert "WALK_ROOT" not in (BOX / "hermes-env.names").read_text()


def test_with_the_walk_at_root_a_home_below_a_world_writable_directory_is_refused(tmp_path, monkeypatch):
    """The production walk, unchanged: from "/", a 1777 directory above the home (as /tmp is) stops it, wherever
    pytest's own folder lives (a 1777 directory, a link or another owner above tmp_path refuses as well)."""
    sup = load_supervisor()
    sticky = tmp_path / "sticky"
    sticky.mkdir()
    os.chmod(sticky, 0o1777)
    (sticky / "home").mkdir(mode=0o755)
    calls = []
    monkeypatch.setattr(sup.os, "fchown", lambda *a: calls.append(a))
    monkeypatch.setattr(sup.os, "mkdir", lambda *a, **k: calls.append(a))
    with pytest.raises(ValueError):
        sup.ensure_home(str(sticky / "home" / "hermes"), OTHER_UID, OTHER_GID)
    assert calls == []


@pytest.mark.parametrize("root", ["world-writable (1777)", "owned by someone else", "a link"])
def test_the_walk_root_itself_is_checked_like_every_directory_below_it(tmp_path, monkeypatch, root):
    walk = tmp_path / "walk"
    if root == "a link":
        (tmp_path / "real").mkdir(mode=0o755)
        (tmp_path / "real" / "home").mkdir(mode=0o755)
        walk.symlink_to(tmp_path / "real")
    else:
        walk.mkdir(mode=0o755)
        (walk / "home").mkdir(mode=0o755)
    sup = load_supervisor(walk)
    if root.startswith("world"):
        os.chmod(walk, 0o1777)
    elif root == "owned by someone else":
        as_owned_by_someone_else(monkeypatch, sup, walk)
    calls = []
    monkeypatch.setattr(sup.os, "fchown", lambda *a: calls.append(a))
    with pytest.raises((ValueError, OSError)):
        sup.ensure_home(str(walk / "home" / "hermes"), OTHER_UID, OTHER_GID)
    assert calls == [] and not os.path.lexists(walk / "home" / "hermes")


@pytest.mark.parametrize("home", ["{p}/elsewhere/hermes", "{t}", "{t}x/home/hermes"])
def test_a_home_not_below_the_walk_root_is_refused(tmp_path, monkeypatch, home):
    walk = tmp_path / "walk"
    walk.mkdir(mode=0o755)
    (tmp_path / "walkx" / "home").mkdir(parents=True)
    (tmp_path / "elsewhere").mkdir()
    sup = load_supervisor(walk)
    calls = []
    monkeypatch.setattr(sup.os, "fchown", lambda *a: calls.append(a))
    monkeypatch.setattr(sup.os, "mkdir", lambda *a, **k: calls.append(a))
    with pytest.raises(ValueError):
        sup.ensure_home(home.format(t=walk, p=tmp_path), OTHER_UID, OTHER_GID)
    assert calls == []
    assert os.listdir(walk) == [] and os.listdir(tmp_path / "walkx" / "home") == [] and os.listdir(tmp_path / "elsewhere") == []


def test_the_image_makes_home_hermes_the_users_passwd_home_and_keeps_its_uid():
    text = (BOX / "Dockerfile").read_text()
    lines = [line.strip() for line in text.splitlines() if not line.lstrip().startswith("#")]
    body = "\n".join(lines)
    assert "usermod -d /home/hermes hermes" in body
    assert 'install -d -o hermes -g "$(id -g hermes)" -m 0700 /home/hermes' in body
    assert "useradd --create-home --home-dir /home/hermes" in body
    assert "getent passwd hermes" in body  # the build checks the result
    for word in ["usermod -u", "usermod -m", "usermod -d /home/hermes -m", "--move-home"]:
        assert word not in body
    # B2 chowns its own installed trees to root recursively (/opt/node, approval-md, the overlay, as the control
    # plane's checkpoint build does); no recursive chown ever names the home or hands anything to hermes.
    for line in body.splitlines():
        if "chown -R" in line:
            assert "chown -R root:root " in line and "/home" not in line and "hermes" not in line, line
    assert body.index("USER root") < body.index("usermod -d /home/hermes hermes") < body.index("ENTRYPOINT")
