"""Deleting an analysis removes everything kept for it, except what another analysis still reads.

The dashboard says it "permanently deletes the saved analysis and chat"; only the chat and the list
entry used to go. An unchanged commit's later analyses are copies that read the first one's facts,
tour and vectors (T5), so those stay until the last copy goes.
"""

from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from rune import fingerprint, session, vectorstore
from rune.auth import verify_supabase_token
from rune.cache import ANALYSIS_VERSION, AnalysisCache
from rune.fact_store import FACTS_TABLE
from rune.routes import chat as chat_routes
from rune.routes.dependencies import get_cache
from rune.settings import settings
from rune.tour.store import TOUR_TABLE

ORIGIN, COPY = "0123456789ab", "fedcba987654"


class _Query:
    """The few PostgREST calls the delete makes, over a list of rows."""

    def __init__(self, supabase: "_Supabase", table: str) -> None:
        self.supabase, self.table = supabase, table
        self.wanted: list[tuple[str, str, bool]] = []
        self.deletes = self.single = False

    def select(self, *_columns):
        return self

    def limit(self, _n):
        return self

    def maybe_single(self):
        self.single = True
        return self

    def delete(self):
        self.deletes = True
        return self

    def eq(self, column, value):
        self.wanted.append((column, value, True))
        return self

    def neq(self, column, value):
        self.wanted.append((column, value, False))
        return self

    def _matches(self, row: dict) -> bool:
        def value(column: str):
            return row["result_json"].get(column[len("result_json->>") :]) if "->>" in column else row[column]

        return all((value(column) == wanted) is equal for column, wanted, equal in self.wanted)

    def execute(self):
        if self.deletes and self.table == self.supabase.refuses_deletes_from:
            raise ConnectionError("Server disconnected without sending a response.")
        rows = self.supabase.rows[self.table]
        found = [row for row in rows if self._matches(row)]
        if self.deletes:
            self.supabase.rows[self.table] = [row for row in rows if row not in found]
        if self.single:
            return SimpleNamespace(data=found[0]) if found else None
        return SimpleNamespace(data=found)


class _Supabase:
    def __init__(self, **rows: list[dict]) -> None:
        self.rows = rows
        self.refuses_deletes_from = ""

    def table(self, name: str) -> _Query:
        return _Query(self, name)

    def ids(self, table: str) -> list[str]:
        return [row.get("repo_id") or row["session_id"] for row in self.rows[table]]


def _analysis(repo_id: str, owner_user_id: str, **extra) -> dict:
    record = {"_analysis_version": ANALYSIS_VERSION, "owner_user_id": owner_user_id, "owner": "octo", **extra}
    return {"repo_id": repo_id, "owner": "octo", "repo_name": "demo", "result_json": {**record, "repo_name": "demo"}}


@pytest.fixture
def world(tmp_path, monkeypatch):
    """user-a's analysis and user-b's copy of it, each in its owner's list with one message."""
    supabase = _Supabase(
        analysis_cache=[
            _analysis(ORIGIN, "user-a", _origin_repo_id=ORIGIN),
            _analysis(COPY, "user-b", _origin_repo_id=ORIGIN, vector_repo_id=ORIGIN),
        ],
        sessions=[
            {"id": "session-a", "user_id": "user-a", "repo_id": ORIGIN},
            {"id": "session-b", "user_id": "user-b", "repo_id": COPY},
        ],
        messages=[{"session_id": "session-a"}, {"session_id": "session-b"}],
        **{FACTS_TABLE: [{"repo_id": ORIGIN}], TOUR_TABLE: [{"repo_id": ORIGIN}]},
    )
    cache = AnalysisCache()
    cache._redis_available = False
    cache._supabase, cache._supabase_available = supabase, True

    clones, prints = tmp_path / "clones", tmp_path / "fingerprints"
    monkeypatch.setattr(session, "CLONE_BASE_DIR", str(clones))
    monkeypatch.setattr(fingerprint, "_FINGERPRINT_DIR", str(prints))
    prints.mkdir()
    for repo_id in (ORIGIN, COPY):
        (clones / f"demo_{repo_id}").mkdir(parents=True)
        (clones / f"demo_{repo_id}" / "app.py").write_text("", encoding="utf-8")
        (prints / f"{repo_id}.json").write_text("{}", encoding="utf-8")

    cleared: list[str] = []
    monkeypatch.setattr(settings, "zilliz_uri", "https://zilliz")
    monkeypatch.setattr(vectorstore, "zilliz_client", SimpleNamespace(clear_repo=cleared.append))

    app = FastAPI()
    app.include_router(chat_routes.router)
    app.dependency_overrides[get_cache] = lambda: cache

    def delete(session_id: str, user_id: str) -> int:
        app.dependency_overrides[verify_supabase_token] = lambda: user_id
        return TestClient(app, raise_server_exceptions=False).delete(f"/session/{session_id}").status_code

    def on_disk() -> set[str]:
        return {p.name for p in clones.iterdir()} | {p.name for p in prints.iterdir()}

    return SimpleNamespace(supabase=supabase, cache=cache, cleared=cleared, delete=delete, on_disk=on_disk)


def test_what_a_copy_reads_stays_until_the_copy_goes_too(world):
    assert world.cache.get(ORIGIN) and world.cache.get(COPY)  # both in memory as well

    assert world.delete("session-a", "user-a") == 200

    assert world.cache.get(ORIGIN) is None
    assert world.supabase.ids("analysis_cache") == [COPY]
    assert world.supabase.ids("sessions") == [COPY] and world.supabase.ids("messages") == ["session-b"]
    assert world.on_disk() == {f"demo_{COPY}", f"{COPY}.json"}
    assert world.supabase.ids(FACTS_TABLE) == world.supabase.ids(TOUR_TABLE) == [ORIGIN]
    assert world.cleared == []

    assert world.delete("session-b", "user-b") == 200

    assert not any(world.supabase.rows.values())
    assert world.on_disk() == set()
    assert world.cleared == [ORIGIN]


def test_a_list_entry_naming_someone_elses_analysis_deletes_only_the_entry(world):
    # Users write their own `sessions` rows, so this id proves nothing.
    world.supabase.rows["sessions"].append({"id": "forged", "user_id": "user-b", "repo_id": ORIGIN})

    assert world.delete("forged", "user-b") == 200

    assert world.supabase.ids("analysis_cache") == [ORIGIN, COPY]
    assert f"demo_{ORIGIN}" in world.on_disk()


def test_someone_elses_session_is_not_found(world):
    assert world.delete("session-a", "user-b") == 404
    assert world.supabase.ids("sessions") == [ORIGIN, COPY]


def test_when_the_analysis_stays_the_session_stays_listed(world):
    world.supabase.refuses_deletes_from = "analysis_cache"

    assert world.delete("session-a", "user-a") == 500

    assert world.supabase.ids("sessions") == [ORIGIN, COPY]
