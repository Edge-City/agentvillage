"""Fixtures for the av-events suite.

The plugin is loaded exactly the way Hermes loads it — `spec_from_file_location`
on `__init__.py` with `submodule_search_locations` set, under a mangled name in
a synthetic namespace package (`hermes_cli/plugins.py:5424` and `:5490`). That
makes the import path itself part of what these tests verify: the hyphenated
directory name and the relative imports inside the plugin have to work.

Hermes is never imported.
"""

from __future__ import annotations

import functools
import importlib.util
import json
import sys
import threading
import types
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any, Callable, Optional

import pytest

PLUGIN_DIR = Path(__file__).resolve().parents[1]
#: Same mangling Hermes applies: "av-events" -> "hermes_plugins.av_events".
MODULE_NAME = "hermes_plugins.av_events"

AV_ENV_VARS = (
    "AV_COMMUNITY_FEATURES_OFF",
    "AV_EVENTS_ENABLED",
    "AV_EVENTS_URL",
    "AV_EVENTS_TOKEN",
    "AV_CAPTURE",
    "AV_HOOKS_DISABLED",
    "HERMES_VERSION",
    "OVERLAY_REF",
    "AV_OVERLAY_REF",
    "TENANT_ID",
    "AV_TENANT_ID",
    "AV_BACKUP_URL",
    "AV_BACKUP_TOKEN",
    "AV_BACKUP_MAX_BYTES",
    "AV_BACKUP_MIN_INTERVAL_S",
    "AV_BACKUP_GRACE_S",
    # DATA-212 `record_intention`.
    "AV_RECORD_INTENTION",
    "INDEX_API_KEY",
    "INDEX_API_URL",
    "INDEX_MCP_URL",
    "AV_APPROVAL_URL",
    # DATA-212 Lane B: the approval.md client.
    "AV_APPROVAL_ENABLED",
    "AV_APPROVAL_TOKEN",
    "AV_APPROVAL_TOKEN_FILE",
    "AV_APPROVAL_DAEMON_UID",
    "AV_APPROVAL_POLL_S",
    "AV_APPROVAL_POLLER",
    "AV_RECORD_INTENTION_MAX_PUBLISH_PER_HOUR",
    # DATA-470 family: approval card events.
    "AV_APPROVAL_CARD_EVENTS",
    # DATA-312: the terminal argument fix's kill switch.
    "AV_TERMINAL_ARGS_FIX",
    # EDGEOS-CURL-GUARD: the directory/profile curl refusal's kill switch.
    "AV_EDGEOS_CURL_GUARD",
    # DATA-470: intention.inference_run, off until the data release registers it.
    "AV_INFERENCE_RUN_EVENTS",
    # SEC-3: plugin.inventory / plugin.unknown, off until the data release registers them.
    "AV_PLUGIN_EVENTS",
    # SEC-6 half 2: model.observed / model.offlist, off until data's DATA-477 release registers them.
    "AV_MODEL_EVENTS",
    # P10-P1: code.run@1, off unless AV_EVENTS_CODE_RUN is on; its scope variable.
    "AV_EVENTS_CODE_RUN",
    "AV_EVENTS_CODE_RUN_SCOPE",
    # MM-INFER-VIS: the negotiator's llm.call, off unless AV_EVENTS_NEGOTIATOR_LLM is on; its scope variable.
    "AV_EVENTS_NEGOTIATOR_LLM",
    "AV_EVENTS_NEGOTIATOR_LLM_SCOPE",
    "AV_MORALMOD_OWN_KEY",
    "MORALMOD_LLM_API_KEY",
    # The control plane's origin, read by the cp tools (ask_village, ask_odin, search_village, query_village).
    "CONTROL_PLANE_URL",
    # ASK-VILLAGE: the `ask_village` tool.
    "AV_ASK_VILLAGE",
    "EDGEOS_API_KEY",
    # ODIN-ASK: the `ask_odin` tool.
    "AV_ASK_ODIN",
    # VILLAGE SEARCH: the `search_village` tool.
    "AV_SEARCH_VILLAGE",
    # R-DEON: the village tools kept out of Hermes's tool_search bridge.
    "AV_VILLAGE_TOOLS_VISIBLE",
    # F1 PROMPT REFRESH: the rollout switch and the control plane's team marker.
    "AV_PROMPT_REFRESH",
    "AV_PROMPT_REFRESH_FILES",
    "AV_TEAM_TENANT",
    # MINIAPP-PICKUP: the installed-apps stamp and check.
    "AV_MINIAPP_REFRESH",
    # HOT-RASOOL-2: the mixed-provider reasoning heal.
    "AV_HEAL_REASONING_HISTORY",
)


