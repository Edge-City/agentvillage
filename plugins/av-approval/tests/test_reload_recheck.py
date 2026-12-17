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

ATTRS = ("_av_approval_harden", "_av_approval_registered")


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
        delattr(logging.getLogger("av-approval"), attr)
    monkeypatch.setenv("AV_GATE_HARDEN", "1")
    plugin = load_plugin()
    plugin.register(ctx)
    monkeypatch.setenv("AV_GATE_HARDEN", "0")
    fresh = reload(ctx, hermes, home, matchers=())
    assert blocked(fresh) == "av-approval: gate unverified (hook-unregistered:terminal)"


def test_an_unreadable_runtime_is_a_failure_when_hardened(gate, monkeypatch):
    monkeypatch_, home, plugin = gate
    monkeypatch.setenv("AV_GATE_HARDEN", "1")
    monkeypatch.setitem(sys.modules, "hermes_cli.plugins", None)
    plugin.register(types.SimpleNamespace(register_hook=lambda *a: None))
    assert blocked(plugin) == "av-approval: gate unverified (check-error)"


def test_the_new_codes_travel_as_other_on_the_bus(gate):
    _, _, plugin = gate
    assert plugin.code_names(("backstop-unloaded", "hook-unregistered:terminal", "url-missing")) == ["other", "url-missing"]
