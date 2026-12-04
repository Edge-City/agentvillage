#!/usr/bin/env python3
"""The suspend-only proxy for the Fly machine socket (v3 O1b): the supervisor's third child.

Stock Hermes suspends its own machine with one HTTP request on the unix socket /.fly/api. Fly mounts that socket
root's, so user hermes cannot open it, and handing it to the agent's group would give the agent's shell the whole
Machines API. So root keeps Fly's socket (the supervisor bind-mounts it onto REAL_SOCKET, in a folder only root can
reach) and puts a socket of its own over /.fly/api, in the gateway user's group. This process serves that socket,
and exactly one request passes:

    POST /v1/apps/<FLY_APP_NAME>/machines/<FLY_MACHINE_ID>/suspend HTTP/1.1

It runs as root, started by the supervisor as `/usr/bin/python3 -I /opt/av-box/fly_proxy.py`, with its listening
socket on descriptor 3 and an env of exactly FLY_APP_NAME, FLY_MACHINE_ID and PATH. One connection at a time, in order:
  1. The request head: at most HEAD_MAX bytes, at most HEAD_SECONDS, until the blank line.
  2. Two refusals, one rule. A head it cannot read as one HTTP request is 400: over HEAD_MAX bytes, not finished in
     HEAD_SECONDS, closed early (a client that has gone gets no answer), a byte outside printable ASCII in the request
     line, or a request line that is not three space-separated parts ending HTTP/1.x. Its line is
     `av-box: fly-proxy refused method=other path=other`. Every head that does read as a request and is not the one
     allowed is 403 with FORBIDDEN_BODY. Allowed, compared as bytes: exactly the request line above, built from this
     process's env; headers in any order and case; Content-Length absent or 0 (once); no Transfer-Encoding; no byte
     after the blank line. A 403's line is `av-box: fly-proxy refused method=<token> path=<class>`: the token is the
     method only when it is 1 to 16 ASCII capitals (else `other`); the class is one of suspend-other, machine-other,
     app-other, other. The raw path is the agent's text and is never written. Neither refusal reaches Fly's socket.
  3. The one allowed request: the proxy writes its own request (the four lines Hermes sends, built from its env; no
     byte from the client goes on) to REAL_SOCKET, reads at most ANSWER_MAX bytes for at most ANSWER_SECONDS, relays
     the answer and closes. One line: `av-box: fly-proxy forwarded status=<3 digits or none>`. No answer: 502.
It reads its env once, opens no other path and has no other route. Any exception around one connection is caught
and logged as one line (the exception's type, never the client's text), and the loop goes on. SIGTERM: exit 0.

Standard library only: it runs from the image's root-owned folder under the root interpreter, isolated (-I).
"""
import errno
import os
import re
import signal
import socket
import sys
import time

#: Fly's own socket, bind-mounted here by the supervisor (FLY_REAL there): a constant of this root-owned file, read from
#: no env variable and no file; only a test points it at its own folder.
REAL_SOCKET = "/run/av-fly/real.sock"
#: The listening socket the supervisor made, bound and listening, handed over as this descriptor.
LISTEN_FD = 3
#: The bounds: the request head, and Fly's answer (Hermes reads at most 64 KB for at most 10 s). A test shortens them.
HEAD_MAX = 4096
HEAD_SECONDS = 5.0
ANSWER_MAX = 65536
ANSWER_SECONDS = 10.0
#: Every deadline is read on this clock.
CLOCK = time.monotonic
#: The shapes the supervisor checks before it starts this process (a test holds the two files' shapes equal).
APP_SHAPE = re.compile(r"[a-z0-9][a-z0-9-]{0,62}")
MACHINE_SHAPE = re.compile(r"[a-z0-9]{1,32}")
METHOD_TOKEN = re.compile(rb"[A-Z]{1,16}")
HEADER_NAME = re.compile(rb"[!#$%&'*+.^_`|~0-9A-Za-z-]+")
#: A request line that reads as one: printable ASCII, three parts, one space apart, the last HTTP/1.x.
REQUEST_LINE = re.compile(rb"[\x21-\x7e]+ [\x21-\x7e]+ HTTP/1\.[0-9]")
STATUS = re.compile(rb"HTTP/1\.[01] ([0-9]{3})(?:[ \r]|\Z)")
BLANK_LINE = b"\r\n\r\n"
FORBIDDEN_BODY = b'{"error":"av-box: only suspend of this machine is allowed"}'


