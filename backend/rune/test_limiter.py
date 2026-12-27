"""The request limit, counted in Redis and, when Redis doesn't answer, in this process."""

from collections import Counter

import pytest
from fastapi import APIRouter, Depends, FastAPI
from fastapi.testclient import TestClient
from redis.exceptions import ConnectionError as RedisConnectionError

from rune import limiter


class FakeRedis:
    """Runs what the limiter's script does."""

    def __init__(self) -> None:
        self.counts: Counter[str] = Counter()
        self.down = False

    async def eval(self, _script, _numkeys, key, times, window_ms):
        if self.down:
            raise RedisConnectionError("Connection closed by server.")
        self.counts[key] += 1
        return window_ms if self.counts[key] > times else 0


@pytest.fixture
def client():
    limiter._local_buckets.clear()
    router = APIRouter()

    @router.get("/chat/{repo_id}", dependencies=[Depends(limiter.per_minute(2))])
    async def read(repo_id: str):
        return repo_id

    @router.post("/chat/{repo_id}", dependencies=[Depends(limiter.per_minute(2))])
    async def ask(repo_id: str):
        return repo_id

    app = FastAPI()
    app.include_router(router, prefix="/api")
    return TestClient(app, raise_server_exceptions=False)


@pytest.mark.parametrize("counted_in", ["redis", "this process"])
def test_every_repo_shares_one_allowance_and_the_refusal_says_how_long_to_wait(client, monkeypatch, counted_in):
    monkeypatch.setattr(limiter, "_redis", FakeRedis() if counted_in == "redis" else None)

    answers = [client.get(f"/api/chat/{repo_id}") for repo_id in ("aaa", "bbb", "ccc")]

    assert [answer.status_code for answer in answers] == [200, 200, 429]
    assert 0 < int(answers[-1].headers["Retry-After"]) <= 60
    assert client.post("/api/chat/aaa").status_code == 200  # another route


def test_when_redis_stops_answering_requests_are_counted_here(client, monkeypatch):
    redis = FakeRedis()
    monkeypatch.setattr(limiter, "_redis", redis)
    assert client.get("/api/chat/aaa").status_code == 200

    redis.down = True

    assert [client.get("/api/chat/aaa").status_code for _ in range(3)] == [200, 200, 429]
