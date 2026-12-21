"""The Tour's artifacts (call traces, prose) live in their own three-tier store, beside the record."""

import base64
import json
import logging
import zlib
from collections.abc import Callable

import pytest

from rune.cache import AnalysisCache
from rune.tour import store as store_mod
from rune.tour.store import TABLE_RECHECK_S, TOUR_TABLE, TOUR_TTL_SECONDS, TourStore, decode_blob, encode_blob

REPO = "aaaaaaaaaaaa"
CALLS = {
    "v": 1,
    "sha": "abc1234",
    "files": [{"p": "app/main.py", "n": 12, "imp": 0}],
    "calls": [[0, 1, [3], None, None]],
}
TEXT = {"v": 1, "status": "ready", "stops": [{"id": "api", "lede": "Requests come in here."}]}


# ── Fakes ──


class FakeRedis:
    def __init__(self):
        self.values: dict[str, str] = {}
        self.ttls: dict[str, int] = {}
        self.gets: list[str] = []

    def set(self, key, value, ex=None, nx=False):
        if nx and key in self.values:
            return None
        self.values[key] = value
        self.ttls[key] = ex
        return True

    def get(self, key):
        self.gets.append(key)
        return self.values.get(key)

    def delete(self, *keys):
        for key in keys:
            self.values.pop(key, None)


class FakeSupabase:
    """Rows keyed by (repo_id, kind); each executed query is recorded as (op, filters)."""

    def __init__(self, fail_with: str | None = None):
        self.rows: dict[tuple[str, str], dict] = {}
        self.fail_with = fail_with
        self.calls: list[tuple[str, dict]] = []
        self.after_select: Callable[[], None] | None = None  # runs once, after a select has read its row
        self._query: dict = {}

    def table(self, name):
        assert name == TOUR_TABLE
        self._query = {}
        return self

    def upsert(self, row):
        self._query = {"op": "upsert", "row": row}
        return self

    def select(self, columns):
        self._query = {"op": "select", "columns": columns}
        return self

    def delete(self):
        self._query = {"op": "delete"}
        return self

    def eq(self, column, value):
        self._query[column] = value
        return self

    def limit(self, n):
        return self

    def execute(self):
        query, self._query = self._query, {}
        self.calls.append((query["op"], query))
        if self.fail_with:
            raise RuntimeError(self.fail_with)
        if query["op"] == "upsert":
            row = query["row"]
            self.rows[(row["repo_id"], row["kind"])] = row
            return type("R", (), {"data": [row]})()
        if query["op"] == "delete":
            self.rows = {k: v for k, v in self.rows.items() if k[0] != query["repo_id"]}
            return type("R", (), {"data": []})()
        row = self.rows.get((query["repo_id"], query["kind"]))
        result = type("R", (), {"data": [{"blob": row["blob"]}] if row else []})()
        if self.after_select is not None:
            hook, self.after_select = self.after_select, None
            hook()
        return result

    def ops(self, op: str) -> int:
        return sum(1 for name, _ in self.calls if name == op)


def _store(redis=None, supabase=None, background=None) -> TourStore:
    return TourStore(lambda: redis, lambda: supabase, run_in_background=background or (lambda work: work()))


# ── The blob ──


def test_the_blob_is_base64_of_zlib_of_json():
    blob = encode_blob(CALLS)

    assert json.loads(zlib.decompress(base64.b64decode(blob))) == CALLS
    assert decode_blob(blob) == CALLS
    assert decode_blob(blob.encode("ascii")) == CALLS  # a Redis client without decode_responses


@pytest.mark.parametrize(
    "bad", ["", "not base64 at all!", base64.b64encode(b"not zlib").decode(), encode_blob({})[:-8]]
)
def test_a_blob_that_doesnt_decode_is_none(bad):
    assert decode_blob(bad) is None


def test_a_blob_holding_something_other_than_an_object_is_none():
    assert decode_blob(base64.b64encode(zlib.compress(b"[1, 2]")).decode()) is None


# ── Tiers ──