def _answer(status, body):
    return (b"HTTP/1.1 " + status + b"\r\nContent-Type: application/json\r\nContent-Length: "
            + str(len(body)).encode("ascii") + b"\r\nConnection: close\r\n\r\n" + body)


FORBIDDEN = _answer(b"403 Forbidden", FORBIDDEN_BODY)
BAD_REQUEST = _answer(b"400 Bad Request", b'{"error":"av-box: bad request"}')
BAD_GATEWAY = _answer(b"502 Bad Gateway", b'{"error":"av-box: no answer from the machine API"}')


def log(message):
    print(f"[fly-proxy] {message}", file=sys.stderr, flush=True)


def say(line):
    """One of the fixed `av-box: fly-proxy ...` lines (no value from the client, ever)."""
    print(line, file=sys.stderr, flush=True)


def _errname(err):
    return errno.errorcode.get(err.errno, "none") if isinstance(err, OSError) and err.errno else type(err).__name__


class BadHead(Exception):
    """The head was too long, too slow, or the client closed before the blank line."""

    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


def read_head(conn):
    """(the head up to the blank line, the bytes received after it). BadHead when the blank line does not end within
    HEAD_MAX bytes, does not come within HEAD_SECONDS, or the client closes first."""
    deadline = CLOCK() + HEAD_SECONDS
    data = b""
    while True:
        end = data.find(BLANK_LINE)
        if end != -1:
            if end + len(BLANK_LINE) > HEAD_MAX:
                raise BadHead("too-long")
            return data[:end], data[end + len(BLANK_LINE):]
        if len(data) >= HEAD_MAX:
            raise BadHead("too-long")
        left = deadline - CLOCK()
        if left <= 0:
            raise BadHead("slow")
        conn.settimeout(left)
        try:
            chunk = conn.recv(HEAD_MAX + 1 - len(data))  # one byte more than a head may hold: an overlong one shows
        except TimeoutError:
            raise BadHead("slow") from None
        if not chunk:
            raise BadHead("closed")
        data += chunk


def bytes_waiting(conn):
    """True when the client has already sent more (a body, a second request) than the head: a look, nothing read."""
    conn.setblocking(False)
    try:
        return bool(conn.recv(1, socket.MSG_PEEK))
    except (BlockingIOError, InterruptedError):
        return False


def method_token(request_line):
    method = request_line.split(b" ", 1)[0]
    return method.decode("ascii") if METHOD_TOKEN.fullmatch(method) else "other"


def _under(target, prefix):
    return target == prefix or target.startswith(prefix + b"/") or target.startswith(prefix + b"?")


def headers_allowed(lines):
    """Headers in any order and case; Content-Length absent or exactly 0, at most once; no Transfer-Encoding; each line
    a plain `name: value` (no folded line, no stray CR, LF or NUL)."""
    lengths = 0
    for line in lines:
        name, colon, value = line.partition(b":")
        if not colon or not HEADER_NAME.fullmatch(name) or any(c in line for c in (b"\r", b"\n", b"\x00")):
            return False
        name, value = name.lower(), value.strip(b" \t")
        if name == b"transfer-encoding":
            return False
        if name == b"content-length":
            lengths += 1
            if lengths > 1 or value != b"0":
                return False
    return True