#: Every collector built since the running test began (`senders_end_with_their_test`).
_COLLECTORS: list[Any] = []


def _note_collectors(module) -> None:
    """Have the loaded plugin's `Collector` add each one built to `_COLLECTORS`."""
    cls = sys.modules[f"{module.__name__}._collector"].Collector
    init = cls.__init__

    @functools.wraps(init)
    def noted(self, *args: Any, **kwargs: Any) -> None:
        init(self, *args, **kwargs)
        _COLLECTORS.append(self)

    cls.__init__ = noted


def load_plugin():
    """Import the plugin the way `PluginManager._load_directory_module` does."""
    parent = MODULE_NAME.rsplit(".", 1)[0]
    if parent not in sys.modules:
        namespace = types.ModuleType(parent)
        namespace.__path__ = []  # type: ignore[attr-defined]
        namespace.__package__ = parent
        sys.modules[parent] = namespace

    stale = f"{MODULE_NAME}."
    for name in [n for n in list(sys.modules) if n == MODULE_NAME or n.startswith(stale)]:
        del sys.modules[name]

    spec = importlib.util.spec_from_file_location(
        MODULE_NAME,
        PLUGIN_DIR / "__init__.py",
        submodule_search_locations=[str(PLUGIN_DIR)],
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    module.__package__ = MODULE_NAME
    module.__path__ = [str(PLUGIN_DIR)]  # type: ignore[attr-defined]
    sys.modules[MODULE_NAME] = module
    spec.loader.exec_module(module)
    _note_collectors(module)
    return module


def read_buffer(collector) -> list[dict]:
    """Every event the collector has written, current file included."""
    root = Path(collector.config.buffer_dir)
    if not root.exists():
        return []
    events: list[dict] = []
    for path in sorted(root.iterdir()):
        if not path.name.endswith(".jsonl"):
            continue
        for line in path.read_text(encoding="utf-8").splitlines():
            if line.strip():
                events.append(json.loads(line))
    return events


def types_of(events) -> list[str]:
    return [event["event_type"] for event in events]


class FakeCtx:
    """Stands in for `hermes_cli.plugins.PluginContext`.

    Only `register_hook` and `subscribe` are used by this plugin; anything else
    would be an error we want to see rather than silently absorb.
    """

    def __init__(self) -> None:
        self.hooks: dict[str, list[Callable]] = {}
        self.subscriptions: dict[str, list[Callable]] = {}

    def register_hook(self, hook_name: str, callback: Callable):
        self.hooks.setdefault(hook_name, []).append(callback)
        return object()

    def subscribe(self, event: str, callback: Callable) -> None:
        self.subscriptions.setdefault(event, []).append(callback)

    def publish(self, event: str, **payload: Any) -> None:
        """Deliver like `PluginManager._deliver_event`: `callback(**payload)`.

        Synchronous here; Hermes delivers on its own worker thread. Exceptions
        are not swallowed, for the same reason as `fire`.
        """
        for callback in self.subscriptions.get(event, []):
            callback(**payload)

    def fire(self, hook_name: str, **kwargs: Any) -> list:
        """Dispatch like `PluginManager.invoke_hook`: collect non-None returns.

        Deliberately does NOT swallow exceptions. Hermes does, but the whole
        point of scenario 25 is that the plugin must not rely on that.
        """
        results = []
        for callback in self.hooks.get(hook_name, []):
            value = callback(**kwargs)
            if value is not None:
                results.append(value)
        return results


class StubIngest:
    """A real `http.server` on localhost. The plugin speaks actual HTTP to it."""

    def __init__(self, statuses: Optional[list[int]] = None) -> None:
        #: Batches the server accepted (2xx).
        self.batches: list[list[dict]] = []
        #: Every batch it was offered, accepted or not.
        self.attempts: list[list[dict]] = []
        self.auth_headers: list[str] = []
        self.paths: list[str] = []
        self._statuses = list(statuses or [])
        self._lock = threading.Lock()
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):  # noqa: N802 - BaseHTTPRequestHandler API
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length).decode("utf-8")
                with outer._lock:
                    outer.paths.append(self.path)
                    outer.auth_headers.append(self.headers.get("Authorization") or "")
                    status = outer._statuses.pop(0) if outer._statuses else 200
                    try:
                        events = json.loads(raw).get("events", [])
                    except json.JSONDecodeError:
                        events = []
                    outer.attempts.append(events)
                    # `received` is what was actually accepted: a batch the
                    # server rejected has not been delivered.
                    if 200 <= status < 300:
                        outer.batches.append(events)
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b"{}")

            def log_message(self, *args):  # noqa: A003 - silence the test log
                return

        self._server = HTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)

    def __enter__(self) -> "StubIngest":
        self._thread.start()
        return self

    def __exit__(self, *exc) -> None:
        self._server.shutdown()
        self._server.server_close()

    @property
    def url(self) -> str:
        host, port = self._server.server_address[:2]
        return f"http://{host}:{port}"

    @property
    def received(self) -> list[dict]:
        with self._lock:
            return [event for batch in self.batches for event in batch]

    @property
    def request_count(self) -> int:
        with self._lock:
            return len(self.attempts)


