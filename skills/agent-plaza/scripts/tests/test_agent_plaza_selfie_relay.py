"""The Plaza selfie script under the Telegram relay pilot (docs/telegram-relay-pilot.md).

With TELEGRAM_BOT_API_BASE unset or empty the photo goes to Telegram's own Bot API as before; with it set to
https://<the control plane host>/approval-relay/pilot it goes to <base>/bot<token>/sendPhoto; with any other value
nothing is sent anywhere. The sends here reach a local stand-in Bot API on 127.0.0.1 (no network). Tokens are made up.
"""

from __future__ import annotations

import http.server
import importlib.util
import json
import os
import sys
import threading
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "agent_plaza_selfie.py"
SPEC = importlib.util.spec_from_file_location("agent_plaza_selfie_relay_under_test", SCRIPT)
selfie = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
sys.modules["agent_plaza_selfie_relay_under_test"] = selfie
SPEC.loader.exec_module(selfie)

HOST = selfie.RELAY_PILOT_HOSTS[0]
BASE = f"https://{HOST}/approval-relay/pilot"
RELAY = "relay-made-up-" + "q1W2" * 8


class StandIn(http.server.BaseHTTPRequestHandler):
    """A Bot API stand-in: records each request's path, content type and body, answers ok."""

    seen: list = []

    def do_POST(self):  # noqa: N802 (http.server's name)
        length = int(self.headers.get("Content-Length") or 0)
        StandIn.seen.append({"path": self.path, "type": self.headers.get("Content-Type", ""), "body": self.rfile.read(length)})
        body = b'{"ok":true,"result":{"message_id":7}}'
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
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}/approval-relay/pilot"
    finally:
        server.shutdown()
        server.server_close()


@pytest.fixture()
def clean_env(monkeypatch):
    for name in (selfie.TELEGRAM_BOT_API_BASE_ENV, "TELEGRAM_BOT_TOKEN", "TELEGRAM_HOME_CHANNEL"):
        monkeypatch.delenv(name, raising=False)
    return monkeypatch


def test_a_multipart_photo_reaches_the_base_at_bot_token_send_photo(stand_in, tmp_path):
    image = tmp_path / "selfie.png"
    image.write_bytes(b"\x89PNG\r\n\x1a\n" + b"0" * 64)
    ok, reason = selfie.send_telegram_photo(token=RELAY, api_base=stand_in, chat_id="-100123", image_path=image,
                                            caption="hi", timeout_seconds=5.0)
    assert (ok, reason) == (True, "telegram_photo_sent")
    [req] = StandIn.seen
    assert req["path"] == f"/approval-relay/pilot/bot{RELAY}/sendPhoto"
    assert req["type"].startswith("multipart/form-data; boundary=")
    assert b'name="photo"; filename="selfie.png"' in req["body"]


def test_a_photo_url_reaches_the_base_as_a_form(stand_in):
    url = "https://turingfalls.com/api/agents/a/selfie"
    ok, reason = selfie.send_telegram_photo_url(token=RELAY, api_base=stand_in, chat_id="-100123", photo_url=url,
                                                caption="hi", timeout_seconds=5.0)
    assert (ok, reason) == (True, "telegram_photo_sent")
    [req] = StandIn.seen
    assert req["path"] == f"/approval-relay/pilot/bot{RELAY}/sendPhoto"
    assert req["type"] == "application/x-www-form-urlencoded"


def test_without_a_base_both_sends_go_to_telegram_as_before(tmp_path):
    urls = []

    class Answer:
        def __enter__(self):
            return self

        def __exit__(self, *_):
            return False

        def read(self, _n=-1):
            return b'{"ok":true}'

    def fake_urlopen(req, timeout):
        urls.append(req.full_url)
        return Answer()

    image = tmp_path / "s.png"
    image.write_bytes(b"\x89PNG\r\n\x1a\n")
    selfie.send_telegram_photo(token="t", chat_id="1", image_path=image, caption="c", timeout_seconds=1, urlopen=fake_urlopen)
    selfie.send_telegram_photo_url(token="t", chat_id="1", photo_url="https://turingfalls.com/api/agents/a/selfie",
                                   caption="c", timeout_seconds=1, urlopen=fake_urlopen)
    assert urls == ["https://api.telegram.org/bott/sendPhoto"] * 2


REAL = "1234567890:" + "A" * 4 + "b" * 31


@pytest.mark.parametrize("value", [
    f"http://{HOST}/approval-relay/pilot",
    f"https://user@{HOST}/approval-relay/pilot",
    f"https://{HOST}/approval-relay/pilot/",
    f"https://{HOST}/approval-relay/pilot/bot",
    f"https://{HOST}/approval-relay/pilot?x=1",
    f"https://{HOST}:443/approval-relay/pilot",
    f"https://{HOST}.example.net/approval-relay/pilot",
    "https://elsewhere.example/approval-relay/pilot",
    "https://api.telegram.org/approval-relay/pilot",
    " x",
    f"{BASE}x",
])
def test_any_other_base_is_refused_and_sends_nowhere(clean_env, tmp_path, value):
    clean_env.setenv(selfie.TELEGRAM_BOT_API_BASE_ENV, value)
    assert selfie.relay_pilot_switch(tmp_path) == "invalid"
    assert selfie.telegram_send_base(tmp_path, REAL) == (None, "telegram_api_base_invalid")
    assert selfie.telegram_send_base(tmp_path, RELAY) == (None, "telegram_api_base_invalid")


