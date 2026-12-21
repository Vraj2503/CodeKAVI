"""Recall cards persist per user and repo in Supabase; without the table, the page keeps them."""

import logging

import pytest

from rune.tour.recall_store import (
    MAX_CARDS,
    MAX_STORE_BYTES,
    RECALL_TABLE,
    TABLE_RECHECK_S,
    RecallStore,
    recall_store_problem,
)

USER, OTHER = "user-a", "user-b"
KEY = "octo/demo"


def cards(n: int, history: int = 1) -> dict:
    return {
        "v": 1,
        "predict": True,
        "cards": {
            f"map:{i}": {"box": 1, "due": 1766000000000 + i, "history": [{"t": 1765000000000, "ok": True}] * history}
            for i in range(n)
        },
    }


class FakeSupabase:
    """Rows keyed by (user_id, repo_key); each executed query is recorded as its op."""

    def __init__(self, fail_with: str | None = None):
        self.rows: dict[tuple[str, str], dict] = {}
        self.fail_with = fail_with
        self.ops: list[str] = []
        self._query: dict = {}

    def table(self, name):
        assert name == RECALL_TABLE
        self._query = {}
        return self

    def select(self, columns):
        self._query = {"op": "select"}
        return self

    def upsert(self, row):
        self._query = {"op": "upsert", "row": row}
        return self

    def eq(self, column, value):
        self._query[column] = value
        return self

    def limit(self, n):
        return self

    def execute(self):
        query, self._query = self._query, {}
        self.ops.append(query["op"])
        if self.fail_with:
            raise RuntimeError(self.fail_with)
        if query["op"] == "upsert":
            row = query["row"]
            self.rows[(row["user_id"], row["repo_key"])] = row
            return type("R", (), {"data": [row]})()
        row = self.rows.get((query["user_id"], query["repo_key"]))
        return type("R", (), {"data": [{"store": row["store"]}] if row else []})()


def _store(supabase) -> RecallStore:
    return RecallStore(lambda: supabase)


# ── Saved and read back ──


def test_a_user_without_cards_gets_persist_true_and_no_store():
    assert _store(FakeSupabase()).get(USER, KEY) == (True, None)


def test_cards_saved_by_one_user_come_back_to_that_user_only():
    supabase = FakeSupabase()
    store = _store(supabase)

    assert store.put(USER, KEY, cards(3)) is True

    assert store.get(USER, KEY) == (True, cards(3))
    assert store.get(OTHER, KEY) == (True, None)
    assert store.get(USER, "octo/other") == (True, None)
    row = supabase.rows[(USER, KEY)]
    assert row["updated_at"] and row["store"] == cards(3)


def test_a_second_save_replaces_the_first():
    store = _store(FakeSupabase())
    store.put(USER, KEY, cards(3))
    store.put(USER, KEY, cards(5))

    persist, saved = store.get(USER, KEY)
    assert persist and saved is not None and len(saved["cards"]) == 5


def test_a_store_without_cards_yet_is_fine():
    store = _store(FakeSupabase())
    assert store.put(USER, KEY, {"v": 1, "predict": False}) is True
    assert store.get(USER, KEY) == (True, {"v": 1, "predict": False})


# ── Shape and size ──


@pytest.mark.parametrize(
    ("bad", "reason"),
    [
        ([], "JSON object"),
        ("cards", "JSON object"),
        ({"cards": []}, "keyed by card id"),
        (cards(MAX_CARDS + 1), "too many cards"),
        ({"cards": {"a": 1}}, "must be an object"),
        ({"cards": {"": {}}}, "card ids"),
        ({"cards": {1: {}}}, "card ids"),
        ({"cards": {"a": {"history": "yesterday"}}}, "history must be a list"),
        ({"cards": {"a": {"due": float("nan")}}}, "plain JSON"),
        ({"cards": {"a": {"seen": {1, 2}}}}, "plain JSON"),
        ({"cards": {"a\x00b": {}}}, "plain JSON"),
        ({"cards": {}, "notes": "x" * MAX_STORE_BYTES}, "too large"),
    ],
)
def test_a_malformed_or_oversized_store_is_refused_without_a_write(bad, reason):
    supabase = FakeSupabase()

    assert reason in (recall_store_problem(bad) or "")
    assert _store(supabase).put(USER, KEY, bad) is False
    assert supabase.ops == []


def test_the_limits_themselves_are_allowed():
    assert recall_store_problem(cards(MAX_CARDS)) is None
    assert MAX_CARDS == 2000 and MAX_STORE_BYTES == 256 * 1024


def test_full_histories_hit_the_size_cap_before_the_card_cap():
    """20 history entries a card (the scheduler's cap) is ~600 bytes, so ~430 cards fill 256 KB."""
    assert recall_store_problem(cards(400, history=20)) is None
    assert "too large" in (recall_store_problem(cards(600, history=20)) or "")


def test_a_row_that_isnt_an_object_reads_as_no_store():
    supabase = FakeSupabase()
    supabase.rows[(USER, KEY)] = {"store": ["not", "a", "store"]}
    assert _store(supabase).get(USER, KEY) == (True, None)


# ── When cards can't persist ──


def test_a_missing_table_says_persist_false_logs_once_and_stops_asking(caplog):
    supabase = FakeSupabase(fail_with="{'code': '42P01', 'message': 'relation \"tour_recall\" does not exist'}")
    store = _store(supabase)

    with caplog.at_level(logging.WARNING, logger="rune.tour.recall_store"):
        assert store.get(USER, KEY) == (False, None)
        assert store.put(USER, KEY, cards(2)) is False
        assert store.get(OTHER, KEY) == (False, None)

    assert supabase.ops == ["select"]  # then skipped
    assert caplog.text.count("004_tour.sql") == 1


def test_a_missing_table_is_asked_about_again_later():
    supabase = FakeSupabase(fail_with="{'code': '42P01', 'message': 'relation \"tour_recall\" does not exist'}")
    store = _store(supabase)
    store.get(USER, KEY)
    store.get(USER, KEY)
    assert supabase.ops == ["select"]

    store._missing_until -= TABLE_RECHECK_S  # ten minutes on: the migration may have run since
    store.get(USER, KEY)
    assert supabase.ops == ["select", "select"]


def test_without_supabase_cards_dont_persist():
    store = _store(None)
    assert store.get(USER, KEY) == (False, None)
    assert store.put(USER, KEY, cards(1)) is False


def test_a_client_that_cant_be_built_is_the_same_as_none():
    def explode():
        raise RuntimeError("bad key")

    store = RecallStore(explode)
    assert store.get(USER, KEY) == (False, None)
    assert store.put(USER, KEY, cards(1)) is False


def test_a_failed_request_says_persist_false_but_the_next_one_tries_again():
    supabase = FakeSupabase(fail_with="connection reset")
    store = _store(supabase)

    assert store.get(USER, KEY) == (False, None)
    assert store.put(USER, KEY, cards(1)) is False

    supabase.fail_with = None
    assert store.put(USER, KEY, cards(1)) is True
    assert store.get(USER, KEY) == (True, cards(1))


@pytest.mark.parametrize(("user", "key"), [("", KEY), (USER, ""), (USER, "x" * 600), (None, KEY)])
def test_an_empty_or_absurd_user_or_repo_key_never_reaches_supabase(user, key):
    supabase = FakeSupabase()
    store = _store(supabase)

    assert store.get(user, key) == (False, None)
    assert store.put(user, key, cards(1)) is False
    assert supabase.ops == []
