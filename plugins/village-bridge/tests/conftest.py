"""Fixtures for the village-bridge suite."""

from __future__ import annotations

import pytest


@pytest.fixture(autouse=True)
def telegram_box(monkeypatch):
    """Every test starts on a box as every box is today, with Telegram: a placeholder bot token in the process
    environment, which av-events' `_core.telegram_offered` reads first when another suite in the same run has left
    `hermes_plugins.av_events` loaded. The approval instructions keep today's words."""
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "placeholder-token")
