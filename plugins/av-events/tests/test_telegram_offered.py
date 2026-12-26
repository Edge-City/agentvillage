"""The one read of "does this box offer Telegram", and the approvals chat line it keeps or leaves out.

- `_core.telegram_offered()`: a non-empty `TELEGRAM_BOT_TOKEN` through `_core.env` (process environment, else
  `$HERMES_HOME/.env`; blank in the process environment is no token). Any failure: True.
- `_approval.chat_line_for_box(text)`: on a box with no Telegram, `text` with `APPROVALS_CHAT_LINE` left out and
  nothing added; on every box today, or when the read fails, `text` unchanged.
- No changed plugin reads the token other than through `_core.telegram_offered` (a source test).

The conftest's `telegram_box` starts every test with a placeholder token in the process environment.
"""

from __future__ import annotations

import ast
import sys
from pathlib import Path

import pytest

PLUGINS = Path(__file__).resolve().parents[2]
LINE = "\nOpen approvals chat: https://t.me/AgentVillageApprovalsBot"


@pytest.fixture()
def core(plugin, av):
    return sys.modules[f"{av.MODULE_NAME}._core"]


@pytest.fixture()
def approval(plugin, av):
    return sys.modules[f"{av.MODULE_NAME}._approval"]


def no_token(monkeypatch):
    monkeypatch.delenv("TELEGRAM_BOT_TOKEN", raising=False)


# --------------------------------------------------------------------------
# The read's truth table
# --------------------------------------------------------------------------


def test_a_token_in_the_process_environment_is_telegram(core):
    assert core.telegram_offered() is True


def test_a_token_only_in_the_box_env_file_is_telegram(core, home, monkeypatch):
    no_token(monkeypatch)
    (home / ".env").write_text("TELEGRAM_BOT_TOKEN=placeholder-token\n", encoding="utf-8")
    assert core.telegram_offered() is True


def test_no_token_anywhere_is_no_telegram(core, monkeypatch):
    no_token(monkeypatch)
    assert core.telegram_offered() is False


def test_a_blank_token_is_no_telegram_and_wins_over_the_env_file(core, home, monkeypatch):
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "")
    assert core.telegram_offered() is False
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "   ")
    assert core.telegram_offered() is False
    (home / ".env").write_text("TELEGRAM_BOT_TOKEN=placeholder-token\n", encoding="utf-8")
    assert core.telegram_offered() is False  # a blank in the process environment is authoritative (`_core.env`)
    no_token(monkeypatch)
    assert core.telegram_offered() is True


def test_a_blank_token_in_the_env_file_is_no_telegram(core, home, monkeypatch):
    no_token(monkeypatch)
    (home / ".env").write_text("TELEGRAM_BOT_TOKEN=\n", encoding="utf-8")
    assert core.telegram_offered() is False


def test_a_reader_that_raises_is_telegram(core, monkeypatch):
    no_token(monkeypatch)

    def boom(_name):
        raise RuntimeError("boom")

    monkeypatch.setattr(core, "env", boom)
    assert core.telegram_offered() is True


def test_the_read_returns_only_a_bool(core):
    assert core.telegram_offered() is True and core.TELEGRAM_TOKEN_ENV == "TELEGRAM_BOT_TOKEN"


# --------------------------------------------------------------------------
# chat_line_for_box
# --------------------------------------------------------------------------


def test_the_chat_line_keeps_todays_value(approval):
    assert approval.APPROVALS_CHAT_URL == "https://t.me/AgentVillageApprovalsBot"
    assert approval.APPROVALS_CHAT_LINE == LINE


def test_todays_box_keeps_the_line(approval):
    text = "The resident has been asked." + LINE
    assert approval.chat_line_for_box(text) == text


def test_no_telegram_leaves_the_line_out_and_adds_nothing(approval, monkeypatch):
    no_token(monkeypatch)
    assert approval.chat_line_for_box("The resident has been asked." + LINE) == "The resident has been asked."
    assert approval.chat_line_for_box("No line here.") == "No line here."


def test_a_failed_read_keeps_the_line(approval, core, monkeypatch):
    no_token(monkeypatch)

    def boom(*_args, **_kwargs):
        raise RuntimeError("boom")

    monkeypatch.setattr(core, "env", boom)
    text = "Asked." + LINE
    assert approval.chat_line_for_box(text) == text
    monkeypatch.setattr(core, "telegram_offered", boom)
    assert approval.chat_line_for_box(text) == text


# --------------------------------------------------------------------------
# One read: the source test
# --------------------------------------------------------------------------

#: Every file of the plugins whose words depend on Telegram. Only av-events' `_core.py` may name the token.
CHANGED = (sorted((PLUGINS / "av-events").glob("*.py")) + sorted((PLUGINS / "village-bridge").glob("*.py"))
           + [PLUGINS / "av-display" / "__init__.py"])
THE_READER = PLUGINS / "av-events" / "_core.py"


def _code_strings(path: Path) -> list[str]:
    tree = ast.parse(path.read_text(encoding="utf-8"))
    docstrings = {id(node.value) for node in ast.walk(tree) if isinstance(node, ast.Expr)
                  and isinstance(node.value, ast.Constant) and isinstance(node.value.value, str)}
    return [node.value for node in ast.walk(tree)
            if isinstance(node, ast.Constant) and isinstance(node.value, str) and id(node) not in docstrings]


def test_only_core_names_the_telegram_token():
    assert THE_READER in CHANGED and len(CHANGED) > 20
    named = {path.relative_to(PLUGINS).as_posix() for path in CHANGED
             if any("TELEGRAM_BOT_TOKEN" in s or "TELEGRAM_TOKEN_ENV" in s for s in _code_strings(path))}
    assert named == {"av-events/_core.py"}
    # Nor is av-events' constant for it used anywhere but in `_core.py`.
    for path in CHANGED:
        if path == THE_READER:
            continue
        tree = ast.parse(path.read_text(encoding="utf-8"))
        names = {n.attr for n in ast.walk(tree) if isinstance(n, ast.Attribute)}
        names |= {n.id for n in ast.walk(tree) if isinstance(n, ast.Name)}
        names |= {a.name for n in ast.walk(tree) if isinstance(n, ast.ImportFrom) for a in n.names}
        assert "TELEGRAM_TOKEN_ENV" not in names, path


def test_the_reader_reads_through_env_and_the_others_call_it():
    tree = ast.parse(THE_READER.read_text(encoding="utf-8"))
    [fn] = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "telegram_offered"]
    calls = {n.func.id for n in ast.walk(fn) if isinstance(n, ast.Call) and isinstance(n.func, ast.Name)}
    assert "env" in calls
    for rel in ("av-events/_approval.py", "village-bridge/_mini_apps.py", "av-display/__init__.py"):
        tree = ast.parse((PLUGINS / rel).read_text(encoding="utf-8"))
        attrs = {n.func.attr for n in ast.walk(tree) if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute)}
        assert "telegram_offered" in attrs, rel
