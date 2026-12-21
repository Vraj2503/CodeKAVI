"""The Tour's routes (rune/routes/tour.py) against an in-memory cache.

What's under test is the HTTP edge: revalidation, the error codes the page maps to its own copy,
and the request bodies the routes refuse. The prose job, Zilliz, the grader and the quota tracker
are stubbed, so nothing here calls a model or the network.
"""

from __future__ import annotations

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from rune import limiter, vectorstore
from rune.auth import verify_supabase_token
from rune.cache import PIPELINE_VERSION, AnalysisCache
from rune.embedding import EmbeddingProviderUnavailable
from rune.index_status import make_status
from rune.routes import tour as tour_routes
from rune.routes.dependencies import get_cache
from rune.task_registry import BackgroundTaskRegistry

REPO = "0123456789ab"
USER = "user-a"
ROUTES = "app/routes.py"
MODELS = "app/models.py"
SERVICE = "app/service.py"


def _record(**extra) -> dict:
    profiles = [
        {"path": p, "role": role, "importance_score": 1.0, "loc": 30, "lines": 40, "language": "Python"}
        for p, role in ((ROUTES, "router"), (MODELS, "data"), (SERVICE, "core_module"))
    ]
    edges = [
        {"source": ROUTES, "target": SERVICE, "specifiers": ["run"], "line": 2},
        {"source": SERVICE, "target": MODELS, "specifiers": ["Item"], "line": 1},
    ]
    return {
        "pipeline_version": PIPELINE_VERSION,
        "owner": "octo",
        "repo_name": "shop",
        "owner_user_id": USER,
        "repo_signature": "octo/shop@abc1234",
        "_origin_repo_id": REPO,
        "repo_data": {"files": [], "tree": []},
        "file_profiles": profiles,
        "dep_data": {"edges": edges, "adjacency": {ROUTES: [SERVICE], SERVICE: [MODELS]}},
        **extra,
    }


FACTS = {
    ROUTES: {
        "purpose": "Item endpoints.",
        "routes": ["GET /items"],
        "symbols": [{"name": "list_items", "kind": "function", "line": 8, "end_line": 20, "complexity": 4}],
    },
    MODELS: {"purpose": "Tables.", "symbols": [{"name": "Item", "kind": "class", "line": 12, "end_line": 30}]},
}


class FakeTracker:
    def check_quota(self, user_id):
        return True

    def get_remaining(self, user_id):
        return 1_000_000


class FakeZilliz:
    uri, token = "https://zilliz.test", "token"

    def __init__(self, hits):
        self.hits = hits
        self.searches = 0

    async def search(self, question, repo_id, **kwargs):
        self.searches += 1
        return self.hits


@pytest.fixture
def cache():
    in_memory = AnalysisCache()
    in_memory._redis_available = False
    in_memory._supabase_available = False
    return in_memory


@pytest.fixture
def client(cache, monkeypatch):
    limiter._local_buckets.clear()
    tour_routes._MODELS.clear()
    monkeypatch.setattr(tour_routes, "_start_text", lambda *args, **kwargs: False)  # no prose job, no model call
    monkeypatch.setattr(tour_routes, "get_token_tracker", lambda: FakeTracker())
    application = FastAPI()
    application.include_router(tour_routes.router, prefix="/api")
    application.state.task_registry = BackgroundTaskRegistry()
    application.dependency_overrides[get_cache] = lambda: cache
    application.dependency_overrides[verify_supabase_token] = lambda: USER
    return TestClient(application)


def _seed(cache: AnalysisCache, **extra) -> None:
    cache.set(REPO, _record(**extra))
    cache.facts.put(REPO, FACTS)


def _zilliz(monkeypatch, hits: list[dict]) -> FakeZilliz:
    fake = FakeZilliz(hits)
    monkeypatch.setattr(vectorstore, "zilliz_client", fake)
    return fake


# ── GET /tour ──


def test_the_tour_revalidates_with_an_etag(client, cache):
    _seed(cache)
    first = client.get(f"/api/tour/{REPO}")
    assert first.status_code == 200
    tag = first.headers["etag"]
    assert tag.startswith('W/"') and first.headers["cache-control"] == "private, no-cache"
    assert first.json()["recallOrder"]

    again = client.get(f"/api/tour/{REPO}", headers={"If-None-Match": tag})
    assert again.status_code == 304 and again.content == b""
    assert again.headers["etag"] == tag


def test_a_first_analysis_has_no_changes(client, cache):
    _seed(cache, last_change_map=None)
    assert client.get(f"/api/tour/{REPO}").json()["changes"] is None


# ── Ask ──


def test_ask_without_a_usable_index_is_search_unavailable_and_embeds_nothing(client, cache, monkeypatch):
    _seed(cache, index_status=make_status("failed"))
    zilliz = _zilliz(monkeypatch, [{"file_path": ROUTES, "score": 0.9}])

    response = client.post(f"/api/tour/{REPO}/ask", json={"question": "Where are items listed?"})

    assert response.status_code == 503
    assert response.json()["detail"]["error"] == "search_unavailable"
    assert response.json()["detail"]["reason"] == "failed"
    assert zilliz.searches == 0


