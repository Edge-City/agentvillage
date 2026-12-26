"""v3 O1b: the suspend-only proxy for the Fly machine socket, alone (box-image/fly_proxy.py).

The real fly_proxy.py runs as a subprocess, its listening socket on descriptor 3 and the two Fly names in its env, in
front of a fake of Fly's own socket (box_world.FakeFly) that records every byte that reaches it. A small launcher
shortens its bounds through its module constants, so no test waits out a real 5 s or 10 s. Unix socket paths must
stay short, so each test's folder is made under a short temp prefix (box_world.short_folder), not pytest's tmp_path.
"""
import importlib.util
import json
import os
import random
import re
import shutil
import signal
import socket
import subprocess
import sys
import time
from pathlib import Path

import pytest

_spec = importlib.util.spec_from_file_location("av_box_world_fly", Path(__file__).with_name("box_world.py"))
bw = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(bw)
_spec = importlib.util.spec_from_file_location("box_entrypoint_tests_fly", Path(__file__).with_name("test_entrypoint.py"))
_entry = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_entry)

BOX = bw.BOX
FLY_PROXY = BOX / "fly_proxy.py"
DOCKERFILE = BOX / "Dockerfile"
APP, MACHINE = "av-box-test", "e7843d2c0f1a98"
APP_PATH = f"/v1/apps/{APP}".encode()
MACHINE_PATH = APP_PATH + f"/machines/{MACHINE}".encode()
SUSPEND = MACHINE_PATH + b"/suspend"
#: Stock Hermes's request, byte for byte (v2026.9.24 gateway/scale_to_zero.py suspend_self), and so the proxy's own.
HERMES = b"POST " + SUSPEND + b" HTTP/1.1\r\nHost: flaps\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
HEADERS = b"Host: flaps\r\nContent-Length: 0\r\nConnection: close\r\n"
#: A short bound for the tests that must see one pass.
SHORT = 0.3
#: Every line the proxy may write: the fixed lines, and its own log lines, none of which holds the client's text.
LINES = [r"av-box: fly-proxy refused method=([A-Z]{1,16}|other) path=(suspend-other|machine-other|app-other|other)",
         r"av-box: fly-proxy forwarded status=([0-9]{3}|none)",
         r"\[fly-proxy\] the machine API did not answer in full: [A-Za-z]+",
         r"\[fly-proxy\] a connection failed: [A-Za-z]+"]

#: The launcher: imports the real fly_proxy.py, sets the constants it is given, runs its main().
LAUNCH = r"""
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("av_fly_proxy", sys.argv[1])
proxy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proxy)
for name, value in json.loads(sys.argv[2]).items():
    setattr(proxy, name, value)
sys.exit(proxy.main())
"""
#: Puts the descriptor it is given at 3, then execs the rest of its argv (as the supervisor's child gets it).
ONTO_3 = ("import os, sys\nfd = int(sys.argv[1])\nif fd != 3:\n    os.dup2(fd, 3)\n    os.close(fd)\n"
          "os.execv(sys.argv[2], sys.argv[2:])")


def req(line, headers=HEADERS, body=b""):
    return line + b"\r\n" + headers + b"\r\n" + body


