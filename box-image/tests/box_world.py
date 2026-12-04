"""A stand-in box for the supervisor's tests (a helper, not a test file: pytest does not collect it).

The supervisor runs directly, without Docker and not as root, as B1's tests run it. Everything B2 adds is pointed at
the test's own folder through the supervisor's module constants (as WALK_ROOT already is), by a launcher that
imports the supervisor, sets them, and runs its main():
  - the walk root is tmp_path; the agent's home is tmp_path/home/hermes (a fake `hermes` whose uid is this
    process's), or, with no user named (AV_BOX_USER empty, B1's run outside the image), the folder tmp_path/box;
  - approvald's store and env file, the installed ref and the image's ref, approvald's run folder: all below tmp_path;
  - approvald is a fake user whose uid is this process's too (the test's uid stands in for both users), and its
    launcher is a stub script; where a test needs approvald's uid to differ from the owner of a file, it sets
    APPROVALD_UID to another uid (a real difference: the files stay this uid's).
The stub approvald is told what to do by its env file (STUB_APPROVALD=<mode>): the env file is the one channel the
supervisor itself never reads, so the stubs also show what reached each child. Both stubs append to one events log,
each line with its time on the monotonic clock (one clock for every process on the machine).
"""
import json
import os
import signal
import stat
import subprocess
import sys
import time
from pathlib import Path

BOX = Path(__file__).resolve().parents[1]
SUPERVISOR = BOX / "supervisor.py"
COMMUNITY = {"AV_COMMUNITY_AUDIENCE_ID": "agentvillage/mox2026", "AV_COMMUNITY_SHARE_LABEL": "Mox 2026"}
HERMES_NAME = "av-home-test"
APPROVALD_NAME = "av-approvald-test"
IMAGE_REF = "4f2a9c0d1e7b5a3c8d6e0f1a2b3c4d5e6f708192"
#: Values that live only in approvald's env file: none may reach the gateway, a log or a command line.
SECRETS = {"APPROVAL_SERVE_AGENT_TOKEN": "agent-token-7f3c1d", "APPROVAL_SERVE_TENANT_TOKEN": "tenant-token-9b2e44",
           "APPROVAL_TENANT": "tenant-x-5521"}
#: Names a POSIX shell adds to what it execs, macOS adds to every process, or a Python child adds to its own
#: environment (LC_CTYPE, locale coercion): not the supervisor's doing (start_approvald's env is held exactly by a
#: test that records the Popen call).
SHELL_NOISE = {"PWD", "OLDPWD", "SHLVL", "_", "__CF_USER_TEXT_ENCODING", "LC_CTYPE"}

