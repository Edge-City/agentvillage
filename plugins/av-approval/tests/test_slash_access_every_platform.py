"""A chat on a platform the installer does not serve is offered only /help and /whoami: Hermes-backed.

install.ts runs whole into a temporary HERMES_HOME; Hermes then reads that config.yaml with its own gateway loader,
turns relay frames into chats and applies its own command lists. Skips without Hermes on PYTHONPATH or without bun.
"""

from __future__ import annotations

import asyncio
import os
import shutil
import subprocess
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

slash_access = pytest.importorskip("gateway.slash_access")
gateway_config = pytest.importorskip("gateway.config")
yaml = pytest.importorskip("yaml")

REPO = Path(__file__).resolve().parents[3]
MEMBER = "123456"
SERVED = {"telegram", "relay", "line"}
PRIVATE = ("dm",)
SHARED = ("group", "supergroup", "channel", "thread", "forum")


def every_platform() -> list[str]:
    """Hermes's whole table: the built-in names and its bundled platform plugins' folders."""
    bundled, _ = gateway_config.Platform._scan_bundled_plugin_platforms()
    return sorted(set(gateway_config._BUILTIN_PLATFORM_VALUES) | bundled)


@pytest.fixture(scope="module")
def home(tmp_path_factory) -> Path:
    bun = shutil.which("bun")
    if bun is None:
        pytest.skip("bun not installed")
    home = tmp_path_factory.mktemp("home")
    fake = home / "fake-hermes"
    fake.write_text("#!/bin/sh\nexit 127\n")
    fake.chmod(0o755)
    env = {k: v for k, v in os.environ.items() if k not in ("AV_APPROVAL_ENABLED", "AV_RECALL_ENABLED")}
    env.update(HOME=str(home), HERMES_HOME=str(home), HERMES_BIN=str(fake))
    run = subprocess.run([bun, str(REPO / "install" / "install.ts"), "--no-restart", "--skip-crons", "--skip-index"],
                         cwd=REPO, env=env, capture_output=True, text=True, timeout=120)
    assert run.returncode == 0, run.stderr
    return home


def relayed(platform: str, chat_type: str, text: str = "/new"):
    """A chat as Hermes's relay adapter makes it from a frame that names `platform`."""
    transport = pytest.importorskip("gateway.relay.ws_transport")
    source = {"platform": platform, "chat_type": chat_type, "chat_id": "1", "user_id": MEMBER}
    return transport._event_from_wire({"text": text, "message_id": "1", "source": source})


def test_only_help_and_whoami_run_on_a_platform_the_installer_does_not_serve(home, monkeypatch):
    commands = pytest.importorskip("hermes_cli.commands")
    monkeypatch.setenv("HERMES_HOME", str(home))
    loaded = gateway_config.load_gateway_config()
    names = {command.name for command in commands.COMMAND_REGISTRY} | {"village"}
    others = [name for name in every_platform() if name not in SERVED]
    assert len(others) == 31
    offered = {}
    for platform in others:
        for chat_type in PRIVATE + SHARED:
            source = relayed(platform, chat_type).source
            assert source.platform.value == platform
            policy = slash_access.policy_for_source(loaded, source)
            offered[platform, chat_type] = sorted(name for name in names if policy.can_run(MEMBER, name))
    assert {pair: names for pair, names in offered.items() if names != ["help", "whoami"]} == {}


def test_a_name_hermes_does_not_know_is_a_relay_chat_with_the_relay_lists(home, monkeypatch):
    monkeypatch.setenv("HERMES_HOME", str(home))
    loaded = gateway_config.load_gateway_config()
    for platform in ("web", "a-platform-of-tomorrow"):
        source = relayed(platform, "dm").source
        assert source.platform is gateway_config.Platform.RELAY
        policy = slash_access.policy_for_source(loaded, source)
        assert (policy.can_run(MEMBER, "new"), policy.can_run(MEMBER, "model")) == (True, False)


def test_a_person_there_reads_hermes_own_sentence(home, monkeypatch):
    run = pytest.importorskip("gateway.run")
    monkeypatch.setenv("HERMES_HOME", str(home))
    runner = object.__new__(run.GatewayRunner)
    runner.config = gateway_config.load_gateway_config()
    runner.hooks = SimpleNamespace(emit_collect=AsyncMock(return_value=[]))
    for chat_type in ("dm", "group"):
        event = relayed("discord", chat_type, "/new")
        handled, reply, _, _ = asyncio.run(runner._hm_resolve_command(event, event.source, "key"))
        assert handled is True
        assert reply == "\u26d4 /new is admin-only here. You can run: /help, /whoami. Use /whoami for the full list."


def test_the_lists_start_no_platform_and_set_no_variable(home, tmp_path, monkeypatch):
    """Hermes reads the same platforms as on, and exports the same environment, with these blocks and without them."""
    doc = yaml.safe_load((home / "config.yaml").read_text())
    doc["platforms"] = {name: block for name, block in doc["platforms"].items() if name in ("telegram", "relay")}
    (tmp_path / "config.yaml").write_text(yaml.safe_dump(doc))
    seen = []
    for folder in (tmp_path, home):
        monkeypatch.setenv("HERMES_HOME", str(folder))
        before = dict(os.environ)
        loaded = gateway_config.load_gateway_config()
        seen.append((
            sorted(p.value for p, block in loaded.platforms.items() if block.enabled),
            [p.value for p in loaded.get_connected_platforms()],
            {k: v for k, v in os.environ.items() if before.get(k) != v},
        ))
    assert seen[0] == seen[1]
    # Whatever is installed on a box: no block counts as a set-up platform, unless it is off in so many words.
    env_pass = pytest.importorskip("gateway.config_env")
    registry = pytest.importorskip("gateway.platform_registry").platform_registry
    blocks = yaml.safe_load((home / "config.yaml").read_text())["platforms"]
    entries = [entry for name in blocks if name not in ("telegram", "relay") and (entry := registry.get(name)) and entry.is_connected]
    assert "whatsapp" in {entry.name for entry in entries}
    for entry in entries:
        block = blocks[entry.name]
        started = env_pass._plugin_is_configured(entry, dict(block["extra"]), None)
        assert (entry.name, started and block.get("enabled") is not False) == (entry.name, False)