def load_proxy():
    spec = importlib.util.spec_from_file_location("av_test_fly_proxy", FLY_PROXY)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class RunningProxy:
    """The real fly_proxy.py, as a subprocess, listening at `folder`/p.sock (descriptor 3 in it)."""

    def __init__(self, folder, settings=None, env=None, command=None):
        self.folder = Path(folder)
        self.path = self.folder / "p.sock"
        self.real = self.folder / "real.sock"
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        listener.bind(str(self.path))
        listener.listen(8)
        launch = self.folder / "launch.py"
        launch.write_text(LAUNCH)
        settings = {"REAL_SOCKET": str(self.real), **(settings or {})}
        if command is None:
            command = [sys.executable, "-I", str(launch), str(FLY_PROXY), json.dumps(settings)]
        self.env = {"FLY_APP_NAME": APP, "FLY_MACHINE_ID": MACHINE, "PATH": "/usr/bin:/bin"} if env is None else env
        self.err_file = self.folder / "proxy.err"
        with open(self.err_file, "w") as err:
            self.proc = subprocess.Popen([sys.executable, "-c", ONTO_3, str(listener.fileno()), *command], env=self.env,
                                         pass_fds=(listener.fileno(),), stdin=subprocess.DEVNULL,
                                         stdout=subprocess.DEVNULL, stderr=err)
        listener.close()  # the proxy holds it now: with the proxy gone, a connect is refused

    def ask(self, data, **kwargs):
        return bw.ask(self.path, data, **kwargs)

    def err(self):
        return self.err_file.read_text()

    def lines(self):
        return self.err().splitlines()

    def stop(self):
        if self.proc.poll() is None:
            self.proc.send_signal(signal.SIGTERM)
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=5)
        return self.proc.returncode


@pytest.fixture()
def folder():
    path = bw.short_folder()
    yield path
    shutil.rmtree(path, ignore_errors=True)


@pytest.fixture()
def run(folder):
    """run(settings=None, fly="answer"|"close"|"silent"|None, answer=...): (proxy, fake Fly or None)."""
    made = []

    def start(settings=None, fly="answer", answer=bw.FLY_OK, env=None, command=None):
        fake = None if fly is None else bw.FakeFly(folder / "real.sock", mode=fly, answer=answer)
        proxy = RunningProxy(folder, settings, env, command)
        made.append((proxy, fake))
        return proxy, fake

    yield start
    for proxy, fake in made:
        proxy.stop()
        if fake is not None:
            fake.close()


def wait_for_lines(proxy, count, seconds=5.0):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if len(proxy.lines()) >= count:
            return proxy.lines()
        time.sleep(0.01)
    raise AssertionError(f"{count} lines expected: {proxy.err()!r}")


def wait_for_line(proxy, line, seconds=5.0):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if line in proxy.lines():
            return proxy.lines()
        time.sleep(0.01)
    raise AssertionError(f"{line!r} expected: {proxy.err()!r}")


def assert_lines_are_fixed(text):
    for line in text.splitlines():
        assert any(re.fullmatch(p, line) for p in LINES), line


# --- the one request -------------------------------------------------------------------------------------------------

@pytest.mark.parametrize("sent", [
    HERMES,
    req(b"POST " + SUSPEND + b" HTTP/1.1", b"connection: close\r\nHOST: flaps\r\ncontent-length:   0\r\n"),
    req(b"POST " + SUSPEND + b" HTTP/1.1", b"X-Client: client-text-7f3a\r\nHost: elsewhere\r\n"),
    req(b"POST " + SUSPEND + b" HTTP/1.1", b""),
], ids=["stock Hermes", "headers in another order and case", "other headers, no length", "no headers"])
def test_the_one_suspend_is_forwarded_as_the_proxys_own_bytes_and_the_answer_relayed(run, sent):
    proxy, fake = run()
    assert proxy.ask(sent) == bw.FLY_OK
    assert fake.got == [HERMES]  # Hermes's four lines, built from the proxy's env: no byte of the client's
    lines = wait_for_lines(proxy, 1)
    assert lines == ["av-box: fly-proxy forwarded status=200"]


def test_a_head_of_exactly_4096_bytes_passes_and_one_byte_more_is_400(run):
    proxy, fake = run()
    pad = 4096 - len(HERMES) - len(b"X-Pad: \r\n")
    exact = req(b"POST " + SUSPEND + b" HTTP/1.1", HEADERS + b"X-Pad: " + b"p" * pad + b"\r\n")
    assert len(exact) == 4096
    assert proxy.ask(exact) == bw.FLY_OK and fake.got == [HERMES]
    over = req(b"POST " + SUSPEND + b" HTTP/1.1", HEADERS + b"X-Pad: " + b"p" * (pad + 1) + b"\r\n")
    assert proxy.ask(over).startswith(b"HTTP/1.1 400 ")
    assert fake.got == [HERMES]


