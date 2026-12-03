"""The agent's home: /home/hermes, the user's passwd home, on every host (lead ruling on ov#647 review N1; F-37 run 1c
item 5 found three homes: /root from the container runtime, /opt/data from the base's passwd entry, /home/hermes from
the control plane).

Run directly, not as root. The user the supervisor drops to is faked: `pwd.getpwnam` answers for AV_BOX_USER with this
process's own uid and gid (so no uid switch happens, as when the supervisor runs as the user) and a home in the test's
folder. The hand-over of a root-owned home cannot happen unprivileged, so that one is called directly with another
uid and with `os.fchown` recorded; this process stands in for root (in the image the supervisor is root, and a fresh
volume's top is root's). The real chown is shown in a container (box-image/README.md).
"""
import importlib.util
import json
import os
import stat
import subprocess
import sys
from pathlib import Path

import pytest

pytestmark = pytest.mark.skipif(os.geteuid() == 0, reason="written for an unprivileged run: the fake user is this uid")

BOX = Path(__file__).resolve().parents[1]
SUPERVISOR = BOX / "supervisor.py"
COMMUNITY = {"AV_COMMUNITY_AUDIENCE_ID": "agentvillage/mox2026", "AV_COMMUNITY_SHARE_LABEL": "Mox 2026"}
FAKE_USER = "av-home-test"
#: A uid and gid that are not this process's: the user a root-owned home is handed to.
OTHER_UID, OTHER_GID = os.getuid() + 4242, os.getgid() + 4242

LAUNCHER = """
import importlib.util, json, os, pwd, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location("av_box_supervisor", sys.argv[1])
sup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sup)
sup.COMMUNITY_FILE = Path(sys.argv[2])
fake = json.loads(sys.argv[3])
real = pwd.getpwnam
def getpwnam(name):
    if name != fake["name"]:
        return real(name)
    return pwd.struct_passwd((name, "x", os.getuid(), os.getgid(), "", fake["home"], "/bin/sh"))
pwd.getpwnam = getpwnam
sys.exit(sup.main([sys.argv[1], *sys.argv[4:]]))
"""

#: The child reports what it was given, then marks that it ran.
CHILD = """
import json, os, pathlib, sys
print(json.dumps({"HOME": os.environ.get("HOME"), "cwd": os.getcwd(), "uid": os.getuid(), "names": sorted(os.environ)}))
pathlib.Path(sys.argv[1]).write_text("up")
"""


def load_supervisor():
    spec = importlib.util.spec_from_file_location("av_test_box_supervisor_home", SUPERVISOR)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def run(tmp_path, home, host_home="unset", user=FAKE_USER):
    """The supervisor's main() with the fake user whose passwd home is `home`; the host env's HOME as given."""
    (tmp_path / "launch.py").write_text(LAUNCHER)
    (tmp_path / "child.py").write_text(CHILD)
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "AV_BOX_USER": user, **COMMUNITY}
    if host_home != "unset":
        env["HOME"] = host_home
    done = subprocess.run(
        [sys.executable, str(tmp_path / "launch.py"), str(SUPERVISOR), str(tmp_path / "community.json"),
         json.dumps({"name": FAKE_USER, "home": str(home)}), sys.executable, str(tmp_path / "child.py"),
         str(tmp_path / "ran")],
        env=env, capture_output=True, text=True, timeout=30,
    )
    report = json.loads(done.stdout.splitlines()[0]) if done.returncode == 0 and done.stdout else None
    return done, report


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


def test_home_is_not_taken_from_the_host_env():
    sup = load_supervisor()
    names = sup.named_list()
    assert "HOME" not in names
    assert "HERMES_HOME" in names  # the control plane sets it; the supervisor passes it on as it came
    assert sup.child_env({"HOME": "/root", "HERMES_HOME": "/home/hermes/.hermes", "PATH": "/bin"}, names) == {
        "HERMES_HOME": "/home/hermes/.hermes", "PATH": "/bin"}


def test_with_no_user_named_the_host_env_home_still_never_reaches_the_child(tmp_path):
    """AV_BOX_USER empty (a run outside the image, not as root): no passwd home to give, and the host's is not passed."""
    done, report = run(tmp_path, tmp_path / "unused", "/root", user="")
    assert done.returncode == 0, done.stderr
    assert report["HOME"] is None and "HOME" not in report["names"]