def test_memory_answers_with_a_fresh_copy_each_time():
    store = _store()
    store.put(REPO, "calls", CALLS)

    got = store.get(REPO, "calls")
    assert got == CALLS
    got["files"].clear()
    assert store.get(REPO, "calls") == CALLS
    assert store.get(REPO, "text") is None


def test_redis_holds_the_same_blob_under_its_own_key_with_the_records_ttl():
    redis = FakeRedis()
    _store(redis=redis).put(REPO, "text", TEXT)

    key = f"codekavi:tour:{REPO}:text"
    assert decode_blob(redis.values[key]) == TEXT
    assert redis.ttls[key] == TOUR_TTL_SECONDS == 24 * 60 * 60


def test_after_a_restart_redis_answers_and_fills_memory():
    redis = FakeRedis()
    _store(redis=redis).put(REPO, "calls", CALLS)

    restarted = _store(redis=redis)
    assert restarted.get(REPO, "calls") == CALLS
    assert restarted.get(REPO, "calls") == CALLS
    assert redis.gets == [f"codekavi:tour:{REPO}:calls"]  # the second read came from memory


def test_supabase_keeps_one_row_per_kind_and_answers_once_redis_has_expired():
    redis, supabase = FakeRedis(), FakeSupabase()
    store = _store(redis=redis, supabase=supabase)
    store.put(REPO, "calls", CALLS)
    store.put(REPO, "text", TEXT)

    assert set(supabase.rows) == {(REPO, "calls"), (REPO, "text")}
    row = supabase.rows[(REPO, "calls")]
    assert row["blob"] == redis.values[f"codekavi:tour:{REPO}:calls"]
    assert row["updated_at"]

    redis.values.clear()  # expired
    restarted = _store(redis=redis, supabase=supabase)
    assert restarted.get(REPO, "text") == TEXT
    assert decode_blob(redis.values[f"codekavi:tour:{REPO}:text"]) == TEXT  # refilled
    supabase.calls.clear()
    assert restarted.get(REPO, "text") == TEXT
    assert supabase.calls == []  # now in memory


def test_a_blob_in_redis_that_doesnt_decode_falls_through_to_supabase():
    redis, supabase = FakeRedis(), FakeSupabase()
    _store(supabase=supabase).put(REPO, "calls", CALLS)
    redis.values[f"codekavi:tour:{REPO}:calls"] = "garbage"

    assert _store(redis=redis, supabase=supabase).get(REPO, "calls") == CALLS


def test_a_read_never_overwrites_what_a_newer_put_saved():
    """A put that lands while a read is asking Supabase is newer than what the read found."""
    redis, supabase = FakeRedis(), FakeSupabase()
    _store(supabase=supabase).put(REPO, "text", {"status": "pending"})
    store = _store(redis=redis, supabase=supabase)
    # The prose job finishes after the read's select has found "pending", before the read fills the tiers.
    supabase.after_select = lambda: store.put(REPO, "text", {"status": "ready"})

    assert store.get(REPO, "text") == {"status": "pending"}  # what that read found

    assert store.get(REPO, "text") == {"status": "ready"}
    assert decode_blob(redis.values[f"codekavi:tour:{REPO}:text"]) == {"status": "ready"}


def test_an_unknown_kind_is_refused():
    store = _store()
    with pytest.raises(ValueError, match="calls, text"):
        store.put(REPO, "graph", {})
    with pytest.raises(ValueError):
        store.get(REPO, "graph")


# ── Supabase writes ──


def test_a_slow_older_upload_never_lands_after_a_newer_one():
    jobs: list[Callable[[], None]] = []
    supabase = FakeSupabase()
    store = _store(supabase=supabase, background=jobs.append)
    store.put(REPO, "text", {"status": "pending"})
    store.put(REPO, "text", {"status": "ready"})

    for job in reversed(jobs):  # the newer upload runs first, the older one after it
        job()

    assert decode_blob(supabase.rows[(REPO, "text")]["blob"]) == {"status": "ready"}
    assert supabase.ops("upsert") == 1  # the overtaken one wasn't sent