def test_flys_answer_is_relayed_as_it_is_and_cut_at_64_kb(run):
    proxy, fake = run(answer=b"HTTP/1.1 404 Not Found\r\nContent-Length: 70000\r\n\r\n" + b"n" * 70000)
    got = proxy.ask(HERMES)
    assert len(got) == 65536 and got.startswith(b"HTTP/1.1 404 Not Found\r\n")
    assert wait_for_lines(proxy, 1) == ["av-box: fly-proxy forwarded status=404"]


@pytest.mark.parametrize("fly", [None, "close", "silent"], ids=["no socket", "closes unanswered", "never answers"])
def test_fly_not_answering_is_502(run, fly):
    proxy, fake = run({"ANSWER_SECONDS": SHORT}, fly=fly)
    t0 = time.monotonic()
    got = proxy.ask(HERMES)
    assert time.monotonic() - t0 < 3.0
    assert got.startswith(b"HTTP/1.1 502 Bad Gateway\r\n"), got
    wait_for_line(proxy, "av-box: fly-proxy forwarded status=none")
    if fake is not None:
        assert fake.got == [HERMES]
    assert_lines_are_fixed(proxy.err())


# --- every other request: 403, and nothing reaches Fly's socket ------------------------------------------------------

POST = b"POST "
V11 = b" HTTP/1.1"
REFUSED = [
    ("GET on the suspend path", req(b"GET " + SUSPEND + V11), "GET", "suspend-other"),
    ("DELETE on the suspend path", req(b"DELETE " + SUSPEND + V11), "DELETE", "suspend-other"),
    ("PUT on the suspend path", req(b"PUT " + SUSPEND + V11), "PUT", "suspend-other"),
    ("POST stop", req(POST + MACHINE_PATH + b"/stop" + V11), "POST", "machine-other"),
    ("POST start", req(POST + MACHINE_PATH + b"/start" + V11), "POST", "machine-other"),
    ("POST exec", req(POST + MACHINE_PATH + b"/exec" + V11), "POST", "machine-other"),
    ("POST the machine's own path", req(POST + MACHINE_PATH + V11), "POST", "machine-other"),
    ("POST the app's machines", req(POST + APP_PATH + b"/machines" + V11), "POST", "app-other"),
    ("POST the app's volumes", req(POST + APP_PATH + b"/volumes" + V11), "POST", "app-other"),
    ("another machine id", req(POST + APP_PATH + b"/machines/0a1b2c3d4e5f/suspend" + V11), "POST", "app-other"),
    ("a machine id this one begins", req(POST + MACHINE_PATH + b"0/suspend" + V11), "POST", "app-other"),
    ("another app", req(POST + b"/v1/apps/other-app/machines/" + MACHINE.encode() + b"/suspend" + V11), "POST", "other"),
    ("an app name this one begins", req(POST + APP_PATH + b"x/machines/" + MACHINE.encode() + b"/suspend" + V11),
     "POST", "other"),
    ("a query string", req(POST + SUSPEND + b"?force=true" + V11), "POST", "machine-other"),
    ("a trailing slash", req(POST + SUSPEND + b"/" + V11), "POST", "machine-other"),
    ("a doubled slash", req(POST + MACHINE_PATH + b"//suspend" + V11), "POST", "machine-other"),
    ("percent-encoding", req(POST + MACHINE_PATH + b"/%73uspend" + V11), "POST", "machine-other"),
    ("an absolute-URI request line", req(POST + b"http://flaps" + SUSPEND + V11), "POST", "other"),
    ("HTTP/1.0", req(POST + SUSPEND + b" HTTP/1.0"), "POST", "suspend-other"),
    ("Content-Length 1 with a body", req(POST + SUSPEND + V11, b"Host: flaps\r\nContent-Length: 1\r\n", b"x"),
     "POST", "suspend-other"),
    ("Content-Length 1, the body not sent", req(POST + SUSPEND + V11, b"Host: flaps\r\nContent-Length: 1\r\n"),
     "POST", "suspend-other"),
    ("two Content-Length 0", req(POST + SUSPEND + V11, b"Content-Length: 0\r\nContent-Length: 0\r\n"),
     "POST", "suspend-other"),
    ("Transfer-Encoding chunked", req(POST + SUSPEND + V11, b"Host: flaps\r\nTransfer-Encoding: chunked\r\n",
                                      b"0\r\n\r\n"), "POST", "suspend-other"),
    ("Transfer-Encoding chunked, no body", req(POST + SUSPEND + V11, b"Transfer-Encoding: chunked\r\n"),
     "POST", "suspend-other"),
    ("two requests in one write", HERMES + HERMES, "POST", "suspend-other"),
    ("a body with no length", HERMES + b"{}", "POST", "suspend-other"),
    ("a folded header", req(POST + SUSPEND + V11, b"Host: flaps\r\n Content-Length: 5\r\n"), "POST", "suspend-other"),
    ("a header with no colon", req(POST + SUSPEND + V11, b"Host flaps\r\n"), "POST", "suspend-other"),
    ("a NUL in a header", req(POST + SUSPEND + V11, b"Host: fl\x00aps\r\n"), "POST", "suspend-other"),
    ("a lowercase method", req(b"post " + SUSPEND + V11), "other", "suspend-other"),
    ("a method of 17 letters", req(b"P" * 17 + b" " + SUSPEND + V11), "other", "suspend-other"),
    ("a method of 16 letters", req(b"P" * 16 + b" " + SUSPEND + V11), "P" * 16, "suspend-other"),
]


