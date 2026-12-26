"""The daily AI allowance, counted in this process when there is no Redis."""

from datetime import UTC, datetime
from types import SimpleNamespace

from rune import quota
from rune.quota import TokenTracker


def test_a_new_day_starts_from_zero(monkeypatch):
    monkeypatch.setattr(TokenTracker, "_try_connect_redis", staticmethod(lambda: None))
    today = SimpleNamespace(day=1)
    monkeypatch.setattr(quota, "datetime", SimpleNamespace(now=lambda tz: datetime(2026, 12, today.day, tzinfo=UTC)))
    tracker = TokenTracker()

    tracker.record("user-a", "groq", 500)
    tracker.record("user-a", "groq", 200)
    assert (tracker.get_used("user-a"), tracker.get_used("user-b")) == (700, 0)

    today.day = 2
    assert tracker.get_used("user-a") == 0
    assert tracker.get_global_used_usd() == 0
