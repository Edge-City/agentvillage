"""The backstop after a forced plugin pass, with AV_GATE_HARDEN on (the gate hardening switch).

A forced pass re-imports this plugin, so the new copy's register() runs the start check again; with hardening on it
also knows it is a reload, and at its first gated call it reads what Hermes actually holds: this plugin loaded, and a
shell hook running the approval shim, fail closed with the installer's timeout, for every gated matcher. Anything
missing after a reload blocks every gated call for the life of the process, as a failed start check does. A copy that
stays registered across a pass it was not reloaded by (its callback kept by the runtime) reads the same at its next
gated call and blocks the same way when its plugin is gone. Off (unset, or anything but 1, read once at the first
register of the process), none of this runs and the backstop is as before.

Hermes is never imported: `hermes_cli.plugins` is a stand-in holding a manager with `_plugins` and `_hooks`, the shell
hooks closures over a spec, as agent/shell_hooks.py makes them. The Hermes-backed half (a real forced pass on an
unpatched and a patched runtime) is in box-image/tests/test_gate_harden_patch.py.
"""

from __future__ import annotations

import logging
import sys
import types
from dataclasses import dataclass
from typing import Optional

import pytest

from .conftest import SHIM_REL, load_plugin

ATTRS = ("_av_approval_harden", "_av_approval_registered", "_av_approval_start_hooks")


@dataclass
class Spec:
    """The fields of Hermes's ShellHookSpec the backstop reads."""

    event: str
    command: str
    matcher: Optional[str]
    timeout: int
    fail_closed: bool


def shell_callback(spec):
    def _callback(**kwargs):
        return spec and None
    return _callback


class Loaded:
    error = None


class Manager:
    def __init__(self):
        self._plugins = {}
        self._hooks = {}
        self._middleware = {}


def started(manager):
    """What the patched runtime holds once its start registration has ended: the pre-call callbacks and the tool
    execution middleware, in order."""
    manager._av_gate_start_sets = {"pre_tool_call": tuple(manager._hooks.get("pre_tool_call", [])),
                                   "tool_execution": tuple(manager._middleware.get("tool_execution", []))}


@pytest.fixture(autouse=True)
def _fresh_process_marks():
    logger = logging.getLogger("av-approval")
    for attr in ATTRS:
        if hasattr(logger, attr):
            delattr(logger, attr)
    yield
    for attr in ATTRS:
        if hasattr(logger, attr):
            delattr(logger, attr)


@pytest.fixture
def hermes(monkeypatch):
    """A stand-in `hermes_cli.plugins` whose manager holds what a healthy gateway holds after its start."""
    manager = Manager()
    package = types.ModuleType("hermes_cli")
    package.__path__ = []  # type: ignore[attr-defined]
    module = types.ModuleType("hermes_cli.plugins")
    module.get_plugin_manager = lambda: manager
    monkeypatch.setitem(sys.modules, "hermes_cli", package)
    monkeypatch.setitem(sys.modules, "hermes_cli.plugins", module)
    return manager


def install(manager, home, plugin, *, matchers=None, fail_closed=True, timeout=300, loaded=True):
    """The manager as Hermes leaves it: the shim's shell hook per matcher, and this plugin loaded with its callback."""
    shim = str(home / SHIM_REL)
    hooks = [shell_callback(Spec("pre_tool_call", shim, m, timeout, fail_closed))
             for m in (plugin.GATED_MATCHERS if matchers is None else matchers)]
    hooks.append(plugin._pre_tool_call)
    manager._hooks["pre_tool_call"] = hooks
    manager._plugins.clear()
    if loaded:
        manager._plugins["av-approval"] = Loaded()


def blocked(plugin, tool="terminal"):
    try:
        plugin._pre_tool_call(tool_name=tool)
    except plugin.GateUnverified as err:
        return str(err)
    return None


def reload(plugin_ctx, manager, home, **kwargs):
    """A forced pass: a fresh copy of the plugin registers, and the manager holds what the pass left."""
    plugin = load_plugin()
    plugin.register(plugin_ctx)
    install(manager, home, plugin, **kwargs)
    return plugin


def test_hardened_start_with_everything_registered_lets_a_gated_call_through(gate, hermes):
    monkeypatch, home, plugin = gate
    monkeypatch.setenv("AV_GATE_HARDEN", "1")
    plugin.register(types.SimpleNamespace(register_hook=lambda *a: None))
    install(hermes, home, plugin)
    assert blocked(plugin) is None