@pytest.mark.parametrize("name, sent, method, path_class", REFUSED, ids=[r[0] for r in REFUSED])
def test_every_other_request_is_403_and_nothing_reaches_flys_socket(run, name, sent, method, path_class):
    proxy, fake = run()
    got = proxy.ask(sent)
    assert got.startswith(b"HTTP/1.1 403 Forbidden\r\n"), got
    assert got.endswith(b'\r\n\r\n{"error":"av-box: only suspend of this machine is allowed"}')
    assert b"Connection: close\r\n" in got
    assert wait_for_lines(proxy, 1) == [f"av-box: fly-proxy refused method={method} path={path_class}"]
    assert fake.got == []
    # The log never holds the raw path: it is the agent's text.
    target = sent.split(b"\r\n", 1)[0].split(b" ")[1] if sent.count(b" ") >= 2 else b""
    if target:
        assert target.decode("latin-1") not in proxy.err()


#: Heads the proxy cannot read as one HTTP request: 400 (spec v2, section 2, proxy step 2).
UNREADABLE = [
    ("a head over 4096 bytes", req(POST + SUSPEND + V11, HEADERS + b"X-Pad: " + b"p" * 5000 + b"\r\n")),
    ("a client that sends nothing", b""),
    ("a client that stops midway", HERMES[:30]),
    ("a client that closes early", HERMES[:30]),
    ("a request line of two parts", req(POST + SUSPEND)),
    ("a request line of four parts", req(POST + SUSPEND + V11 + b" x")),
    ("a doubled space", req(b"POST  " + SUSPEND + V11)),
    ("a NUL in the request line", req(POST + SUSPEND + b"\x00" + V11)),
    ("a high byte in the request line", req(POST + SUSPEND + b"\xc3\xa9" + V11)),
    ("a tab in the request line", req(b"POST\t" + SUSPEND + V11)),
    ("bare LF line ends", POST + SUSPEND + V11 + b"\nHost: flaps\n\r\n\r\n"),
    ("a version that is not HTTP/1.x", req(POST + SUSPEND + b" HTTP/2.0")),
    ("no version at all", req(POST + SUSPEND + b" flaps")),
]
#: The three of them that wait out the head's bound or have gone: the rest are answered at once.
WAITS = ("a client that sends nothing", "a client that stops midway", "a client that closes early")


