"""The circuit breaker all users share: after five failures in a row a provider rests for a minute."""

from types import SimpleNamespace

from rune.llm import providers


def test_after_the_rest_one_call_at_a_time_tries_the_provider_again(monkeypatch):
    clock = SimpleNamespace(now=1000.0)
    monkeypatch.setattr(providers, "time", SimpleNamespace(time=lambda: clock.now))
    breaker = providers.CircuitBreaker(name="demo", failure_threshold=5, reset_timeout=60)
    for _ in range(5):
        assert breaker.can_execute()
        breaker.record_failure()
    assert not breaker.can_execute()

    clock.now += 61
    assert [breaker.can_execute() for _ in range(3)] == [True, False, False]

    clock.now += 61  # that trial never reported back (its user left): another one may try
    assert breaker.can_execute()
    breaker.record_success()
    assert all(breaker.can_execute() for _ in range(3))
