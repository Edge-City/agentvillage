"""Apply the relay freeze patch to the image's Hermes at build time (the Dockerfile runs this as root).

Usage: /usr/bin/python3 -I patch_relay_freeze.py <hermes-agent>/gateway/relay/ws_transport.py

The fault. The control plane suspends a quiet box from outside, with its relay web socket open. The relay drops the
socket while the box is frozen, so nothing tells the box. Resumed, Hermes takes the dead socket for a live one until its
keepalive gives up: what was left of the 30 s ping interval, the 60 s pong timeout (gateway/relay/ws_transport.py
`_dial_and_start`), the web socket library's 10 s close timeout and the 1 s reconnect backoff, 71 to 101 s in all. The
message that woke the box waits all that time. Those timers do not run while the box is frozen, because a suspend stops
the guest's monotonic clock; its wall clock follows the host (Hermes measured both on Fly: gateway/run_shutdown.py
`_scale_to_zero_await_freeze_gap`). Hermes's own self-sleep closes the socket first and has no such wait.

The patch. While a relay socket is open, one task reads both clocks once a second. When the wall clock has moved over
2 s more than the monotonic clock since the last reading, the box was frozen: the task aborts the socket (no closing
handshake, nobody is there to answer it), and Hermes's own reader and reconnect supervisor dial again after their usual
1 s. A busy or stalled gateway moves both clocks alike and is never taken for a freeze. The wall clock set forward by
over 2 s on an awake box costs one reconnect. Nothing else in Hermes changes: the keepalive stays as it is.

Prints one line, relay_freeze_patch=<word>. Exit 0 only for `applied`: a build fails on anything else, so a Hermes whose
anchors moved (anchor-missing, anchor-twice), a base already patched (already-applied: a fresh image is never
pre-patched), a foreign patch, a missing file or a failed write never yields an image. The patched text must compile
before it is written (compile-failed otherwise). The file is replaced whole (a temp file beside it, then a rename) and
keeps its mode and owner. Standard library only.
"""

import os
import sys

#: In the one comment the patch adds inside `_dial_and_start`: what marks the file as patched.
MARKER = "agentvillage overlay patch: redial at once after a suspend"

HELPER_NAME = "_av_abort_after_freeze"

#: The transport class's head (gateway/relay/ws_transport.py:308 at v2026.9.24). Exactly once.
CLASS_ANCHOR = "class WebSocketRelayTransport:\n"

#: The reader's start in `_dial_and_start` (:444 at v2026.9.24), once per dial. Exactly once.
READER_ANCHOR = '        self._reader = asyncio.create_task(self._read_loop(), name="relay-ws-reader")\n'

HELPER = '''# agentvillage overlay (box-image/patch_relay_freeze.py), not upstream: the longest the wall clock may run ahead of
# the monotonic clock between two readings, and the time between readings.
_AV_FREEZE_JUMP_S = 2.0
_AV_FREEZE_TICK_S = 1.0


async def _av_abort_after_freeze(ws: Any) -> None:
    """agentvillage overlay (box-image/patch_relay_freeze.py), not upstream.

    Abort ``ws`` when this machine was suspended under it: the relay dropped it meanwhile, and the keepalive would need
    71 to 101 s to notice. A suspend stops the monotonic clock and not the wall clock. The reader then ends as on any
    lost connection and arms the reconnect supervisor."""
    import time

    wall, mono = time.time(), time.monotonic()
    while True:
        await asyncio.sleep(_AV_FREEZE_TICK_S)
        wall_now, mono_now = time.time(), time.monotonic()
        frozen = (wall_now - wall) - (mono_now - mono)
        wall, mono = wall_now, mono_now
        if frozen > _AV_FREEZE_JUMP_S:
            logger.info("relay: this machine was suspended for %.0fs; dropping the old connection to dial again", frozen)
            ws.transport.abort()
            return


'''

WATCH = (
    "        # " + MARKER + ". The watch ends with this socket's reader.\n"
    "        av_watch = asyncio.create_task(" + HELPER_NAME + "(self._ws), name=\"relay-ws-freeze-watch\")\n"
    "        self._reader.add_done_callback(lambda _reader: av_watch.cancel())\n"
)


def patch_source(source):
    """(new source, word): all or nothing."""
    if MARKER in source or HELPER_NAME in source:
        ours = (source.count(HELPER + CLASS_ANCHOR) == 1 and source.count(READER_ANCHOR + WATCH) == 1
                and source.count(MARKER) == 1 and source.count(HELPER_NAME) == 2)
        return source, "already-applied" if ours else "foreign-patch"
    counts = [source.count(anchor) for anchor in (CLASS_ANCHOR, READER_ANCHOR)]
    if 0 in counts:
        return source, "anchor-missing"
    if counts != [1, 1]:
        return source, "anchor-twice"
    return (source.replace(CLASS_ANCHOR, HELPER + CLASS_ANCHOR, 1)
            .replace(READER_ANCHOR, READER_ANCHOR + WATCH, 1)), "applied"


def patch_file(path):
    """The word for the file at `path`; writes only for `applied`."""
    if not os.path.isfile(path):
        return "transport-not-found"
    path = os.path.realpath(path)
    try:
        with open(path, encoding="utf-8", newline="") as handle:
            source = handle.read()
    except (OSError, UnicodeDecodeError):
        return "write-failed"
    patched, word = patch_source(source)
    if word != "applied":
        return word
    try:
        compile(patched, path, "exec", dont_inherit=True)
    except (SyntaxError, ValueError):
        return "compile-failed"
    tmp = os.path.join(os.path.dirname(path), "." + os.path.basename(path) + "." + str(os.getpid()) + ".av-tmp")
    try:
        info = os.stat(path)
        with open(tmp, "w", encoding="utf-8", newline="") as handle:
            handle.write(patched)
        os.chmod(tmp, info.st_mode & 0o7777)
        if os.geteuid() == 0:
            os.chown(tmp, info.st_uid, info.st_gid)
        os.replace(tmp, path)
    except OSError:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        return "write-failed"
    return word


def main(argv):
    if len(argv) != 2:
        print("usage: patch_relay_freeze.py <gateway/relay/ws_transport.py>", file=sys.stderr)
        return 64
    word = patch_file(argv[1])
    print("relay_freeze_patch=" + word)
    if word != "applied":
        print("error: the relay freeze patch was not applied (" + word + "); see box-image/README.md, "
              "\"The relay freeze patch\"", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