@pytest.mark.parametrize("how, sent", UNREADABLE, ids=[u[0] for u in UNREADABLE])
def test_a_head_that_does_not_read_as_one_request_is_400_and_nothing_reaches_flys_socket(run, how, sent):
    """Spec v2, one rule: a head the proxy cannot read as one HTTP request is 400 (a client that has gone gets no
    answer), its line `refused method=other path=other`; nothing reaches Fly's socket, and the loop goes on."""
    proxy, fake = run({"HEAD_SECONDS": SHORT})
    t0 = time.monotonic()
    got = proxy.ask(sent, shut=how == "a client that closes early")
    assert time.monotonic() - t0 < 3.0  # the bound, not a real 5 s
    if how == "a client that closes early":
        assert got == b""
    else:
        assert got.startswith(b"HTTP/1.1 400 Bad Request\r\n") and b"Connection: close\r\n" in got, got
    assert wait_for_lines(proxy, 1) == ["av-box: fly-proxy refused method=other path=other"]
    assert fake.got == []
    parts = sent.split(b"\r\n", 1)[0].split(b" ")
    if len(parts) > 1 and parts[1]:  # the log never holds the raw path
        assert parts[1].decode("latin-1") not in proxy.err()
    assert proxy.ask(HERMES) == bw.FLY_OK and fake.got == [HERMES]  # and the loop goes on


def test_a_client_gone_before_its_answer_changes_nothing(run):
    proxy, fake = run({"HEAD_SECONDS": SHORT})
    conn = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    conn.connect(str(proxy.path))
    conn.sendall(HERMES[:20])
    conn.close()
    assert proxy.ask(HERMES) == bw.FLY_OK
    assert fake.got == [HERMES] and proxy.proc.poll() is None


def test_one_proxy_refuses_every_case_in_a_row_then_still_forwards_the_one(run):
    proxy, fake = run({"HEAD_SECONDS": SHORT})
    for name, sent, method, path_class in REFUSED:
        assert proxy.ask(sent).startswith(b"HTTP/1.1 403 "), name
    for name, sent in UNREADABLE:
        if name not in WAITS:
            assert proxy.ask(sent).startswith(b"HTTP/1.1 400 "), name
    assert fake.got == []
    assert proxy.ask(HERMES) == bw.FLY_OK and fake.got == [HERMES]
    lines = wait_for_lines(proxy, len(REFUSED) + len(UNREADABLE) - len(WAITS) + 1)
    assert lines[-1] == "av-box: fly-proxy forwarded status=200"
    assert_lines_are_fixed(proxy.err())


def test_no_client_input_ends_the_proxy(run):
    """Seeded random heads (some with a blank line, some with CRs, NULs and high bytes), each sent with the write side
    closed: every one is answered 400 or 403 or not at all, none reaches Fly's socket, every line is a fixed one, and
    the proxy still forwards the one request after them all."""
    proxy, fake = run({"HEAD_SECONDS": SHORT})
    rng = random.Random(20261203)
    alphabet = b"POST /v1apps:\r\n \t\x00\xff%?" + SUSPEND
    for _ in range(150):
        size = rng.choice([0, 1, 5, 40, 300, 4095, 4097, 6000])
        sent = bytes(rng.choice(alphabet) for _ in range(size))
        if rng.random() < 0.5:
            sent += b"\r\n\r\n" + bytes(rng.choice(alphabet) for _ in range(rng.choice([0, 3])))
        got = proxy.ask(sent, shut=True)
        assert got == b"" or got.startswith((b"HTTP/1.1 400 ", b"HTTP/1.1 403 ")), got[:80]
    assert proxy.proc.poll() is None and fake.got == []
    assert proxy.ask(HERMES) == bw.FLY_OK and fake.got == [HERMES]
    assert_lines_are_fixed(proxy.err())