class Proxy:
    def __init__(self, app, machine):
        self.app_path = b"/v1/apps/" + app.encode("ascii")
        self.machine_path = self.app_path + b"/machines/" + machine.encode("ascii")
        self.suspend_path = self.machine_path + b"/suspend"
        self.allowed_line = b"POST " + self.suspend_path + b" HTTP/1.1"
        #: What reaches Fly's socket, always: Hermes's own four lines, from this process's env alone.
        self.request = self.allowed_line + b"\r\nHost: flaps\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"

    def path_class(self, request_line):
        """Which part of the API the refused request named, as one of four words: never the path itself."""
        parts = request_line.split(b" ")
        target = parts[1] if len(parts) == 3 else b""
        if target == self.suspend_path:
            return "suspend-other"
        if _under(target, self.machine_path):
            return "machine-other"
        if _under(target, self.app_path):
            return "app-other"
        return "other"

    def allowed(self, head, after):
        """True for exactly the one request: nothing after the blank line, the request line equal as bytes, and the
        headers allowed."""
        lines = head.split(b"\r\n")
        return not after and lines[0] == self.allowed_line and headers_allowed(lines[1:])

    def forward(self):
        """Write this process's own request to REAL_SOCKET and read the answer (at most ANSWER_MAX bytes, at most
        ANSWER_SECONDS in all). The bytes read, maybe none."""
        deadline = CLOCK() + ANSWER_SECONDS
        data = b""
        real = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            real.settimeout(ANSWER_SECONDS)
            real.connect(REAL_SOCKET)
            real.settimeout(max(deadline - CLOCK(), 0.001))
            real.sendall(self.request)
            while len(data) < ANSWER_MAX:
                left = deadline - CLOCK()
                if left <= 0:
                    break
                real.settimeout(left)
                chunk = real.recv(ANSWER_MAX - len(data))
                if not chunk:
                    break
                data += chunk
        except OSError as err:  # TimeoutError included
            log(f"the machine API did not answer in full: {_errname(err)}")
        finally:
            real.close()
        return data

    def serve(self, conn):
        """One connection, start to end."""
        try:
            head, after = read_head(conn)
        except BadHead as bad:
            say("av-box: fly-proxy refused method=other path=other")
            if bad.reason != "closed":  # a client that has gone is owed no answer
                send(conn, BAD_REQUEST)
            return
        request_line = head.split(b"\r\n", 1)[0]
        if not REQUEST_LINE.fullmatch(request_line):
            say("av-box: fly-proxy refused method=other path=other")
            send(conn, BAD_REQUEST)
            return
        if not after and bytes_waiting(conn):
            after = b"more"
        if not self.allowed(head, after):
            say(f"av-box: fly-proxy refused method={method_token(request_line)} path={self.path_class(request_line)}")
            send(conn, FORBIDDEN)
            return
        answer = self.forward()
        status = STATUS.match(answer)
        say(f"av-box: fly-proxy forwarded status={status.group(1).decode('ascii') if status else 'none'}")
        send(conn, answer if answer else BAD_GATEWAY)


def send(conn, data):
    """The answer, where it can still be written; then the write side closed. A client already gone is no fault."""
    try:
        conn.settimeout(HEAD_SECONDS)
        conn.sendall(data)
        conn.shutdown(socket.SHUT_WR)
    except OSError:
        pass


def _on_term(_signum, _frame):
    sys.exit(0)


def main():
    signal.signal(signal.SIGTERM, _on_term)
    app, machine = os.environ.get("FLY_APP_NAME", ""), os.environ.get("FLY_MACHINE_ID", "")  # the one read of the env
    if not (APP_SHAPE.fullmatch(app) and MACHINE_SHAPE.fullmatch(machine)):
        log("FLY_APP_NAME or FLY_MACHINE_ID is missing or misshapen")
        return 1
    try:
        listener = socket.socket(fileno=LISTEN_FD)
    except OSError as err:
        log(f"no listening socket on descriptor {LISTEN_FD}: {_errname(err)}")
        return 1
    if listener.family != socket.AF_UNIX or listener.type != socket.SOCK_STREAM:
        log(f"descriptor {LISTEN_FD} is not a unix-domain stream socket")
        return 1
    listener.settimeout(None)
    proxy = Proxy(app, machine)
    while True:
        try:
            conn, _address = listener.accept()
        except OSError as err:
            log(f"accept failed: {_errname(err)}")
            if err.errno in (errno.EBADF, errno.ENOTSOCK, errno.EINVAL):
                return 1  # no listener any more: exit, and the supervisor writes the line
            time.sleep(0.05)
            continue
        try:
            proxy.serve(conn)
        except Exception as err:  # noqa: BLE001 - no client input may end the loop
            log(f"a connection failed: {type(err).__name__}")
        finally:
            conn.close()


if __name__ == "__main__":
    sys.exit(main())
