"""av-elicit: the quiet hours are in the community's zone (AV_COMMUNITY_TIMEZONE), India time when unset."""

from __future__ import annotations

from datetime import datetime, timezone

WINTER = datetime(2026, 12, 2, 15, 30, tzinfo=timezone.utc).timestamp()  # 21:00 IST, 07:30 PST
SUMMER = datetime(2027, 7, 1, 15, 30, tzinfo=timezone.utc).timestamp()  # 21:00 IST, 08:30 PDT


def test_default_is_india_time(plugin, monkeypatch):
    monkeypatch.delenv("AV_COMMUNITY_TIMEZONE", raising=False)
    assert plugin.in_quiet_hours(WINTER) is False
    for unknown in ("Mars/Olympus", "../etc/passwd", " "):
        monkeypatch.setenv("AV_COMMUNITY_TIMEZONE", unknown)
        assert plugin.in_quiet_hours(WINTER) is False


def test_a_los_angeles_community_keeps_22_to_08_pacific_through_daylight_time(plugin, monkeypatch):
    monkeypatch.setenv("AV_COMMUNITY_TIMEZONE", "America/Los_Angeles")
    assert plugin.in_quiet_hours(WINTER) is True
    assert plugin.in_quiet_hours(SUMMER) is False