LAUNCHER = r"""
import importlib.util, json, os, pwd, subprocess, sys, time
from pathlib import Path
cfg = json.loads(sys.argv[2])
spec = importlib.util.spec_from_file_location("av_box_supervisor", sys.argv[1])
sup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sup)
for name, value in cfg["set"].items():
    setattr(sup, name, Path(value) if name in ("COMMUNITY_FILE", "POLICY_FILE") else value)
users = cfg["users"]
real_getpwnam = pwd.getpwnam
def getpwnam(name):
    if name in users:
        uid, gid, home = users[name]
        return pwd.struct_passwd((name, "x", uid, gid, "", home, "/bin/sh"))
    return real_getpwnam(name)
pwd.getpwnam = getpwnam
if cfg.get("clock_file"):  # the test steps the clock: the real monotonic clock plus the seconds in this file
    step = Path(cfg["clock_file"])
    def clock():
        try:
            return time.monotonic() + float(step.read_text() or 0)
        except FileNotFoundError:
            return time.monotonic()
    sup.CLOCK = clock
if cfg.get("hold_ready_until_approvald_exits"):
    # The hook for "approvald ready, then gone at once": once the supervisor sees the endpoint, it tells the stub
    # (ready-seen), which exits, and waits until that approvald is a zombie (exited, not yet reaped), so the reap
    # just before the gateway's start always finds it gone: no luck involved.
    stubs = Path(cfg["hold_ready_until_approvald_exits"])
    real_ready = sup.approvald_is_ready
    def ready():
        if not real_ready():
            return False
        (stubs / "ready-seen").write_text("seen")
        pid = int((stubs / "approvald.pid").read_text())
        end = time.monotonic() + 10
        while time.monotonic() < end:
            state = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()
            if not state or state.startswith("Z"):
                break
            time.sleep(0.02)
        return True
    sup.approvald_is_ready = ready
if cfg.get("pin"):
    # The mount, faked for an unprivileged run: a bind of the store onto the pin becomes a rename of the store's
    # directory to the pin path (so the pin resolves to the same directory, inode and all), and the detach renames it
    # back and leaves an empty pin folder. Every call goes to mounts.log. Only a real root run proves the bind.
    import errno as _errno, shutil as _shutil
    pin = cfg["pin"]
    store, mounts = Path(pin["store"]), Path(pin["log"])
    state = {"mounted": pin["mode"] == "premounted", "stale": pin["mode"] == "premounted"}
    def _note(line):
        with open(mounts, "a") as f:
            f.write(line + "\n")
    def bind_mount(src, dst):
        _note(f"bind {src} {dst}")
        if pin["mode"] == "fail":
            raise OSError(_errno.EPERM, "Operation not permitted", dst)
        if pin["mode"] == "swap":  # the agent swapped the store after the check; a bind by path would take this
            store.rename(store.with_name("moved-aside"))
            store.mkdir(mode=0o700)
            (store / "env").write_text("STUB_APPROVALD='ready'\n")
            os.chmod(store / "env", 0o600)
        os.rmdir(dst)
        store.rename(dst)
        state["mounted"] = True
    def unmount(path):
        if not state["mounted"]:
            _note(f"unmount {path} none")
            raise OSError(_errno.EINVAL, "Invalid argument", path)
        _note(f"unmount {path}")
        if state["stale"]:  # a pin left from an earlier start: detached, the folder empty again
            _shutil.rmtree(Path(path) / "stale")
            state["stale"] = False
        else:
            Path(path).rename(store)
            os.mkdir(path, 0o755)
        state["mounted"] = False
    sup.bind_mount = bind_mount
    sup.unmount = unmount
if cfg.get("reuse_pid"):
    # The hook for "a restarted gateway gets an earlier child's pid": the OS cannot be made to reuse a pid, so when
    # the restarted gateway is tracked (the third child: approvald, the first gateway, then this one), the hook
    # records whether the first gateway's pid is still remembered, then puts back exactly the state a reused pid would
    # meet if nothing were forgotten: that pid in `ours`, with the first gateway's exit 75 as its status.
    observed = Path(cfg["reuse_pid"])
    real_track = sup.Events.track
    tracked = []
    def track(self, popen):
        tracked.append(popen.pid)
        if len(tracked) == 3:
            old = tracked[1]
            observed.write_text(json.dumps({"old_in_exited": old in self.exited, "old_in_ours": old in self.ours}))
            self.ours.add(popen.pid)
            self.exited[popen.pid] = 75 << 8  # a wait status: exited with 75
        return real_track(self, popen)
    sup.Events.track = track
if cfg.get("stop_at_restart"):
    # The hook for "a stop between an exit 75 and its restart": when the supervisor asks its restart window for a
    # restart (the exit 75 already handled, the next start not yet made), it receives SIGTERM first.
    import signal
    real_allow = sup.RestartWindow.allow
    def allow(self, now):
        os.kill(os.getpid(), signal.SIGTERM)
        return real_allow(self, now)
    sup.RestartWindow.allow = allow
if cfg.get("pidfile_seen"):
    # The hook for "the pidfile is written after arm()": the write, wrapped, records the handlers it finds installed
    # (by their names), the wake-up fd, what the write returned and what the file then held.
    import signal
    seen_file = Path(cfg["pidfile_seen"])
    real_write = sup.write_pidfile
    def write_pidfile(path):
        handlers = {}
        for name in ("SIGUSR1", "SIGTERM", "SIGINT", "SIGCHLD"):
            handler = signal.getsignal(getattr(signal, name))
            handlers[name] = getattr(handler, "__name__", str(handler))
        fd = signal.set_wakeup_fd(-1)
        signal.set_wakeup_fd(fd, warn_on_full_buffer=False)
        returned = real_write(path)
        try:
            content = Path(path).read_text()
        except OSError:
            content = None
        seen_file.write_text(json.dumps({**handlers, "wakeup_fd": fd, "returned": returned, "content": content}))
        return returned
    sup.write_pidfile = write_pidfile
if cfg.get("raise_in_main"):
    # The hook for "an exception leaves main": the first one-time check raises what main does not catch.
    def named_list(*_args):
        raise RuntimeError("raised by the test")
    sup.named_list = named_list
if cfg.get("umask") is not None:
    os.umask(cfg["umask"])
sys.exit(sup.main([sys.argv[1], *sys.argv[3:]]))
"""