def test_an_exception_in_one_connection_is_one_line_and_the_loop_goes_on(folder):
    """A fault inside the handling of one connection (here: the answer's parse raises, as a stand-in for any bug) is
    caught, logged as its type alone, and the next connection is served."""
    script = folder / "faulty_proxy.py"
    script.write_text(FLY_PROXY.read_text().replace(
        "        answer = self.forward()\n",
        "        answer = self.forward()\n        if not hasattr(self, 'once'):\n            self.once = 1\n"
        "            raise UnicodeDecodeError('ascii', b'client-text-9q', 0, 1, 'client-text-9q')\n", 1))
    assert script.read_text() != FLY_PROXY.read_text()
    fake = bw.FakeFly(folder / "real.sock")
    try:
        launch = folder / "launch.py"
        launch.write_text(LAUNCH)
        proxy = RunningProxy(folder, command=[sys.executable, "-I", str(launch), str(script),
                                              json.dumps({"REAL_SOCKET": str(folder / "real.sock")})])
        try:
            assert proxy.ask(HERMES) == b""
            assert proxy.ask(HERMES) == bw.FLY_OK
            lines = wait_for_lines(proxy, 2)
            assert lines[0] == "[fly-proxy] a connection failed: UnicodeDecodeError"
            assert "client-text" not in proxy.err()
        finally:
            proxy.stop()
    finally:
        fake.close()


# --- the process ------------------------------------------------------------------------------------------------------

def test_sigterm_ends_the_proxy_with_0(run):
    proxy, _fake = run()
    assert proxy.ask(HERMES) == bw.FLY_OK  # it is serving
    proxy.proc.send_signal(signal.SIGTERM)
    assert proxy.proc.wait(timeout=5) == 0


@pytest.mark.parametrize("env", [{}, {"FLY_APP_NAME": APP}, {"FLY_APP_NAME": "Bad_App", "FLY_MACHINE_ID": MACHINE},
                                 {"FLY_APP_NAME": APP, "FLY_MACHINE_ID": "e7843d2c0f1a98\n"}],
                         ids=["neither", "no machine", "a misshapen app", "a machine with a newline"])
def test_without_both_names_in_shape_the_proxy_exits_1_and_serves_nothing(run, env):
    proxy, fake = run(env={"PATH": "/usr/bin:/bin", **env})
    assert proxy.proc.wait(timeout=10) == 1
    assert proxy.lines() == ["[fly-proxy] FLY_APP_NAME or FLY_MACHINE_ID is missing or misshapen"]
    with pytest.raises(ConnectionRefusedError):
        proxy.ask(HERMES)
    assert fake.got == []


def test_the_proxy_runs_isolated_and_imports_nothing_from_its_folder(folder):
    """As the supervisor starts it (`python3 -I fly_proxy.py`, descriptor 3): a socket.py planted beside the script is
    imported without -I (the control) and never with it. Unchanged, REAL_SOCKET is /run/av-fly/real.sock, which this
    machine does not have: the one request is 502."""
    if os.path.exists("/run/av-fly/real.sock"):
        pytest.skip("this machine has a /run/av-fly/real.sock")
    box = folder / "box"
    box.mkdir()
    shutil.copy(FLY_PROXY, box / "fly_proxy.py")
    marker = folder / "imported"
    (box / "socket.py").write_text(f"import pathlib\npathlib.Path({str(marker)!r}).write_text(__name__)\n"
                                   "raise ImportError('planted')\n")
    plain = RunningProxy(folder, command=[sys.executable, str(box / "fly_proxy.py")])
    assert plain.proc.wait(timeout=10) != 0 and marker.exists()  # the control: reachable without -I
    marker.unlink()
    (folder / "p.sock").unlink()
    isolated = RunningProxy(folder, command=[sys.executable, "-I", str(box / "fly_proxy.py")])
    try:
        assert isolated.ask(HERMES).startswith(b"HTTP/1.1 502 ")
        assert not marker.exists()
        assert "av-box: fly-proxy forwarded status=none" in isolated.lines()
    finally:
        assert isolated.stop() == 0


# --- the source ------------------------------------------------------------------------------------------------------

