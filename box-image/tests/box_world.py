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
import socket
import stat
import subprocess
import sys
import tempfile
import threading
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
if cfg.get("fly"):
    # The Fly proxy's two mounts, faked for an unprivileged run as the pin's is: a bind of a socket file onto a path
    # moves what was there aside (to <path>.under) and hard-links the source in its place (the same inode, so a connect
    # reaches the same socket); the detach removes the link and puts back what was there. The pin's calls go on to the
    # pin's fake; every call goes to mounts.log. The setup runs as root only: the stand-in box says it is root.
    import errno as _ferrno
    fly = cfg["fly"]
    fly_paths, fly_mounted = {fly["api"], fly["real"]}, set(fly["premounted"])
    pin_bind, pin_unmount = sup.bind_mount, sup.unmount
    def _fnote(line):
        with open(fly["log"], "a") as f:
            f.write(line + "\n")
    def _ffail(key, path):
        word = fly["fail"].get(key)
        if word:
            raise OSError(getattr(_ferrno, word), os.strerror(getattr(_ferrno, word)), path)
    def fly_bind(src, dst):
        if dst not in fly_paths:
            return pin_bind(src, dst)
        _fnote(f"bind {src} {dst}")
        _ffail(f"bind {dst}", dst)
        os.rename(dst, dst + ".under")
        if fly["decoy"] == dst:  # a mount that is not what was checked
            Path(dst).write_text("decoy")
        else:
            os.link(src, dst)
        fly_mounted.add(dst)
    def fly_unmount(path):
        if path not in fly_paths:
            return pin_unmount(path)
        if path not in fly_mounted:
            _fnote(f"unmount {path} none")
            raise OSError(_ferrno.EINVAL, "Invalid argument", path)
        _fnote(f"unmount {path}")
        _ffail(f"unmount {path}", path)
        os.unlink(path)
        os.rename(path + ".under", path)
        fly_mounted.discard(path)
    sup.bind_mount, sup.unmount = fly_bind, fly_unmount
    sup.as_root = lambda: True
    real_setup = sup.setup_fly_proxy
    def setup_and_count(*args, **kwargs):
        # Once the setup has returned: every descriptor the supervisor still holds on the proxy's socket (spec v2 step 7:
        # none, the child's 3 is the only one) goes to fly-held.json.
        import socket as _socket
        made = real_setup(*args, **kwargs)
        held = []
        for fd in range(3, 1024):
            try:
                s = _socket.socket(fileno=os.dup(fd))
            except OSError:
                continue
            try:
                if s.family == _socket.AF_UNIX and s.getsockname() == fly["proxy_sock"]:
                    held.append(fd)
            except OSError:
                pass
            finally:
                s.close()
        Path(fly["held"]).write_text(json.dumps(held))
        return made
    sup.setup_fly_proxy = setup_and_count
    for _name in fly["raise_in"]:
        def _raiser(*_a, **_k):
            raise OSError(_ferrno.EADDRINUSE, "Address already in use")
        setattr(sup, _name, _raiser)
if cfg.get("reuse_pid"):
    # The hook for "a restarted gateway gets an earlier child's pid": the OS cannot be made to reuse a pid, so when
    # the restarted gateway is tracked (the third child: approvald, the first gateway, then this one), the hook
    # records whether the first gateway's pid is still remembered, then puts back exactly the state a reused pid would
    # meet if nothing were forgotten: that pid in `ours`, with the first gateway's exit 75 as its status.
    observed = Path(cfg["reuse_pid"])
    real_track = sup.Events.track
    tracked = []
    def track(self, popen, *args, **kwargs):
        tracked.append(popen.pid)
        if len(tracked) == 3:
            old = tracked[1]
            observed.write_text(json.dumps({"old_in_exited": old in self.exited, "old_in_ours": old in self.ours}))
            self.ours.add(popen.pid)
            self.exited[popen.pid] = 75 << 8  # a wait status: exited with 75
        return real_track(self, popen, *args, **kwargs)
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

#: The Fly proxy child in the stand-in box: it records what it was started with (its descriptors before it opens
#: anything, its env's names, descriptor 3, stdin, its session), then runs the real fly_proxy.py with REAL_SOCKET
#: pointed at the test's folder.
FLY_PROXY_STUB = r"""
import os
fds = sorted(int(n) for n in os.listdir("/dev/fd"))  # first: listdir's own descriptor is the one extra
import importlib.util, json, pathlib, socket, stat, sys
d = pathlib.Path(__file__).parent
cfg = json.loads((d / "fly.json").read_text())
st0, st3 = os.fstat(0), os.fstat(3)
s3 = socket.socket(fileno=os.dup(3))
name = s3.getsockname()
s3.close()
(d / "fly-proxy.json").write_text(json.dumps({
    "names": sorted(os.environ), "orig_argv": sys.orig_argv, "isolated": sys.flags.isolated, "fds": fds,
    "fd3_socket": stat.S_ISSOCK(st3.st_mode), "fd3_name": name if isinstance(name, str) else name.decode(),
    "stdin_null": stat.S_ISCHR(st0.st_mode) and st0.st_rdev == os.stat("/dev/null").st_rdev,
    "pid": os.getpid(), "pgid": os.getpgid(0), "sid": os.getsid(0), "cwd": os.getcwd(), "uid": os.getuid()}))
with open(d / "fly-proxy.starts", "a") as f:
    f.write(f"{os.getpid()}\n")
spec = importlib.util.spec_from_file_location("av_fly_proxy", cfg["script"])
proxy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proxy)
proxy.REAL_SOCKET = cfg["real"]
sys.exit(proxy.main())
"""

#: What the fake of Fly's socket answers by default: a 2xx, as flaps answers an accepted suspend.
FLY_OK = b'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}'