@pytest.mark.parametrize("kwargs, code", [
    ({"matchers": ("write_file",)}, "hook-unregistered:terminal"),
    ({"fail_closed": False}, "hook-unregistered:terminal"),
    ({"timeout": 30}, "hook-unregistered:terminal"),
    ({"loaded": False}, "backstop-unloaded"),
])
def test_a_reload_that_leaves_a_routed_hook_or_this_plugin_missing_blocks_for_good(gate, hermes, kwargs, code):
    monkeypatch, home, plugin = gate
    monkeypatch.setenv("AV_GATE_HARDEN", "1")
    ctx = types.SimpleNamespace(register_hook=lambda *a: None)
    plugin.register(ctx)
    install(hermes, home, plugin)
    assert blocked(plugin) is None
    fresh = reload(ctx, hermes, home, **kwargs)
    assert blocked(fresh) == f"av-approval: gate unverified ({code})"
    install(hermes, home, fresh)  # put back as it was: still blocked, as after a failed start check
    assert blocked(fresh) == f"av-approval: gate unverified ({code})"
    assert blocked(fresh, "web_search") is not None
    assert blocked(fresh, "todo") is None  # an ungated tool is never touched


def test_a_kept_copy_blocks_once_its_plugin_is_gone_after_a_pass(gate, hermes):
    """The runtime may keep the start copy's callback through a pass that did not load the plugin again."""
    monkeypatch, home, plugin = gate
    monkeypatch.setenv("AV_GATE_HARDEN", "1")
    plugin.register(types.SimpleNamespace(register_hook=lambda *a: None))
    install(hermes, home, plugin)
    assert blocked(plugin) is None
    hermes._plugins.clear()  # the pass ended without the plugin; its start callback is still in the list
    assert blocked(plugin) == "av-approval: gate unverified (backstop-unloaded)"
    hermes._plugins["av-approval"] = Loaded()
    assert blocked(plugin) == "av-approval: gate unverified (backstop-unloaded)"


def test_a_reload_with_everything_back_in_place_lets_gated_calls_through(gate, hermes):
    monkeypatch, home, plugin = gate
    monkeypatch.setenv("AV_GATE_HARDEN", "1")
    ctx = types.SimpleNamespace(register_hook=lambda *a: None)
    plugin.register(ctx)
    install(hermes, home, plugin)
    fresh = reload(ctx, hermes, home)
    assert blocked(fresh) is None


@pytest.mark.parametrize("value", [None, "0", "true", ""])
def test_off_the_backstop_reads_no_registry_as_before(gate, hermes, value):
    monkeypatch, home, plugin = gate
    if value is None:
        monkeypatch.delenv("AV_GATE_HARDEN", raising=False)
    else:
        monkeypatch.setenv("AV_GATE_HARDEN", value)
    ctx = types.SimpleNamespace(register_hook=lambda *a: None)
    plugin.register(ctx)
    install(hermes, home, plugin, loaded=False)
    assert blocked(plugin) is None
    fresh = reload(ctx, hermes, home, matchers=(), loaded=False)
    assert blocked(fresh) is None


def test_the_switch_is_the_first_registers_and_a_later_change_does_not_turn_it_on_or_off(gate, hermes):
    monkeypatch, home, plugin = gate
    monkeypatch.delenv("AV_GATE_HARDEN", raising=False)
    ctx = types.SimpleNamespace(register_hook=lambda *a: None)
    plugin.register(ctx)
    monkeypatch.setenv("AV_GATE_HARDEN", "1")
    fresh = reload(ctx, hermes, home, matchers=())
    assert blocked(fresh) is None
    for attr in ATTRS:
        if hasattr(logging.getLogger("av-approval"), attr):
            delattr(logging.getLogger("av-approval"), attr)
    monkeypatch.setenv("AV_GATE_HARDEN", "1")
    plugin = load_plugin()
    plugin.register(ctx)
    monkeypatch.setenv("AV_GATE_HARDEN", "0")
    fresh = reload(ctx, hermes, home, matchers=())
    assert blocked(fresh) == "av-approval: gate unverified (hook-unregistered:terminal)"


def extra(**kwargs):
    return None