APPROVALD_STUB = r"""#!{python}
import json, os, pathlib, signal, subprocess, sys, time
d = pathlib.Path(os.environ["STUB_DIR"])
mode = os.environ.get("STUB_APPROVALD", "ready")
def note(line):
    with open(d / "events.log", "a") as f:
        f.write(f"{time.monotonic():.3f} {line}\n")
def gateway_state():
    try:
        pid = int((d / "gateway.pid").read_text())
    except (FileNotFoundError, ValueError):
        return "none"
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return "gone"
    except PermissionError:
        return "alive"
    state = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()
    return "zombie" if state.startswith("Z") else "alive"
def on_signal(signum, _frame):
    note(f"approvald got {signal.Signals(signum).name} gateway={gateway_state()}")
    if mode != "deaf":
        os._exit(0)
signal.signal(signal.SIGTERM, on_signal)
signal.signal(signal.SIGINT, on_signal)
(d / "approvald.json").write_text(json.dumps({"names": sorted(os.environ), "cwd": os.getcwd(),
                                              "cwd_ino": os.stat(".").st_ino, "pid": os.getpid(),
                                              "pgid": os.getpgid(0), "sid": os.getsid(0)}))
(d / "approvald.pid").write_text(str(os.getpid()))
note(f"approvald start {os.getpid()}")
if mode == "exit":
    os._exit(3)
if mode != "never":
    import socket
    here = os.getcwd()
    os.chdir(os.environ["STUB_SOCKET_DIR"])  # a relative bind: a short path wherever the test's folder is
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.bind("serve.sock")
    os.chdir(here)
    note("approvald bound")
if mode == "bound-exit":  # exits once the supervisor has seen its endpoint (the launcher's hook says so)
    end = time.monotonic() + 10
    while not (d / "ready-seen").exists() and time.monotonic() < end:
        time.sleep(0.005)
    os._exit(0)
if mode == "exit-after-gateway":
    while not (d / "gateway.pid").exists():
        time.sleep(0.01)
    note("approvald exiting by itself")
    os._exit(0)
while True:
    time.sleep(0.05)
"""