def test_the_proxys_paths_bounds_and_shapes_are_constants_and_match_the_supervisors(monkeypatch):
    for name in ["REAL_SOCKET", "HEAD_MAX", "HEAD_SECONDS", "ANSWER_MAX", "ANSWER_SECONDS", "LISTEN_FD"]:
        monkeypatch.setenv(name, "1")
    proxy = load_proxy()
    assert proxy.REAL_SOCKET == "/run/av-fly/real.sock" and proxy.LISTEN_FD == 3
    assert (proxy.HEAD_MAX, proxy.HEAD_SECONDS, proxy.ANSWER_MAX, proxy.ANSWER_SECONDS) == (4096, 5.0, 65536, 10.0)
    src = FLY_PROXY.read_text()
    for const in ["REAL_SOCKET", "LISTEN_FD", "HEAD_MAX", "HEAD_SECONDS", "ANSWER_MAX", "ANSWER_SECONDS", "CLOCK"]:
        assigned = re.findall(rf"^{const}\s*=.*$", src, re.M)
        assert len(assigned) == 1 and "environ" not in assigned[0] and "getenv" not in assigned[0], const
    assert src.count("os.environ") == 2 and src.count("getenv") == 0  # the two names, read once in main
    spec = importlib.util.spec_from_file_location("av_test_fly_sup", BOX / "supervisor.py")
    sup = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(sup)
    assert proxy.REAL_SOCKET == sup.FLY_REAL and proxy.LISTEN_FD == sup.FLY_PROXY_FD
    assert proxy.APP_SHAPE.pattern == sup.FLY_APP_SHAPE.pattern
    assert proxy.MACHINE_SHAPE.pattern == sup.FLY_MACHINE_SHAPE.pattern


def test_the_proxy_is_standard_library_only_and_opens_no_other_path():
    src = FLY_PROXY.read_text()
    imported = set(re.findall(r"^import (\w+)", src, re.M)) | set(re.findall(r"^from (\w+)", src, re.M))
    assert imported == {"errno", "os", "re", "signal", "socket", "sys", "time"}
    assert "open(" not in src.replace("socket.socket(", "")  # no file is opened
    assert src.count(".connect(") == 1 and "real.connect(REAL_SOCKET)" in src  # one route
    assert "AF_INET" not in src and "subprocess" not in src and "exec" not in src.replace("exec_module", "")


# --- the image -------------------------------------------------------------------------------------------------------

def test_the_image_copies_the_proxy_beside_the_supervisor_root_owned_as_the_supervisor_is():
    found = _entry.instructions(DOCKERFILE.read_text())

    def copy_of(name):
        hits = [(i, args.split()) for i, (keyword, args) in enumerate(found)
                if keyword == "COPY" and args.split()[-1] == f"/opt/av-box/{name}"]
        assert len(hits) == 1, (name, hits)
        return hits[0]

    sup_at, sup_args = copy_of("supervisor.py")
    at, args = copy_of("fly_proxy.py")
    assert args == ["--chown=root:root", "--chmod=0755", "box-image/fly_proxy.py", "/opt/av-box/fly_proxy.py"]
    assert [a for a in args if a.startswith("--")] == [a for a in sup_args if a.startswith("--")]
    # /opt/av-box is made root's in the build's first step, before anything is copied beside the supervisor.
    made = [i for i, (keyword, a) in enumerate(found)
            if keyword == "RUN" and "install -d -o root -g root -m 0755 /opt/av-box " in a]
    assert len(made) == 1 and made[0] < sup_at < at
    users = [(i, a.strip()) for i, (keyword, a) in enumerate(found) if keyword == "USER"]
    assert users and all(user in ("root", "0", "root:root") for i, user in users if i < at)
    entry = [i for i, (keyword, _a) in enumerate(found) if keyword == "ENTRYPOINT"]
    assert at < entry[-1]


def test_the_supervisor_runs_the_proxy_where_the_image_puts_it_with_the_interpreter_the_build_checks():
    spec = importlib.util.spec_from_file_location("av_test_fly_sup_cmd", BOX / "supervisor.py")
    sup = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(sup)
    assert sup.fly_proxy_command() == ["/usr/bin/python3", "-I", "/opt/av-box/fly_proxy.py"]
    assert sup.FLY_PROXY_PYTHON == _entry.entrypoint()[0]  # the root interpreter the build checks (test_entrypoint.py)
