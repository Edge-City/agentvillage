"""`$HERMES_HOME/.env` with a line that is not UTF-8: the plugin loads, every other line is read, and one log line
says which line was passed over. Every value here is made up, and none may reach the log."""

from __future__ import annotations

import logging
import os
import sys

import pytest

#: "caf" and one Latin-1 byte: not UTF-8.
BAD = b"caf\xe9"


@pytest.fixture()
def core(plugin):
    return sys.modules[f"{plugin.__name__}._core"]


def write(home, *lines: bytes) -> None:
    (home / ".env").write_bytes(b"\n".join(lines) + b"\n")


def test_the_plugin_loads_with_every_hook(home, plugin, ctx):
    write(home, b"AV_EVENTS_TOKEN=made-up-token", b"MY_NOTE=" + BAD, b"TENANT_ID=made-up-tenant")
    plugin.register(ctx)
    assert set(ctx.hooks) == set(plugin.HOOK_BODIES)
    assert "transform_tool_result" in ctx.hooks and "pre_tool_call" in ctx.hooks
    assert plugin._COLLECTOR.config.token == "made-up-token"


@pytest.mark.parametrize("ending", [b"\n", b"\r\n", b"\r"])
def test_every_other_line_is_read(home, core, ending):
    (home / ".env").write_bytes(b"\xef\xbb\xbf" + ending.join([b"AV_ONE='first'", b"MY_NOTE=" + BAD, "AV_TWO=é".encode(), b""]))
    assert core.env("AV_ONE") == "first"
    assert core.env("AV_TWO") == "é"
    assert core.env("MY_NOTE") == ""


def test_a_name_whose_last_line_cannot_be_read_is_unset_not_its_older_value(home, core):
    write(home, b"AV_ONE=older", b"AV_ONE=" + BAD)
    assert core.env("AV_ONE") == ""
    write(home, b"AV_ONE=" + BAD, b"AV_ONE=newer")
    os.utime(home / ".env", ns=(1, 1))  # another time, so the file is read again
    assert core.env("AV_ONE") == "newer"


def test_the_log_names_the_line_and_the_variable_once_and_never_a_value(home, core, caplog):
    write(home, b"AV_ONE=1", b"# " + BAD, b"export MY_NOTE=" + BAD, b"madeUpPart=" + BAD, BAD + b"_KEY=made-up", b"made-up " + BAD)
    with caplog.at_level(logging.DEBUG):
        assert core.env("AV_ONE") == "1"
        assert core.env("AV_TWO") == ""
    assert [r.getMessage() for r in caplog.records] == [
        "av-events: .env line 3 (MY_NOTE) is not UTF-8 and was not read",
        "av-events: .env line 4 is not UTF-8 and was not read",
        "av-events: .env line 5 is not UTF-8 and was not read",
        "av-events: .env line 6 is not UTF-8 and was not read",
    ]


def test_telegram_is_offered_while_its_own_line_may_be_the_one_not_read(home, core, monkeypatch):
    monkeypatch.delenv(core.TELEGRAM_TOKEN_ENV, raising=False)
    cases = [
        ([b"MY_NOTE=" + BAD], False),
        ([b"# " + BAD], False),
        ([b"MY_NOTE=" + BAD, b"TELEGRAM_BOT_TOKEN=made-up"], True),
        ([b"TELEGRAM_BOT_TOKEN=" + BAD], True),
        ([b"TELEGRAM_BOT_TOKEN=" + BAD, b"TELEGRAM_BOT_TOKEN="], False),
        ([BAD + b"=made-up"], True),
    ]
    for at, (lines, offered) in enumerate(cases):
        write(home, *lines)
        os.utime(home / ".env", ns=(at + 1, at + 1))
        assert core.telegram_offered() is offered, at