GATEWAY_STUB = r"""
import json, os, pathlib, signal, stat, subprocess, sys, time
d = pathlib.Path(__file__).parent
cfg = json.loads((d / "world.json").read_text())
def note(line):
    with open(d / "events.log", "a") as f:
        f.write(f"{time.monotonic():.3f} {line}\n")
def endpoint():
    try:
        return stat.S_ISSOCK(os.lstat(cfg["socket"]).st_mode)
    except OSError:
        return False
starts = d / "gateway.starts"
n = len(starts.read_text().splitlines()) + 1 if starts.exists() else 1
with open(starts, "a") as f:
    f.write(f"{os.getpid()}\n")
(d / "gateway.pid").write_text(str(os.getpid()))
(d / f"gateway.{n}.json").write_text(json.dumps({
    "names": sorted(os.environ), "secret_values": sorted(v for v in cfg["secrets"] if v in os.environ.values()),
    "HOME": os.environ.get("HOME"), "cwd": os.getcwd(), "argv": sys.argv[1:]}))
note(f"gateway start {n} {os.getpid()} endpoint={endpoint()}")
mode = sys.argv[1]
def on_signal(signum, _frame):
    note(f"gateway got {signal.Signals(signum).name}")
    if mode == "deaf":
        return
    if mode == "slow":
        time.sleep(0.4)
    note("gateway exiting")
    os._exit(0)
signal.signal(signal.SIGINT, on_signal)
signal.signal(signal.SIGTERM, on_signal)
def wait_zombie(pid):
    end = time.monotonic() + 10
    while time.monotonic() < end:
        state = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()
        if not state or state.startswith("Z"):
            return
        time.sleep(0.02)
if mode == "deaf":  # a descendant in the gateway's group, deaf too: the group kill must take it
    grand = subprocess.Popen([sys.executable, "-c", "import signal, time; signal.signal(signal.SIGINT, signal.SIG_IGN); "
                              "signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(600)"])
    (d / "grandchild.pid").write_text(str(grand.pid))
elif mode.startswith("grand-"):
    # A descendant in the gateway's process group that ignores SIGTERM, then the gateway exits by itself: with
    # grand-exit:<code> at once with that code; with grand-75x1 with 75 at the first start (later starts stay up).
    if mode.startswith("grand-exit:") or n == 1:
        grand = subprocess.Popen([sys.executable, "-c", "import signal, time; "
                                  "signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(600)"])
        (d / "grandchild.pid").write_text(str(grand.pid))
        os._exit(int(mode.split(":")[1]) if mode.startswith("grand-exit:") else 75)
elif mode.startswith("exit:"):
    os._exit(int(mode[5:]))
elif mode == "75":
    os._exit(75)
elif mode.startswith("75x"):  # exit 75 at the first k starts, then stay up
    if n <= int(mode[3:]):
        os._exit(75)
elif mode == "75-step":  # five quick restarts; the sixth exit waits for the test to step the clock
    if n <= 5:
        os._exit(75)
    if n == 6:
        while not (d / "go").exists():
            time.sleep(0.01)
        os._exit(75)
elif mode == "75-kill-approvald":  # approvald and the gateway gone in one pass: approvald killed and a zombie first
    pid = int((d / "approvald.pid").read_text())
    os.kill(pid, signal.SIGKILL)
    wait_zombie(pid)
    os._exit(75)
elif mode == "75-stop":  # a stop signal to the supervisor, then the exit 75 (whatever it forwards): the stop must win
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    note("gateway sends SIGTERM to the supervisor")
    os.kill(os.getppid(), signal.SIGTERM)
    os._exit(75)
while True:
    time.sleep(0.05)
"""