class Helpers:
    """Test helpers handed over as a fixture.

    pytest runs this suite in `importlib` import mode (see the repo-root
    `pytest.ini` for why), which does not put the test directory on `sys.path`,
    so a test module cannot `from conftest import ...`. A fixture is the way
    across.
    """

    MODULE_NAME = MODULE_NAME
    load_plugin = staticmethod(load_plugin)
    read_buffer = staticmethod(read_buffer)
    types_of = staticmethod(types_of)
    StubIngest = StubIngest
    PLUGIN_DIR = PLUGIN_DIR


# --------------------------------------------------------------------------
# Fixtures
# --------------------------------------------------------------------------


@pytest.fixture(autouse=True)
def telegram_box(monkeypatch):
    """Every test starts on a box as every box is today, with Telegram (a placeholder bot token in the process
    environment, which `_core.telegram_offered` reads before any `.env`): approval replies keep their chat line."""
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "placeholder-token")


@pytest.fixture(autouse=True)
def senders_end_with_their_test(monkeypatch):
    """Every collector a test built is retired, and its threads have ended, before the next test starts.

    A flusher left running keeps offering its unsent batch to the closed port of its own test's ingest, and a later
    test's server may be given that port. Takes `monkeypatch` so that the test's environment is still in place here.
    """
    yield
    threads = []
    while _COLLECTORS:
        collector = _COLLECTORS.pop()
        threads += [t for t in (collector._thread, collector._backup_thread) if t is not None]
        collector.retire()
    for thread in threads:
        # Longer than one send can take (`_core.HTTP_TIMEOUT_S`).
        thread.join(15)
        assert not thread.is_alive(), f"{thread.name} outlived its test"


@pytest.fixture()
def av() -> Helpers:
    return Helpers()


@pytest.fixture()
def home(tmp_path, monkeypatch):
    """A clean `$HERMES_HOME` with every AV_* variable unset."""
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    for name in AV_ENV_VARS:
        monkeypatch.delenv(name, raising=False)
    # The EdgeOS classifier reads the plugin's own base (`_edgeos._base_value`).
    monkeypatch.delenv("EDGEOS_API_BASE", raising=False)
    return tmp_path


@pytest.fixture()
def plugin(home):
    """A freshly imported plugin module with its singleton cleared."""
    module = load_plugin()
    module._COLLECTOR = None
    module._REGISTERED = False
    sys.modules[f"{MODULE_NAME}._collector"].reset_runtime_cache()
    yield module
    collector = module._COLLECTOR
    if collector is not None:
        collector._stop.set()
        collector._wake.set()
    module._COLLECTOR = None
    module._REGISTERED = False


@pytest.fixture()
def ctx():
    return FakeCtx()