def short_folder():
    """A fresh folder for a test that binds unix sockets: their paths must stay under about 100 bytes, which pytest's
    tmp_path does not keep to. Under TMPDIR when that is short enough, else /tmp. The caller removes it."""
    base = tempfile.gettempdir()
    if len(base) > 70:
        base = "/tmp"
    return Path(tempfile.mkdtemp(prefix="f", dir=base))


class FakeFly:
    """Fly's machine socket, faked: a unix socket at `path` that records the bytes of every connection that reaches it
    (up to the blank line) and then answers with `answer` (mode "answer"), closes without a word ("close"), or holds
    the connection unanswered ("silent")."""

    def __init__(self, path, mode="answer", answer=FLY_OK):
        self.path, self.mode, self.answer = str(path), mode, answer
        self.got = []
        self._held = []
        self._stop = threading.Event()
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.bind(self.path)
        self.sock.listen(8)
        self.sock.settimeout(0.05)
        self.ino = os.lstat(self.path).st_ino
        self.thread = threading.Thread(target=self._serve, daemon=True)
        self.thread.start()

    def _serve(self):
        while not self._stop.is_set():
            try:
                conn, _ = self.sock.accept()
            except TimeoutError:
                continue
            except OSError:
                return
            conn.settimeout(2.0)
            data = b""
            try:
                while b"\r\n\r\n" not in data:
                    chunk = conn.recv(65536)
                    if not chunk:
                        break
                    data += chunk
            except OSError:
                pass
            self.got.append(data)
            if self.mode == "silent":
                self._held.append(conn)
                continue
            if self.mode == "answer":
                try:
                    conn.sendall(self.answer)
                except OSError:
                    pass
            conn.close()

    def close(self):
        self._stop.set()
        self.thread.join(5)
        self.sock.close()
        for conn in self._held:
            conn.close()


def ask(path, data, shut=False, timeout=5.0):
    """Connect to the unix socket `path`, send `data` (then close the write side when `shut`), and read until the
    other side closes: the bytes it answered (a reset after its answer counts as the end)."""
    conn = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    conn.settimeout(timeout)
    try:
        conn.connect(str(path))
        if data:
            conn.sendall(data)
        if shut:
            conn.shutdown(socket.SHUT_WR)
        out = b""
        try:
            while True:
                chunk = conn.recv(65536)
                if not chunk:
                    break
                out += chunk
        except (ConnectionResetError, BrokenPipeError):
            pass
        return out
    finally:
        conn.close()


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
        # The Fly proxy (v3 O1b): off unless a test calls fly_on (the setup runs as root only, which this run is not).
        self.fly = None
        self.fly_api = self.root / ".fly" / "api"
        self.fly_dir = self.root / "run" / "av-fly"
        self.fly_real = self.fly_dir / "real.sock"
        self.fly_proxy_sock = self.fly_dir / "proxy.sock"

    def fly_on(self, fail=None, decoy=None, raise_in=(), premounted=(), python=None):
        """The stand-in box says it is root, so the supervisor sets up the Fly proxy: its paths in this folder, its
        mounts faked (`fail`: {"bind <dst>" or "unmount <path>": an errno name}; `decoy`: a mount target that gets
        a plain file instead of the source; `premounted`: paths the fake takes as mounted from an earlier start),
        `raise_in`: supervisor functions replaced by one that raises EADDRINUSE, `python`: the proxy's interpreter
        (default: this one). The proxy is FLY_PROXY_STUB over the real fly_proxy.py. Fly's socket itself is the
        test's to make (FakeFly at fly_api)."""
        (self.root / ".fly").mkdir(mode=0o755, exist_ok=True)
        os.chmod(self.root / ".fly", 0o755)
        (self.stubs / "fly_proxy_stub.py").write_text(FLY_PROXY_STUB)
        (self.stubs / "fly.json").write_text(json.dumps({"script": str(BOX / "fly_proxy.py"), "real": str(self.fly_real)}))
        self.fly = {"fail": fail or {}, "decoy": None if decoy is None else str(decoy), "raise_in": list(raise_in),
                    "premounted": [str(p) for p in premounted], "python": python or sys.executable}
        return self

    def fly_lines(self):
        """The calls of mounts.log on the Fly proxy's two paths."""
        return [m for m in self.mounts() if {str(self.fly_api), str(self.fly_real)} & set(m.split()[1:])]

    def fly_proxy_pids(self):
        """Every proxy child started: by the supervisor's own line, and by the stub's record."""
        path = self.stubs / "fly-proxy.starts"
        recorded = [int(p) for p in path.read_text().split()] if path.exists() else []
        said = [int(line.rsplit(" ", 1)[1]) for line in self.err().splitlines()
                if line.startswith("[supervisor] started the fly proxy as pid ")]
        return said + [pid for pid in recorded if pid not in said]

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
        if self.fly is not None:
            settings.update({"FLY_API": str(self.fly_api), "FLY_DIR": str(self.fly_dir), "FLY_REAL": str(self.fly_real),
                             "FLY_PROXY_SOCK": str(self.fly_proxy_sock), "FLY_PROXY_PYTHON": self.fly["python"],
                             "FLY_PROXY_SCRIPT": str(self.stubs / "fly_proxy_stub.py")})
            cfg["fly"] = {"log": str(self.mounts_log), "api": str(self.fly_api), "real": str(self.fly_real),
                          "fail": self.fly["fail"], "decoy": self.fly["decoy"], "raise_in": self.fly["raise_in"],
                          "premounted": self.fly["premounted"], "proxy_sock": str(self.fly_proxy_sock),
                          "held": str(self.stubs / "fly-held.json")}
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
        if self.proc is not None and self.proc.poll() is None:  # else its own way out has killed and reaped them
            pids += self.fly_proxy_pids()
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