def test_off_a_relay_form_token_is_sent_nowhere_and_a_real_one_to_telegram(clean_env, tmp_path):
    assert selfie.relay_pilot_switch(tmp_path) == "off"
    assert selfie.telegram_send_base(tmp_path, RELAY) == (None, "telegram_token_not_botfather_form")
    assert selfie.telegram_send_base(tmp_path, REAL) == ("https://api.telegram.org", "")


def test_on_either_token_goes_to_the_relay(clean_env, tmp_path):
    (tmp_path / ".env").write_text(f"{selfie.TELEGRAM_BOT_API_BASE_ENV}={BASE}\n", encoding="utf-8")
    assert selfie.telegram_send_base(tmp_path, RELAY) == (BASE, "")
    assert selfie.telegram_send_base(tmp_path, REAL) == (BASE, "")


def run_main(root: Path, monkeypatch) -> tuple[dict, list, list]:
    """main() up to the send, with both senders recorded instead of run."""
    image = root / "source.png"
    image.write_bytes(b"\x89PNG\r\n\x1a\n")
    packet = root / "packet.json"
    packet.write_text(json.dumps({"id": "relay-1", "image_path": str(image), "safety": {"user_opted_in": True}}),
                      encoding="utf-8")
    photo, by_url = [], []
    monkeypatch.setattr(selfie, "send_telegram_photo", lambda **kw: (photo.append(kw), (True, "telegram_photo_sent"))[1])
    monkeypatch.setattr(selfie, "send_telegram_photo_url", lambda **kw: (by_url.append(kw), (True, "telegram_photo_sent"))[1])
    out = StringIO()
    with redirect_stdout(out):
        assert selfie.main(["--root", str(root), "--packet-file", str(packet), "--cooldown-hours", "0"]) == 0
    return json.loads(out.getvalue().strip().splitlines()[-1]), photo, by_url


def test_main_sends_at_the_relay_base_when_it_is_set(clean_env, tmp_path):
    (tmp_path / ".env").write_text(f"TELEGRAM_BOT_TOKEN={RELAY}\nTELEGRAM_HOME_CHANNEL=-100123\n"
                                   f"{selfie.TELEGRAM_BOT_API_BASE_ENV}={BASE}\n", encoding="utf-8")
    payload, photo, by_url = run_main(tmp_path, clean_env)
    assert payload["reason"] == "telegram_photo_sent"
    assert [c["api_base"] for c in photo] == [BASE] and by_url == []


def test_main_sends_a_relay_token_nowhere_when_the_switch_is_off(clean_env, tmp_path):
    (tmp_path / ".env").write_text(f"TELEGRAM_BOT_TOKEN={RELAY}\nTELEGRAM_HOME_CHANNEL=-100123\n", encoding="utf-8")
    payload, photo, by_url = run_main(tmp_path, clean_env)
    assert payload["reason"] == "telegram_token_not_botfather_form"
    assert photo == [] and by_url == []


def test_main_refuses_an_unpinned_base_and_sends_nowhere_never_printing_it(clean_env, tmp_path):
    other = "https://elsewhere.example/approval-relay/pilot"
    (tmp_path / ".env").write_text(f"TELEGRAM_BOT_TOKEN={RELAY}\nTELEGRAM_HOME_CHANNEL=-100123\n"
                                   f"{selfie.TELEGRAM_BOT_API_BASE_ENV}={other}\n", encoding="utf-8")
    image = tmp_path / "source.png"
    image.write_bytes(b"\x89PNG\r\n\x1a\n")
    packet = tmp_path / "packet.json"
    packet.write_text(json.dumps({"id": "relay-2", "image_path": str(image), "safety": {"user_opted_in": True}}),
                      encoding="utf-8")
    calls = []
    clean_env.setattr(selfie, "send_telegram_photo", lambda **kw: calls.append(kw) or (True, "x"))
    clean_env.setattr(selfie, "send_telegram_photo_url", lambda **kw: calls.append(kw) or (True, "x"))
    out = StringIO()
    with redirect_stdout(out):
        assert selfie.main(["--root", str(tmp_path), "--packet-file", str(packet), "--cooldown-hours", "0"]) == 0
    lines = out.getvalue().strip().splitlines()
    assert len(lines) == 1 and json.loads(lines[0])["reason"] == "telegram_api_base_invalid"
    assert calls == []
    assert "elsewhere.example" not in out.getvalue() and RELAY not in out.getvalue()


def test_the_host_list_is_the_installers():
    rules = (Path(__file__).resolve().parents[4] / "install" / "nap-state-paths.ts").read_text(encoding="utf-8")
    line = next(l for l in rules.splitlines() if l.startswith("export const RELAY_PILOT_HOSTS"))
    assert sorted(x.split('"')[1] for x in line.split("[", 1)[1].split(",") if '"' in x) == sorted(selfie.RELAY_PILOT_HOSTS)
    assert os.path.basename(str(SCRIPT)) == "agent_plaza_selfie.py"