def test_a_missing_home_is_created_closed_and_owned_by_the_user(tmp_path):
    home = a_home(tmp_path)
    done, report = run(tmp_path, home, "/root")
    assert done.returncode == 0, done.stderr
    st = os.lstat(home)
    assert stat.S_ISDIR(st.st_mode) and st.st_uid == os.getuid()
    assert stat.S_IMODE(st.st_mode) == 0o700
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


def test_a_root_owned_home_has_its_top_handed_to_the_user_and_nothing_inside_is_touched(tmp_path, monkeypatch):
    """A fresh volume mounted at the home is root's: the top directory is given to the user, through the descriptor
    it was checked on, once, and nothing inside it is read for a chown, followed or changed."""
    sup = load_supervisor()
    home = a_home(tmp_path)
    home.mkdir(mode=0o755)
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

    monkeypatch.setattr(sup.os, "fchown", fchown)
    monkeypatch.setattr(sup.os, "chown", lambda *a, **k: calls.append(("chown", a)))
    monkeypatch.setattr(sup.os, "lchown", lambda *a, **k: calls.append(("lchown", a)))
    sup.ensure_home(str(home), OTHER_UID, OTHER_GID)
    top = os.lstat(home)
    assert calls == [((top.st_dev, top.st_ino), OTHER_UID, OTHER_GID)]
    assert snapshot(home) == before
    assert os.lstat(outside) == outside_before


def test_a_home_the_user_already_owns_is_left_as_it_is(tmp_path, monkeypatch):
    sup = load_supervisor()
    home = a_home(tmp_path)
    home.mkdir(mode=0o750)
    calls = []
    monkeypatch.setattr(sup.os, "fchown", lambda *a: calls.append(a))
    sup.ensure_home(str(home), os.getuid(), os.getgid())
    assert calls == [] and stat.S_IMODE(os.lstat(home).st_mode) == 0o750


def test_a_home_owned_by_anyone_else_is_refused(tmp_path, monkeypatch):
    """Neither root's (a fresh mount) nor the user's: not taken over; the box does not start."""
    sup = load_supervisor()
    home = a_home(tmp_path)
    home.mkdir(mode=0o700)
    real_fstat, ino = os.fstat, os.lstat(home).st_ino

    def fstat(fd):
        st = real_fstat(fd)
        if st.st_ino != ino:
            return st
        fields = list(st)
        fields[stat.ST_UID] = OTHER_UID + 1
        return os.stat_result(fields)

    calls = []
    monkeypatch.setattr(sup.os, "fstat", fstat)
    monkeypatch.setattr(sup.os, "fchown", lambda *a: calls.append(a))
    with pytest.raises(ValueError) as err:
        sup.ensure_home(str(home), OTHER_UID, OTHER_GID)
    assert "owned by" in str(err.value) and calls == []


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
    sup = load_supervisor()
    home, _target = linked(tmp_path, kind)
    calls = []
    monkeypatch.setattr(sup.os, "fchown", lambda *a: calls.append(a))
    with pytest.raises(ValueError):
        sup.ensure_home(str(home), OTHER_UID, OTHER_GID)
    assert calls == []


@pytest.mark.parametrize("parent", ["writable by others", "a link"])
def test_a_home_reached_through_a_directory_others_could_change_is_refused(tmp_path, monkeypatch, parent):
    """Only root may be able to replace the entries the home is reached through (/ and /home in the image): else
    the agent could swap what root is about to hand over."""
    sup = load_supervisor()
    real = tmp_path / "real"
    real.mkdir(mode=0o755)
    (real / "hermes").mkdir(mode=0o755)
    if parent == "a link":
        (tmp_path / "home").symlink_to(real)
    else:
        (tmp_path / "home").mkdir()
        os.chmod(tmp_path / "home", 0o777)
        (tmp_path / "home" / "hermes").mkdir(mode=0o755)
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


def test_the_image_makes_home_hermes_the_users_passwd_home_and_keeps_its_uid():
    text = (BOX / "Dockerfile").read_text()
    lines = [line.strip() for line in text.splitlines() if not line.lstrip().startswith("#")]
    body = "\n".join(lines)
    assert "usermod -d /home/hermes hermes" in body
    assert 'install -d -o hermes -g "$(id -g hermes)" -m 0700 /home/hermes' in body
    assert "useradd --create-home --home-dir /home/hermes" in body
    assert "getent passwd hermes" in body  # the build checks the result
    for word in ["usermod -u", "usermod -m", "usermod -d /home/hermes -m", "--move-home", "chown -R"]:
        assert word not in body
    assert body.index("USER root") < body.index("usermod -d /home/hermes hermes") < body.index("ENTRYPOINT")
