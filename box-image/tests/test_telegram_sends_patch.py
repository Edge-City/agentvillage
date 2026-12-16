"""The Telegram sends patch's behaviour (box-image/patch_telegram_sends.py, install/hermes_runtime_patches.ts).

The excerpt of Hermes v2026.9.24's tools/send_message_senders.py (install/tests/fixtures/, held to the pinned checkout
by install/tests/telegram_relay_pilot.test.ts) is patched by the port and executed with stand-ins for the three Hermes
modules it imports, and the real python-telegram-bot (22.8, Hermes's pin) builds and sends through the Bot it returns.
A local stand-in Bot API on 127.0.0.1 records each request (no network). The byte form of the patch, its words and
its parity with the TS are in the TS test.
"""

from __future__ import annotations

import asyncio
import enum
import http.server
import importlib.util
import json
import logging
import sys
import threading
import types
from pathlib import Path

import pytest

telegram = pytest.importorskip("telegram")

BOX = Path(__file__).resolve().parents[1]
REPO = BOX.parent
EXCERPT = REPO / "install" / "tests" / "fixtures" / "hermes_send_message_senders.v2026.9.24.py.fixture"
SPEC = importlib.util.spec_from_file_location("box_patch_telegram_sends", BOX / "patch_telegram_sends.py")
port = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(port)

RELAY = "relay-made-up-" + "q1W2" * 8
MESSAGE = {"message_id": 7, "date": 0, "chat": {"id": 1, "type": "private"}, "text": "hi"}


class StandIn(http.server.BaseHTTPRequestHandler):
    seen: list = []

    def do_POST(self):  # noqa: N802
        length = int(self.headers.get("Content-Length") or 0)
        self.rfile.read(length)
        StandIn.seen.append(self.path)
        method = self.path.rsplit("/", 1)[-1]
        result = {"getMe": {"id": 1, "is_bot": True, "first_name": "b", "username": "b_bot"},
                  "sendMessage": MESSAGE,
                  "getFile": {"file_id": "f", "file_unique_id": "u", "file_path": "photos/f.jpg"}}.get(method, True)
        body = json.dumps({"ok": True, "result": result}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_args):
        pass


@pytest.fixture()
def stand_in():
    StandIn.seen = []
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), StandIn)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}/approval-relay/pilot"
    finally:
        server.shutdown()
        server.server_close()


class Platform(enum.Enum):
    TELEGRAM = "telegram"


def senders(monkeypatch, extra, *, patched=True, load_fails=False):
    """The excerpt (patched by the port, or upstream's) executed with stand-in Hermes modules; its namespace."""
    def load_gateway_config():
        if load_fails:
            raise RuntimeError("config.yaml unreadable")
        return types.SimpleNamespace(platforms={Platform.TELEGRAM: types.SimpleNamespace(extra=dict(extra))})

    modules = {
        "agent": types.ModuleType("agent"),
        "agent.redact": types.SimpleNamespace(redact_sensitive_text=lambda text, **_: text),
        "gateway": types.ModuleType("gateway"),
        "gateway.config": types.SimpleNamespace(Platform=Platform, load_gateway_config=load_gateway_config),
        "gateway.platforms": types.ModuleType("gateway.platforms"),
        "gateway.platforms.base": types.SimpleNamespace(resolve_proxy_url=lambda *a, **k: None),
    }
    for name, module in modules.items():
        monkeypatch.setitem(sys.modules, name, module)
    source = EXCERPT.read_text(encoding="utf-8")
    if patched:
        source, word = port.patch_source(source)
        assert word == "applied"
    namespace: dict = {"__name__": "tools.send_message_senders"}
    exec(compile(source, "send_message_senders.py", "exec"), namespace)  # noqa: S102 (the excerpt under test)
    return namespace


async def send_and_fetch(bot):
    async with bot:
        message = await bot.send_message(chat_id=1, text="hi")
        file = await bot.get_file("f")
    return message, file


def test_with_the_gateway_address_set_a_standalone_send_reaches_it(monkeypatch, stand_in):
    ns = senders(monkeypatch, {"base_url": stand_in + "/bot", "base_file_url": stand_in + "/file/bot"})
    message, file = asyncio.run(send_and_fetch(ns["_telegram_bot"](RELAY)))
    assert message.message_id == 7
    assert StandIn.seen == [f"/approval-relay/pilot/bot{RELAY}/getMe", f"/approval-relay/pilot/bot{RELAY}/sendMessage",
                            f"/approval-relay/pilot/bot{RELAY}/getFile"]
    assert file.file_path == f"{stand_in}/file/bot{RELAY}/photos/f.jpg"


def test_base_file_url_defaults_to_base_url_as_the_gateway_does(monkeypatch, stand_in):
    ns = senders(monkeypatch, {"base_url": stand_in + "/bot"})
    bot = ns["_telegram_bot"](RELAY)
    assert bot.base_url == f"{stand_in}/bot{RELAY}" and bot.base_file_url == f"{stand_in}/bot{RELAY}"


def test_with_no_address_the_bot_is_upstreams(monkeypatch):
    ns = senders(monkeypatch, {"disable_link_previews": True})
    bot = ns["_telegram_bot"]("123:abc")
    assert bot.base_url == "https://api.telegram.org/bot123:abc"
    assert bot.base_file_url == "https://api.telegram.org/file/bot123:abc"


REAL = "1234567890:" + "A" * 4 + "b" * 31


def test_an_unreadable_config_with_a_real_form_token_is_upstreams_with_one_warning(monkeypatch, caplog):
    ns = senders(monkeypatch, {}, load_fails=True)
    with caplog.at_level(logging.WARNING, logger="tools.send_message_tool"):
        bot = ns["_telegram_bot"](REAL)
    assert bot.base_url == f"https://api.telegram.org/bot{REAL}"
    assert [r.getMessage() for r in caplog.records if "agentvillage" in r.getMessage()] == [
        "send_message: agentvillage: the gateway's Telegram Bot API address could not be read (RuntimeError); "
        "sending at Telegram's own"]


@pytest.mark.parametrize("token", [RELAY, "1234567:" + "c" * 35, "no-colon-token-of-some-length-xyz"])
def test_an_unreadable_config_with_any_other_token_refuses_the_send(monkeypatch, stand_in, token):
    ns = senders(monkeypatch, {}, load_fails=True)
    with pytest.raises(RuntimeError) as raised:
        ns["_telegram_bot"](token)
    assert str(raised.value) == ("agentvillage: the gateway's Telegram Bot API address could not be read; "
                                 "a token that is not BotFather's is never sent to Telegram's own address")
    assert token not in str(raised.value)
    assert StandIn.seen == []


def test_a_readable_config_with_no_address_is_upstreams_whatever_the_token(monkeypatch):
    ns = senders(monkeypatch, {})
    assert ns["_telegram_bot"](RELAY).base_url == f"https://api.telegram.org/bot{RELAY}"


def test_upstream_unpatched_ignores_the_address_the_hole_the_patch_closes(monkeypatch, stand_in):
    ns = senders(monkeypatch, {"base_url": stand_in + "/bot"}, patched=False)
    assert ns["_telegram_bot"](RELAY).base_url == f"https://api.telegram.org/bot{RELAY}"