def test_a_delete_drops_uploads_not_yet_under_way():
    jobs: list[Callable[[], None]] = []
    supabase = FakeSupabase()
    store = _store(supabase=supabase, background=jobs.append)
    store.put(REPO, "calls", CALLS)

    store.delete(REPO)
    for job in jobs:
        job()

    assert supabase.rows == {}
    assert supabase.ops("upsert") == 0


def test_a_missing_table_is_reported_once_and_memory_and_redis_still_serve(caplog):
    redis = FakeRedis()
    supabase = FakeSupabase(fail_with="{'code': 'PGRST205', 'message': 'Could not find the table'}")
    store = _store(redis=redis, supabase=supabase)

    with caplog.at_level(logging.WARNING, logger="rune.tour.store"):
        store.put(REPO, "calls", CALLS)
        store.put(REPO, "text", TEXT)
        store.put("bbbbbbbbbbbb", "calls", CALLS)
        assert store.get("bbbbbbbbbbbb", "text") is None
        store.delete("cccccccccccc")

    assert supabase.ops("upsert") == 1  # then skipped
    assert supabase.ops("select") == supabase.ops("delete") == 0
    assert caplog.text.count("004_tour.sql") == 1
    assert store.get(REPO, "calls") == CALLS
    assert _store(redis=redis).get(REPO, "text") == TEXT


def test_a_missing_table_is_asked_about_again_later():
    supabase = FakeSupabase(fail_with="{'code': 'PGRST205', 'message': 'Could not find the table'}")
    store = _store(supabase=supabase)
    assert store.get(REPO, "text") is None
    assert store.get(REPO, "text") is None
    assert supabase.ops("select") == 1

    store._missing_until -= TABLE_RECHECK_S  # ten minutes on: the migration may have run since
    store.get(REPO, "text")
    assert supabase.ops("select") == 2


def test_a_blob_that_inflates_past_the_cap_is_refused(monkeypatch):
    monkeypatch.setattr(store_mod, "_MAX_JSON_BYTES", 64)
    assert decode_blob(encode_blob({"x": "y" * 1000})) is None
    assert decode_blob(encode_blob({"x": 1})) == {"x": 1}


def test_a_failed_read_is_a_miss_and_not_remembered():
    supabase = FakeSupabase()
    _store(supabase=supabase).put(REPO, "calls", CALLS)
    restarted = _store(supabase=supabase)

    supabase.fail_with = "connection reset"
    assert restarted.get(REPO, "calls") is None
    supabase.fail_with = None
    assert restarted.get(REPO, "calls") == CALLS


def test_redis_failures_never_reach_the_caller():
    class BrokenRedis:
        def set(self, *a, **k):
            raise ConnectionError("down")

        get = delete = set

    store = _store(redis=BrokenRedis(), supabase=FakeSupabase())
    store.put(REPO, "calls", CALLS)
    assert store.get(REPO, "calls") == CALLS
    store.delete(REPO)
    assert store.get(REPO, "calls") is None


# ── Delete ──


def test_delete_clears_every_kind_from_every_tier():
    redis, supabase = FakeRedis(), FakeSupabase()
    store = _store(redis=redis, supabase=supabase)
    store.put(REPO, "calls", CALLS)
    store.put(REPO, "text", TEXT)
    store.put("bbbbbbbbbbbb", "calls", CALLS)

    store.delete(REPO)

    assert store.get(REPO, "calls") is None and store.get(REPO, "text") is None
    assert _store(redis=redis, supabase=supabase).get(REPO, "calls") is None
    assert set(redis.values) == {"codekavi:tour:bbbbbbbbbbbb:calls"}
    assert set(supabase.rows) == {("bbbbbbbbbbbb", "calls")}


def test_deleting_an_analysis_deletes_its_tour_artifacts():
    cache = AnalysisCache()
    cache._redis_available = False
    cache._supabase_available = False
    cache.tour.put(REPO, "calls", CALLS)
    cache.tour.put(REPO, "text", TEXT)

    cache.delete(REPO)

    assert cache.tour.get(REPO, "calls") is None
    assert cache.tour.get(REPO, "text") is None
