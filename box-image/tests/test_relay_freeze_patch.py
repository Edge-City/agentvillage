"""The relay freeze patch (box-image/patch_relay_freeze.py): a box suspended with its relay web socket open drops that
socket and dials again as soon as it wakes.

Two halves. The first runs everywhere: how the Dockerfile carries the patch, the patch on an excerpt of the Hermes file it
edits, and the watch itself on a made-up clock. The second is Hermes-backed (AV_HERMES_JOBAPI_TEST_DIR, the pinned checkout,
and AV_HERMES_TEST_PYTHON, an interpreter that can import its relay client and websockets) and skips without them: the
real transport against a relay on this machine, patched and not.
"""
import importlib.util
import logging
import os
import re
import shutil
import stat
import subprocess
import sys
import textwrap
import time
from pathlib import Path
from typing import Any

import pytest

BOX = Path(__file__).resolve().parents[1]
SCRIPT = BOX / "patch_relay_freeze.py"
FIXTURE = Path(__file__).resolve().parent / "fixtures" / "hermes_relay_ws_transport.v2026.9.24.py.fixture"
IN_IMAGE = "/opt/av-box/build/patch_relay_freeze.py"


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


patch = _load("box_patch_relay_freeze", SCRIPT)
_entry = _load("box_entrypoint_tests_rf", Path(__file__).with_name("test_entrypoint.py"))


# ---- how the image carries it -----------------------------------------------------------------------------------------

def test_the_build_copies_the_script_root_owned_and_runs_it_last_before_the_bytecode():
    found = _entry.instructions((BOX / "Dockerfile").read_text())
    runs = [i for i, (keyword, args) in enumerate(found) if keyword == "RUN" and IN_IMAGE in args]
    copies = [i for i, (keyword, args) in enumerate(found) if keyword == "COPY" and args.split()[-1] == IN_IMAGE]
    bytecode = [i for i, (keyword, args) in enumerate(found) if keyword == "RUN" and "-m compileall" in args]
    assert len(runs) == len(copies) == len(bytecode) == 1 and copies[0] < runs[0] < bytecode[0]
    assert "--chown=root:root" in found[copies[0]][1] and "box-image/patch_relay_freeze.py" in found[copies[0]][1]
    args = re.sub(r"\s+", " ", found[runs[0]][1])
    # The script's exit status is the step's: `set -eu`, and the call is the last command.
    assert args.startswith("set -eu;")
    assert args.endswith(f'/usr/bin/python3 -I {IN_IMAGE} "$root/gateway/relay/ws_transport.py"')


def test_the_script_reaches_the_build():
    assert "!box-image/patch_relay_freeze.py" in (BOX.parent / ".dockerignore").read_text().splitlines()


# ---- the patch on the file --------------------------------------------------------------------------------------------

def run_script(path):
    proc = subprocess.run([sys.executable, "-I", str(SCRIPT), str(path)], capture_output=True, text=True, timeout=60)
    return proc.returncode, proc.stdout.strip()


def transport_copy(tmp_path, text=None):
    path = tmp_path / "relay" / "ws_transport.py"
    path.parent.mkdir()
    path.write_text(FIXTURE.read_text() if text is None else text, newline="")
    path.chmod(0o644)
    return path


def test_applied_once_mode_kept_then_refused(tmp_path):
    path = transport_copy(tmp_path)
    assert run_script(path) == (0, "relay_freeze_patch=applied")
    patched = path.read_text()
    # Every upstream line is kept, in order: the patch only adds.
    left = iter(patched.splitlines())
    assert all(line in left for line in FIXTURE.read_text().splitlines())
    assert patched.index("self._reader = asyncio") < patched.index("av_watch = asyncio") < patched.index("for platform, bot_id")
    assert stat.S_IMODE(path.stat().st_mode) == 0o644
    assert sorted(os.listdir(path.parent)) == ["ws_transport.py"]
    assert run_script(path) == (1, "relay_freeze_patch=already-applied")
    assert path.read_text() == patched


@pytest.mark.parametrize("edit, word", [
    (lambda t: t.replace('name="relay-ws-reader"', 'name="relay-reader"'), "anchor-missing"),
    (lambda t: t.replace("class WebSocketRelayTransport:", "class RelayTransport:"), "anchor-missing"),
    (lambda t: t.replace(patch.READER_ANCHOR, patch.READER_ANCHOR * 2), "anchor-twice"),
    (lambda t: t + "# " + patch.MARKER + "\n", "foreign-patch"),
    (lambda t: patch.patch_source(t)[0].replace("_AV_FREEZE_JUMP_S = 2.0", "_AV_FREEZE_JUMP_S = 900.0"), "foreign-patch"),
    (lambda t: t + "def (\n", "compile-failed"),
])
def test_anything_unexpected_fails_the_build_and_writes_nothing(tmp_path, edit, word):
    text = edit(FIXTURE.read_text())
    path = transport_copy(tmp_path, text)
    assert run_script(path) == (1, f"relay_freeze_patch={word}")
    assert path.read_text() == text


def test_a_missing_file_fails_the_build(tmp_path):
    assert run_script(tmp_path / "ws_transport.py") == (1, "relay_freeze_patch=transport-not-found")


# ---- the watch, on a made-up clock ------------------------------------------------------------------------------------

class Socket:
    def __init__(self):
        self.aborted = 0
        self.transport = self

    def abort(self):
        self.aborted += 1