@pytest.mark.parametrize("held_by_runtime", [True, False], ids=["runtime", "first-read"])
def test_a_pre_call_callback_outside_the_start_set_blocks_every_gated_call_while_it_is_there(gate, hermes,
                                                                                            held_by_runtime):
    """The start set is what the runtime holds from the end of its start registration, else what this backstop read at
    its first gated call. Any pre-call callback beside them blocks every gated call while it is there."""
    monkeypatch, home, plugin = gate
    monkeypatch.setenv("AV_GATE_HARDEN", "1")
    plugin.register(types.SimpleNamespace(register_hook=lambda *a: None))
    install(hermes, home, plugin)
    if held_by_runtime:
        started(hermes)
    assert blocked(plugin) is None
    hermes._hooks["pre_tool_call"].append(extra)
    assert blocked(plugin) == "av-approval: gate unverified (hook-added)"
    assert blocked(plugin, "web_search") == "av-approval: gate unverified (hook-added)"
    assert blocked(plugin, "todo") is None  # an ungated tool is never touched
    hermes._hooks["pre_tool_call"].remove(extra)
    assert blocked(plugin) is None


@pytest.mark.parametrize("held_by_runtime", [True, False], ids=["runtime", "first-read"])
def test_a_tool_execution_middleware_outside_the_start_set_blocks_every_gated_call(gate, hermes, held_by_runtime):
    monkeypatch, home, plugin = gate
    monkeypatch.setenv("AV_GATE_HARDEN", "1")
    plugin.register(types.SimpleNamespace(register_hook=lambda *a: None))
    install(hermes, home, plugin)
    hermes._middleware["tool_execution"] = [extra]  # the person's, at the start
    if held_by_runtime:
        started(hermes)
    assert blocked(plugin) is None
    hermes._middleware["tool_execution"] = [extra, lambda **kw: None]
    assert blocked(plugin) == "av-approval: gate unverified (middleware-added)"
    assert blocked(plugin, "todo") is None
    hermes._middleware["tool_execution"] = [extra]
    assert blocked(plugin) is None


def test_the_runtimes_start_set_counts_even_before_the_first_gated_call(gate, hermes):
    """A callback added after the start registration and before any gated call is outside the start set."""
    monkeypatch, home, plugin = gate
    monkeypatch.setenv("AV_GATE_HARDEN", "1")
    plugin.register(types.SimpleNamespace(register_hook=lambda *a: None))
    install(hermes, home, plugin)
    started(hermes)
    hermes._hooks["pre_tool_call"].insert(0, extra)
    assert blocked(plugin) == "av-approval: gate unverified (hook-added)"


def test_after_a_reload_a_callback_outside_the_start_set_blocks_for_good(gate, hermes):
    monkeypatch, home, plugin = gate
    monkeypatch.setenv("AV_GATE_HARDEN", "1")
    ctx = types.SimpleNamespace(register_hook=lambda *a: None)
    plugin.register(ctx)
    install(hermes, home, plugin)
    started(hermes)
    held = list(hermes._hooks["pre_tool_call"])
    assert blocked(plugin) is None
    fresh = reload(ctx, hermes, home)  # a runtime that took the reloaded copy's callback: a new one
    assert blocked(fresh) == "av-approval: gate unverified (hook-added)"
    hermes._hooks["pre_tool_call"] = held
    assert blocked(fresh) == "av-approval: gate unverified (hook-added)"


def test_a_pass_that_ends_with_exactly_the_start_set_lets_gated_calls_through(gate, hermes):
    """The patched runtime after a pass: the plugin loaded again, the same callbacks as at the start; the start copy's
    callback is the one that runs."""
    monkeypatch, home, plugin = gate
    monkeypatch.setenv("AV_GATE_HARDEN", "1")
    ctx = types.SimpleNamespace(register_hook=lambda *a: None)
    plugin.register(ctx)
    install(hermes, home, plugin)
    started(hermes)
    assert blocked(plugin) is None
    load_plugin().register(ctx)
    hermes._plugins["av-approval"] = Loaded()
    assert blocked(plugin) is None


class Bus:
    """A plugin context that takes the callback and keeps the gate rows it is given."""

    def __init__(self):
        self.rows = []

    def register_hook(self, *_args):
        return None

    def emit(self, event, payload):
        if event == "gate.unverified":
            self.rows.append((payload["phase"], payload["codes"]))