class World:
    def __init__(self, tmp_path, user=True, approvald_uid=None):
        self.root = Path(tmp_path)
        self.user = user
        self.stubs = self.root / "stubs"
        self.stubs.mkdir(mode=0o755)
        (self.root / "home").mkdir(mode=0o755, exist_ok=True)
        self.home = self.root / "home" / "hermes" if user else self.root / "box"
        self.store = self.home / ".approvald"
        self.env_file = self.store / "env"
        self.installed_ref = self.home / ".hermes" / "av-events" / "installed-overlay-ref"
        (self.root / "run").mkdir(mode=0o755)
        self.socket_dir = self.root / "run" / "av-approvald"
        self.socket = self.socket_dir / "serve.sock"
        (self.root / "opt").mkdir(mode=0o755)
        self.image_ref = self.root / "opt" / "OVERLAY_REF"
        self.pin = self.root / "run" / "av-approvald-store"
        self.pin_mode = "rename"  # the fake mount: rename, swap, fail, or premounted (a pin left from before)
        self.mounts_log = self.root / "stubs" / "mounts.log"
        self.image_ref.write_text(IMAGE_REF + "\n")
        self.approvald_bin = self.stubs / "approvald"
        self.approvald_bin.write_text(APPROVALD_STUB.replace("{python}", sys.executable))
        self.approvald_bin.chmod(0o755)
        self.gateway = self.stubs / "gateway.py"
        self.gateway.write_text(GATEWAY_STUB)
        (self.stubs / "world.json").write_text(json.dumps({"socket": str(self.socket), "secrets": list(SECRETS.values())}))
        self.events_log = self.stubs / "events.log"
        self.err_file = self.root / "supervisor.err"
        self.community_file = self.root / "community.json"
        self.policy_file = self.root / "post-village-policy.json"
        self.approvald_uid = os.getuid() if approvald_uid is None else approvald_uid
        self.approvald_user = APPROVALD_NAME
        self.clock_file = None
        self.hold_hook = False
        self.stop_at_restart = False
        self.reuse_pid = False
        # The supervisor's pidfile: not written unless a test names a path (PID_FILE stays /run's, and PID_FILE_UID
        # root's, so this unprivileged run skips it); named, it is written for this uid unless the test says not.
        self.pidfile = None
        self.pidfile_as_this_uid = True
        self.pidfile_seen = False
        self.pidfile_seen_file = self.stubs / "pidfile-seen.json"
        self.raise_in_main = False
        self.umask = None
        self.proc = None

    # The volume's contents, as the control plane would provision them.
    def make_home(self):
        self.home.mkdir(mode=0o700, exist_ok=True)
        os.chmod(self.home, 0o700)

    def write_env(self, mode="ready"):
        lines = [f"STUB_DIR='{self.stubs}'", f"STUB_SOCKET_DIR='{self.socket_dir}'", f"STUB_APPROVALD='{mode}'"]
        lines += [f"{name}='{value}'" for name, value in SECRETS.items()]
        self.env_file.write_text("\n".join(lines) + "\n")
        os.chmod(self.env_file, 0o600)

    def write_installed_ref(self, ref=IMAGE_REF):
        self.installed_ref.parent.mkdir(parents=True, exist_ok=True)
        self.installed_ref.write_text(ref + "\n")

    def provision(self, mode="ready"):
        self.make_home()
        self.store.mkdir(mode=0o700, exist_ok=True)
        os.chmod(self.store, 0o700)
        self.write_env(mode)
        self.write_installed_ref()
        return self

    def config(self):
        users = {APPROVALD_NAME: [self.approvald_uid, os.getgid(), "/nonexistent"]}
        if self.user:
            users[HERMES_NAME] = [os.getuid(), os.getgid(), str(self.home)]
        settings = {
            "WALK_ROOT": str(self.root), "COMMUNITY_FILE": str(self.community_file),
            "APPROVALD_USER": self.approvald_user, "APPROVALD_UID": self.approvald_uid,
            "APPROVALD_BIN": str(self.approvald_bin), "STORE_DIR": str(self.store), "ENV_FILE": str(self.env_file),
            "SOCKET_DIR": str(self.socket_dir), "SOCKET": str(self.socket), "STORE_PIN": str(self.pin),
            "OVERLAY_REF_FILE": str(self.image_ref), "INSTALLED_REF_FILE": str(self.installed_ref),
            "POLICY_FILE": str(self.policy_file),
        }
        cfg = {"set": settings, "users": users,
               "pin": {"store": str(self.store), "log": str(self.mounts_log), "mode": self.pin_mode}}
        if self.pin_mode == "premounted":
            self.pin.mkdir(mode=0o755, exist_ok=True)
            (self.pin / "stale").mkdir(exist_ok=True)
        if self.clock_file:
            cfg["clock_file"] = str(self.clock_file)
        if self.stop_at_restart:
            cfg["stop_at_restart"] = True
        if self.reuse_pid:
            cfg["reuse_pid"] = str(self.stubs / "reuse.json")
        if self.hold_hook:
            cfg["hold_ready_until_approvald_exits"] = str(self.stubs)
        if self.pidfile is not None:
            settings["PID_FILE"] = str(self.pidfile)
            if self.pidfile_as_this_uid:
                settings["PID_FILE_UID"] = os.geteuid()
        if self.pidfile_seen:
            cfg["pidfile_seen"] = str(self.pidfile_seen_file)
        if self.raise_in_main:
            cfg["raise_in_main"] = True
        if self.umask is not None:
            cfg["umask"] = self.umask
        return cfg

    def gateway_command(self, mode="stay"):
        return [sys.executable, str(self.gateway), mode]

    def start(self, command=None, env_extra=None, err_pipe=False):
        """The supervisor over `command` (default: the stub gateway, staying up); stdout is the gateway's, stderr
        goes to a file the test can read while it runs (or to a pipe, for B1's tests, which read it at the end)."""
        command = self.gateway_command() if command is None else command
        launch = self.root / "launch.py"
        launch.write_text(LAUNCHER)
        env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "AV_BOX_USER": HERMES_NAME if self.user else "",
               **COMMUNITY}
        env.update(env_extra or {})
        self.err_handle = None if err_pipe else open(self.err_file, "w")
        self.proc = subprocess.Popen([sys.executable, str(launch), str(SUPERVISOR), json.dumps(self.config()), *command],
                                     env=env, stdout=subprocess.PIPE, text=True,
                                     stderr=subprocess.PIPE if err_pipe else self.err_handle)
        return self.proc

    def finish(self, timeout=20):
        """(exit code, stdout, stderr) once the supervisor has ended."""
        out, piped = self.proc.communicate(timeout=timeout)
        if self.err_handle is not None:
            self.err_handle.close()
            return self.proc.returncode, out, self.err()
        return self.proc.returncode, out, piped

    def run(self, command=None, env_extra=None, timeout=20):
        self.start(command, env_extra)
        return self.finish(timeout)

    def err(self):
        return self.err_file.read_text() if self.err_file.exists() else ""

    def events(self):
        if not self.events_log.exists():
            return []
        return [line.split(" ", 1) for line in self.events_log.read_text().splitlines()]

    def texts(self):
        return [text for _t, text in self.events()]

    def time_of(self, prefix):
        for t, text in self.events():
            if text.startswith(prefix):
                return float(t)
        raise AssertionError(f"no event {prefix!r} in {self.texts()}")

    def wait_until(self, predicate, what, seconds=10.0):
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            if predicate():
                return
            if self.proc is not None and self.proc.poll() is not None and not predicate():
                raise AssertionError(f"the supervisor ended ({self.proc.returncode}) before {what}: {self.err()}")
            time.sleep(0.02)
        raise AssertionError(f"timed out waiting for {what}: {self.err()} {self.texts()}")

    def wait_err(self, text, count=1):
        self.wait_until(lambda: self.err().count(text) >= count, f"{text!r} x{count} on stderr")

    def wait_event(self, prefix, count=1):
        self.wait_until(lambda: sum(t.startswith(prefix) for t in self.texts()) >= count, f"event {prefix!r} x{count}")

    def mounts(self):
        return self.mounts_log.read_text().splitlines() if self.mounts_log.exists() else []

    def gateway_starts(self):
        """How many times the gateway was started: by the stub's own record, or by the supervisor's "started ... with
        N named variables" line when that is more (a stub stopped before its first line records nothing)."""
        path = self.stubs / "gateway.starts"
        recorded = len(path.read_text().splitlines()) if path.exists() else 0
        return max(recorded, self.err().count(" named variables"))

    def approvald_starts(self):
        return sum(t.startswith("approvald start") for t in self.texts())

    def signal(self, signum):
        self.proc.send_signal(signum)

    def cleanup(self):
        """Kill only what this test started: the supervisor and the pids its stubs recorded."""
        pids = []
        if self.proc is not None and self.proc.poll() is None:
            pids.append(self.proc.pid)
        for name in ["approvald.pid", "gateway.pid", "grandchild.pid"]:
            path = self.stubs / name
            if path.exists():
                try:
                    pids.append(int(path.read_text()))
                except ValueError:
                    pass
        starts = self.stubs / "gateway.starts"
        if starts.exists():
            pids += [int(p) for p in starts.read_text().split()]
        pids += [int(t.split()[-1]) for t in self.texts() if t.startswith("approvald start ")]  # every one started
        for pid in pids:
            try:
                os.kill(pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass
        if self.proc is not None:
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                pass
            if getattr(self, "err_handle", None):
                self.err_handle.close()


def gone(pid, seconds=2.0):
    """True when `pid` no longer runs (or is a zombie no one here will reap)."""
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


def is_endpoint(path):
    try:
        return stat.S_ISSOCK(os.lstat(path).st_mode)
    except OSError:
        return False