def watch(monkeypatch, readings):
    """Run the watch over (wall, monotonic) advances, one per tick; the number of ticks it took and the socket."""
    now = {"wall": 1_000_000.0, "mono": 50.0}
    monkeypatch.setattr(time, "time", lambda: now["wall"])
    monkeypatch.setattr(time, "monotonic", lambda: now["mono"])
    ticks = []

    class Over(Exception):
        pass

    class FakeAsyncio:
        @staticmethod
        async def sleep(seconds):
            assert seconds == 1.0
            if len(ticks) == len(readings):
                raise Over
            wall, mono = readings[len(ticks)]
            ticks.append(1)
            now["wall"] += wall
            now["mono"] += mono

    space = {"asyncio": FakeAsyncio, "logger": logging.getLogger("relay-freeze-test"), "Any": Any}
    exec(patch.HELPER, space)  # noqa: S102 - the patch's own text
    socket = Socket()
    coroutine = space[patch.HELPER_NAME](socket)
    try:
        coroutine.send(None)
    except (StopIteration, Over):
        pass
    return len(ticks), socket.aborted


@pytest.mark.parametrize("frozen", [2.5, 20.0, 815.0, 86_400.0])
def test_a_freeze_aborts_the_socket_at_the_first_reading_after_it(monkeypatch, frozen):
    assert watch(monkeypatch, [(1, 1), (1, 1), (1 + frozen, 1), (1, 1)]) == (3, 1)


@pytest.mark.parametrize("readings", [
    [(1, 1)] * 5,
    [(45, 45), (1, 1), (300, 300)],  # a stalled gateway: both clocks moved
    [(1.9, 1), (1, 1.9), (1.4, 1)] * 5,  # small corrections, never added up
    [(-3600, 1), (1, 1)],  # the wall clock set back
])
def test_an_awake_box_keeps_its_socket(monkeypatch, readings):
    assert watch(monkeypatch, readings) == (len(readings), 0)


# ---- Hermes-backed ----------------------------------------------------------------------------------------------------

HERMES_SRC = os.environ.get("AV_HERMES_JOBAPI_TEST_DIR", "")
HERMES_PY = os.environ.get("AV_HERMES_TEST_PYTHON") or sys.executable
TRANSPORT = "gateway/relay/ws_transport.py"


def _hermes_ready():
    if not HERMES_SRC or not (Path(HERMES_SRC) / TRANSPORT).is_file():
        return False
    probe = subprocess.run([HERMES_PY, "-c", "import websockets, gateway.relay.ws_transport"], cwd=HERMES_SRC,
                           env={**os.environ, "PYTHONPATH": HERMES_SRC}, capture_output=True, timeout=120)
    return probe.returncode == 0


hermes_backed = pytest.mark.skipif(not _hermes_ready(), reason="needs the pinned Hermes checkout "
                                   "(AV_HERMES_JOBAPI_TEST_DIR) and an interpreter that imports its relay client")

#: Dials a relay on this machine, then: the wall clock leaps as after a freeze, or the event loop stalls. Prints the
#: dials the relay saw within 5 s and the message the second one brought.
BOX_CODE = textwrap.dedent('''
    import asyncio, importlib.util, json, sys, time
    path, what = sys.argv[1:3]
    import gateway.relay
    spec = importlib.util.spec_from_file_location("gateway.relay.ws_transport", path)
    module = importlib.util.module_from_spec(spec); sys.modules[spec.name] = module; spec.loader.exec_module(module)
    import websockets
    D = dict(contract_version=1, platform="web", label="Web", max_message_length=16000, supports_draft_streaming=True,
             supports_edit=True, supports_threads=False, markdown_dialect="markdown", len_unit="chars")
    dials, got = [], []

    async def relay(ws):
        dials.append(1); again = len(dials) > 1
        async for text in ws:
            if json.loads(text)["type"] == "hello":
                await ws.send(json.dumps({"type": "descriptor", "descriptor": D}) + "\\n")
                if again:
                    source = dict(platform="web", chat_id="c", chat_type="dm", user_id="u")
                    await ws.send(json.dumps({"type": "inbound", "event": {"text": "waited", "source": source}}) + "\\n")

    async def main():
        server = await websockets.serve(relay, "127.0.0.1", 0)
        box = module.WebSocketRelayTransport(f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}", "web", "b", reconnect=True)
        async def inbound(event): got.append(event.text)
        box.set_inbound_handler(inbound)
        await box.connect(); await box.handshake()
        await asyncio.sleep(1.2)
        if what == "freeze":
            real = time.time; time.time = lambda: real() + 815
        else:
            time.sleep(4)
        await asyncio.sleep(5)
        print("dials", len(dials), "got", ",".join(got) or "-", "connected", box._ws is not None)
        await box.disconnect()
        await asyncio.sleep(0)
        left = [t.get_name() for t in asyncio.all_tasks() if t.get_name().startswith("relay-ws")]
        print("left", ",".join(left) or "-")

    asyncio.run(main())
''')


@hermes_backed
@pytest.mark.parametrize("patched, what, want", [
    (True, "freeze", "dials 2 got waited connected True\nleft -"),
    (True, "stall", "dials 1 got - connected True\nleft -"),
    (False, "freeze", "dials 1 got - connected True\nleft -"),  # the fault: still the old socket
])
def test_the_real_transport_dials_again_after_a_freeze_only(tmp_path, patched, what, want):
    path = tmp_path / "ws_transport.py"
    shutil.copyfile(Path(HERMES_SRC) / TRANSPORT, path)
    if patched:
        assert run_script(path) == (0, "relay_freeze_patch=applied")
    proc = subprocess.run([HERMES_PY, "-c", BOX_CODE, str(path), what], cwd=HERMES_SRC, capture_output=True, text=True,
                          timeout=120, env={**os.environ, "PYTHONPATH": HERMES_SRC, "HERMES_HOME": str(tmp_path / "home")})
    assert proc.returncode == 0, proc.stderr[-2000:]
    assert proc.stdout.strip() == want, proc.stderr[-2000:]