def test_a_reload_in_the_gateway_reports_recovered_only_once_a_gated_call_has_verified_what_hermes_holds(gate, hermes,
                                                                                                          caplog):
    monkeypatch, home, plugin = gate
    monkeypatch.setenv("AV_GATE_HARDEN", "1")
    monkeypatch.setenv("_HERMES_GATEWAY", "1")
    url = "http://127.0.0.1:4682"
    monkeypatch.delenv("AV_APPROVAL_URL")
    bus = Bus()
    plugin.register(bus)
    assert bus.rows == [("start", ["url-missing"])]
    monkeypatch.setenv("AV_APPROVAL_URL", url)
    bus = Bus()
    with caplog.at_level(logging.INFO, logger="av-approval"):
        fresh = reload(bus, hermes, home)
    lines = [r.getMessage() for r in caplog.records]
    assert fresh.RELOADED_LINE in lines and fresh.VERIFIED_LINE not in lines
    assert bus.rows == []  # the files read clean; what Hermes holds is not read yet
    assert blocked(fresh, "todo") is None and bus.rows == []  # an ungated tool reads nothing
    for _ in range(2):
        assert blocked(fresh) is None
    assert bus.rows == [("recovered", [])]


def test_a_reload_in_the_gateway_that_leaves_a_hook_missing_never_reports_recovered(gate, hermes):
    monkeypatch, home, plugin = gate
    monkeypatch.setenv("AV_GATE_HARDEN", "1")
    monkeypatch.setenv("_HERMES_GATEWAY", "1")
    bus = Bus()
    plugin.register(bus)
    install(hermes, home, plugin)
    assert blocked(plugin) is None and bus.rows == [("recovered", [])]  # the clean start's own row, at the start
    bus = Bus()
    fresh = reload(bus, hermes, home, matchers=())
    for _ in range(2):
        assert blocked(fresh) == "av-approval: gate unverified (hook-unregistered:terminal)"
    assert bus.rows == [("recheck", ["other"])]


def test_a_reload_in_the_gateway_with_a_later_file_failure_reports_the_failure_then_one_recovery(gate, hermes):
    monkeypatch, home, plugin = gate
    monkeypatch.setenv("AV_GATE_HARDEN", "1")
    monkeypatch.setenv("_HERMES_GATEWAY", "1")
    plugin.register(Bus())
    bus = Bus()
    fresh = reload(bus, hermes, home)
    shim = home / SHIM_REL
    original = shim.read_bytes()
    shim.write_bytes(b"#!/bin/sh\nexit 0\n")
    assert blocked(fresh) is not None
    shim.write_bytes(original)
    for _ in range(2):
        assert blocked(fresh) is None
    assert [phase for phase, _codes in bus.rows] == ["recheck", "recovered"]


def test_a_reload_outside_the_gateway_reports_no_recovery(gate, hermes):
    monkeypatch, home, plugin = gate
    monkeypatch.setenv("AV_GATE_HARDEN", "1")
    monkeypatch.delenv("_HERMES_GATEWAY", raising=False)
    monkeypatch.setattr(sys, "argv", ["hermes", "chat"])
    plugin.register(Bus())
    bus = Bus()
    fresh = reload(bus, hermes, home)
    assert blocked(fresh) is None and bus.rows == []


def test_an_unreadable_runtime_is_a_failure_when_hardened(gate, monkeypatch):
    monkeypatch_, home, plugin = gate
    monkeypatch.setenv("AV_GATE_HARDEN", "1")
    monkeypatch.setitem(sys.modules, "hermes_cli.plugins", None)
    plugin.register(types.SimpleNamespace(register_hook=lambda *a: None))
    assert blocked(plugin) == "av-approval: gate unverified (check-error)"


@pytest.mark.parametrize("registered_by", ["held", "other", "none-named"])
def test_a_copy_registered_by_a_manager_the_runtime_does_not_hold_blocks(gate, hermes, registered_by):
    """The patched runtime names the manager it held at its start. A copy of this plugin registered by any other
    manager blocks every gated call; a runtime that names none has nothing to compare."""
    monkeypatch, home, plugin = gate
    monkeypatch.setenv("AV_GATE_HARDEN", "1")
    if registered_by != "none-named":
        sys.modules["hermes_cli.plugins"]._AV_GATE_ONE = hermes
    ctx = types.SimpleNamespace(register_hook=lambda *a: None, _manager=Manager() if registered_by == "other" else hermes)
    plugin.register(ctx)
    install(hermes, home, plugin)
    started(hermes)
    want = "av-approval: gate unverified (other-manager)" if registered_by == "other" else None
    assert blocked(plugin) == want
    assert blocked(plugin, "todo") is None


def test_the_new_codes_travel_as_other_on_the_bus(gate):
    _, _, plugin = gate
    assert plugin.code_names(("backstop-unloaded", "hook-unregistered:terminal", "hook-added", "middleware-added",
                              "other-manager", "url-missing")) == [
        "other", "url-missing"]