def test_ask_while_indexing_with_nothing_found_yet_is_search_unavailable(client, cache, monkeypatch):
    _seed(cache, index_status=make_status("pending"))
    _zilliz(monkeypatch, [])

    response = client.post(f"/api/tour/{REPO}/ask", json={"question": "Where are items listed?"})

    assert response.status_code == 503
    assert response.json()["detail"]["reason"] == "indexing"


@pytest.mark.parametrize(
    ("state", "reason"),
    [("empty", "empty"), ("not_configured", "not_indexed"), ("interrupted", "failed"), (None, "not_indexed")],
)
def test_ask_says_why_there_is_nothing_to_search(client, cache, monkeypatch, state, reason):
    _seed(cache, **({"index_status": make_status(state)} if state else {}))
    _zilliz(monkeypatch, [])

    response = client.post(f"/api/tour/{REPO}/ask", json={"question": "Where are items listed?"})

    assert response.status_code == 503
    assert response.json()["detail"]["reason"] == reason


def test_ask_while_the_embedding_provider_is_down_is_search_unavailable(client, cache, monkeypatch):
    _seed(cache, index_status=make_status("complete"))
    zilliz = _zilliz(monkeypatch, [])

    async def down(*_args, **_kwargs):
        raise EmbeddingProviderUnavailable("local", "local_embedding_server_unavailable")

    monkeypatch.setattr(zilliz, "search", down)

    response = client.post(f"/api/tour/{REPO}/ask", json={"question": "Where are items listed?"})

    assert response.status_code == 503
    assert response.json()["detail"]["reason"] == "unavailable"


def test_ask_on_a_complete_index_with_no_match_is_an_empty_tour(client, cache, monkeypatch):
    _seed(cache, index_status=make_status("complete"))
    _zilliz(monkeypatch, [])

    response = client.post(f"/api/tour/{REPO}/ask", json={"question": "Where is the GPU kernel?"})

    assert response.status_code == 200
    assert response.json()["matched"] == []


def test_ask_cites_a_file_of_classes_only_at_its_first_class(client, cache, monkeypatch):
    _seed(cache, index_status=make_status("complete"))
    _zilliz(monkeypatch, [{"file_path": MODELS, "score": 0.8}])

    response = client.post(f"/api/tour/{REPO}/ask", json={"question": "Where are items stored?"})

    assert response.status_code == 200
    step = next(s for s in response.json()["steps"] if s["files"] == [MODELS])
    assert step["cite"] == {"file": MODELS, "line": 12}


# ── Grade ──


def test_when_no_model_can_grade_it_is_a_503(client, cache, monkeypatch):
    from rune.tour import grade

    _seed(cache)
    card = "why:" + client.get(f"/api/tour/{REPO}").json()["deck"][0]["id"]

    async def unavailable(*args, **kwargs):
        return {"ok": False, "error": "unavailable", "message": grade.MESSAGES["unavailable"]}

    monkeypatch.setattr(grade, "grade_answer", unavailable)
    response = client.post(f"/api/tour/{REPO}/grade", json={"card": card, "answer": "It lists items, then pages."})

    assert response.status_code == 503
    assert response.json()["detail"]["error"] == "grader_unavailable"


# ── Recall ──


@pytest.mark.parametrize(
    ("body", "status"),
    [
        (b"", 400),
        (b"   ", 400),
        (b"{not json", 400),
        (b"[" * 50_000 + b"]" * 50_000, 400),  # too deep to parse: a 400, not a 500
        (b"[1, 2]", 422),
        (b"x" * 300_001, 413),
    ],
    ids=["empty", "blank", "not-json", "too-deep", "not-an-object", "too-large"],
)
def test_a_recall_body_that_cant_be_a_store_is_refused(client, cache, body, status):
    _seed(cache)
    response = client.put(f"/api/tour/{REPO}/recall", content=body, headers={"Content-Type": "application/json"})
    assert response.status_code == status
    assert isinstance(response.json()["detail"], dict) and response.json()["detail"]["error"]


def test_a_valid_recall_store_is_accepted(client, cache):
    _seed(cache)
    store = {"v": 1, "cards": {"why:x": {"box": 1, "due": None, "history": [{"t": 1, "ok": True}]}}}
    response = client.put(f"/api/tour/{REPO}/recall", json=store)
    assert response.status_code == 200
    assert response.json() == {"persist": False}  # no Supabase here: the page keeps the cards


def test_another_users_analysis_is_not_served(client, cache):
    cache.set(REPO, {**_record(), "owner_user_id": "someone-else"})
    assert client.get(f"/api/tour/{REPO}").status_code in (403, 404)
