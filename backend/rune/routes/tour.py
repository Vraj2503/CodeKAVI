"""routes/tour.py — the guided tour (iso walkthrough), decisions of 2026-12-18.

GET  /tour/{repo_id}          the tour model; starts the prose pass on the first open of a commit
POST /tour/{repo_id}/text     retry the prose pass after it failed
GET  /tour/{repo_id}/calls    call traces (CALLS v1) with each file's stage
POST /tour/{repo_id}/ask      a question tour (vector search, so quota-gated)
POST /tour/{repo_id}/grade    grade a free-text answer (quota-gated, 10/min and 60/h per user)
GET  /tour/{repo_id}/recall   this user's recall cards for the repo
PUT  /tour/{repo_id}/recall   save them

Everything the tour shows at once is built from the analysis (rune/tour/model.py). Prose and call
traces live in the tour store keyed by the analysis that produced them (``facts_repo_id``), so every
user who opens the same commit shares them.
"""

from __future__ import annotations

import asyncio
import gzip
import hashlib
import itertools
import json
import logging
import threading
import time
from collections import defaultdict, deque
from typing import Any

from cachetools import TTLCache
from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import Response
from pydantic import BaseModel, Field

from rune.auth import verify_supabase_token
from rune.cache import AnalysisCache
from rune.embedding import EmbeddingProviderUnavailable
from rune.fact_store import facts_repo_id, lead_symbol
from rune.index_status import (
    COMPLETE,
    EMPTY,
    FAILED,
    INTERRUPTED,
    NOT_CONFIGURED,
    PARTIAL,
    PENDING,
    resolve_index_status,
    vector_repo_id,
)
from rune.limiter import per_minute
from rune.quota import get_token_tracker
from rune.routes.dependencies import get_cache
from rune.routes.visualize import _load_repo
from rune.tour.model import build_model, in_stages, parse_signature
from rune.tour.text import TEXT_VERSION, design_questions, pending, usable, write_text
from rune.utils import run_sync

logger = logging.getLogger(__name__)

router = APIRouter()

#: Built models, keyed by (analysis, prose timestamp): rebuilding costs ~0.1 s and a facts read.
_MODELS: TTLCache = TTLCache(maxsize=32, ttl=600)
_MODELS_LOCK = threading.Lock()
#: Prose jobs running in this process, by analysis.
_JOBS: dict[str, asyncio.Task] = {}
#: Grading calls per user in the last hour (per process; the per-minute limiter covers bursts).
_GRADES: dict[str, deque] = defaultdict(deque)
GRADES_PER_HOUR = 60


def _json(payload: Any, request: Request, *, status_code: int = 200, etag: bool = False) -> Response:
    """JSON, gzipped when large. ``etag``: revalidated on every use, so a poll that finds nothing
    new costs a 304 instead of the whole body."""
    body = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    headers = {"Cache-Control": "no-store", "Vary": "Accept-Encoding"}
    if etag:
        tag = 'W/"' + hashlib.sha1(body, usedforsecurity=False).hexdigest()[:20] + '"'
        headers.update({"ETag": tag, "Cache-Control": "private, no-cache"})
        if tag in (request.headers.get("if-none-match") or ""):
            return Response(status_code=304, headers=headers)
    if len(body) > 4096 and "gzip" in (request.headers.get("accept-encoding") or ""):
        body = gzip.compress(body, compresslevel=6)
        headers["Content-Encoding"] = "gzip"
    return Response(content=body, status_code=status_code, media_type="application/json", headers=headers)


def _quota_error(user_id: str) -> HTTPException:
    from rune.settings import settings

    tracker = get_token_tracker()
    return HTTPException(
        status_code=429,
        detail={
            "error": "quota_exceeded",
            "message": "Daily LLM token quota exceeded. Please retry tomorrow.",
            "remaining_tokens": tracker.get_remaining(user_id),
            "enforced": settings.enforce_token_quota,
        },
    )


async def _context(repo_id: str, cache: AnalysisCache, user_id: str) -> tuple[dict, str]:
    record, _ = await _load_repo(repo_id, cache, user_id)
    return record, facts_repo_id(record, repo_id)


def _shown(record: dict) -> list[str]:
    return [
        p["path"] for p in record.get("file_profiles") or [] if p.get("path") and in_stages(p["path"], p.get("role"))
    ]


async def _inputs(record: dict, origin: str, cache: AnalysisCache) -> tuple[dict, dict | None, dict | None]:
    facts, calls, text = await asyncio.gather(
        run_sync(cache.facts.get, origin, _shown(record)),
        run_sync(cache.tour.get, origin, "calls"),
        run_sync(cache.tour.get, origin, "text"),
    )
    return facts or {}, calls, text


def _model(record: dict, repo_id: str, origin: str, facts: dict, calls: dict | None, text: dict | None) -> dict:
    """The tour model with the prose merged in (when it's ready)."""
    ready = usable(text)
    key = (origin, repo_id, bool(calls), (text or {}).get("at") if ready else None)
    with _MODELS_LOCK:
        hit = _MODELS.get(key)
    if hit is not None:
        return hit
    model = build_model(record, repo_id, facts, calls, (text or {}).get("grouping") if ready else None)
    if ready and text:
        stops = text.get("stops") or {}
        labels = {sid: t.get("label") for sid, t in stops.items() if t.get("label")}
        grouped = bool(text.get("grouping"))
        for stop in model["stops"]:
            stop["text"] = stops.get(stop["id"])
            if not grouped and labels.get(stop["id"]):
                stop["label"] = labels[stop["id"]]
        if not grouped:
            for node in model["system"]["nodes"]:
                if labels.get(node["id"]):
                    node["label"] = labels[node["id"]]
        model["deck"] += design_questions(model, text)
        model["intro"] = text.get("intro") or ""
        model["examples"] = text.get("examples") or []
    else:
        for stop in model["stops"]:
            stop["text"] = None
        model["intro"], model["examples"] = "", []
    with _MODELS_LOCK:
        _MODELS[key] = model
    return model


def _text_status(text: dict | None) -> dict:
    if usable(text):
        return {"status": "ready"}
    if pending(text):
        return {"status": "pending", "since": int((text or {}).get("at") or 0)}
    if text and text.get("status") == "failed" and text.get("v") == TEXT_VERSION:
        return {"status": "failed", "message": "The tour's explanations couldn't be written. Try again."}
    return {"status": "none"}


def _public(model: dict, text: dict | None, calls: dict | None) -> dict:
    out = {k: v for k, v in model.items() if k != "stageOf"}
    out["text"] = _text_status(text)
    out["calls"] = "ready" if calls else "missing"
    return out


async def _run_text(record: dict, repo_id: str, origin: str, cache: AnalysisCache, user_id: str) -> None:
    from rune.tour.source import read_lines

    try:
        await run_sync(cache.tour.put, origin, "text", {"v": TEXT_VERSION, "status": "pending", "at": int(time.time())})
        facts, calls, _ = await _inputs(record, origin, cache)
        importance = {p["path"]: float(p.get("importance_score") or 0) for p in record.get("file_profiles") or []}

        def model_for(grouping: dict | None) -> dict:
            return build_model(record, repo_id, facts, calls, grouping)

        async def read(path: str) -> list[str] | None:
            return await read_lines(record, repo_id, path, cache=cache)

        text = await write_text(model_for, facts, importance, read, user_id=user_id)
        logger.info(
            "tour text written for %s: %d stops, %s tokens, %ss via %s",
            origin,
            len(text["stops"]),
            text["tokens"],
            text["seconds"],
            text.get("provider"),
        )
    except Exception as e:
        logger.warning("tour text failed for %s: %s", origin, e, exc_info=True)
        text = {"v": TEXT_VERSION, "status": "failed", "at": int(time.time())}
    await run_sync(cache.tour.put, origin, "text", text)


def _start_text(request: Request, record: dict, repo_id: str, origin: str, cache: AnalysisCache, user_id: str) -> bool:
    """Start the prose pass unless it's running here already or the user is out of quota."""
    job = _JOBS.get(origin)
    if job is not None and not job.done():
        return True
    if not get_token_tracker().check_quota(user_id):
        return False
    registry = getattr(request.app.state, "task_registry", None)
    run = registry.wrap(_run_text) if registry is not None else _run_text
    task = asyncio.create_task(run(record, repo_id, origin, cache, user_id))
    _JOBS[origin] = task

    def forget(done: asyncio.Task) -> None:
        if _JOBS.get(origin) is done:
            _JOBS.pop(origin, None)

    task.add_done_callback(forget)
    return True


@router.get("/tour/{repo_id}", dependencies=[Depends(per_minute(30))])
async def get_tour(
    repo_id: str,
    request: Request,
    cache: AnalysisCache = Depends(get_cache),
    user_id: str = Depends(verify_supabase_token),
):
    record, origin = await _context(repo_id, cache, user_id)
    facts, calls, text = await _inputs(record, origin, cache)
    idle = _text_status(text)["status"] == "none"
    if idle and _start_text(request, record, repo_id, origin, cache, user_id):
        text = {"v": TEXT_VERSION, "status": "pending", "at": int(time.time())}
    model = await run_sync(_model, record, repo_id, origin, facts, calls, text)
    return _json(_public(model, text, calls), request, etag=True)


@router.post("/tour/{repo_id}/text", dependencies=[Depends(per_minute(2))])
async def retry_tour_text(
    repo_id: str,
    request: Request,
    cache: AnalysisCache = Depends(get_cache),
    user_id: str = Depends(verify_supabase_token),
):
    record, origin = await _context(repo_id, cache, user_id)
    text = await run_sync(cache.tour.get, origin, "text")
    if usable(text) or pending(text):
        return _json({"text": _text_status(text)}, request)
    if not _start_text(request, record, repo_id, origin, cache, user_id):
        raise _quota_error(user_id)
    return _json({"text": {"status": "pending", "since": int(time.time())}}, request)


@router.get("/tour/{repo_id}/calls", dependencies=[Depends(per_minute(30))])
async def get_tour_calls(
    repo_id: str,
    request: Request,
    cache: AnalysisCache = Depends(get_cache),
    user_id: str = Depends(verify_supabase_token),
):
    record, origin = await _context(repo_id, cache, user_id)
    facts, calls, text = await _inputs(record, origin, cache)
    if not calls:
        raise HTTPException(
            status_code=404,
            detail={"error": "calls_unavailable", "message": "Call traces need a fresh analysis of this repository."},
        )
    model = await run_sync(_model, record, repo_id, origin, facts, calls, text)
    stage_of = model.get("stageOf") or {}
    files = [{**f, "st": stage_of.get(f.get("p"))} for f in calls.get("files") or []]
    return _json({**calls, "files": files}, request, etag=True)


# ── Ask ───────────────────────────────────────────────────────────────────


class AskBody(BaseModel):
    question: str = Field(..., min_length=3, max_length=500)


def _route_between(edges: list[dict], start: str, targets: list[str]) -> list[str]:
    """Stages from ``start`` through each target in turn, along system edges (shortest hops)."""
    nxt: dict[str, list[str]] = defaultdict(list)
    for e in edges:
        nxt[e["source"]].append(e["target"])
        nxt[e["target"]].append(e["source"])

    def path(a: str, b: str) -> list[str]:
        prev: dict[str, str | None] = {a: None}
        queue = deque([a])
        while queue:
            cur = queue.popleft()
            if cur == b:
                break
            for t in nxt.get(cur, []):
                if t not in prev:
                    prev[t] = cur
                    queue.append(t)
        if b not in prev:
            return [b]
        out: list[str] = []
        node: str | None = b
        while node is not None:
            out.append(node)
            node = prev[node]
        return out[::-1][1:]

    route = [start]
    for t in targets:
        if t in route:
            continue
        route += [s for s in path(route[-1], t) if s not in route]
    return route


def build_question_tour(question: str, model: dict, hits: list[dict], facts: dict) -> dict:
    stage_of = model.get("stageOf") or {}
    scores: dict[str, float] = {}
    for hit in hits:
        path = hit.get("file_path")
        if isinstance(path, str) and path in stage_of and path not in scores:
            scores[path] = float(hit.get("score") or 0)
    matched = sorted(scores.items(), key=lambda kv: -kv[1])[:8]
    by_stage: dict[str, list[str]] = defaultdict(list)
    for path, _ in matched:
        by_stage[stage_of[path]].append(path)
    node_ids = {n["id"] for n in model["system"]["nodes"]}
    start = "client" if "client" in node_ids else (model["stops"][0]["id"] if model["stops"] else "")
    ranked = list(dict.fromkeys(stage_of[p] for p, _ in matched))
    stop_rank = {s["id"]: i for i, s in enumerate(model["stops"])}
    route = _route_between(model["system"]["edges"], start, sorted(ranked, key=lambda s: stop_rank.get(s, 99)))
    labels = {n["id"]: n["label"] for n in model["system"]["nodes"]}
    steps = []
    for sid in route:
        if sid not in model["stages"]:
            continue
        files = by_stage.get(sid, [])
        purposes = {f["path"]: f.get("purpose") or "" for f in model["stages"][sid]["files"]}
        lines = []
        for p in files[:3]:
            purpose = purposes.get(p) or ""
            lines.append(f"`{p.rsplit('/', 1)[-1]}`" + (f": {purpose}" if purpose else ""))
        sym = lead_symbol(facts.get(files[0])) if files else None
        steps.append(
            {
                "focus": sid,
                "title": labels.get(sid, sid),
                "text": " ".join(lines) if lines else "The question's path passes through here.",
                "files": files,
                "matched": bool(files),
                "cite": {"file": files[0], "line": int((sym or {}).get("line") or 1)} if files else None,
            }
        )
    links = [[a, b] for a, b in itertools.pairwise(route)]
    return {
        "question": question,
        "matched": [[p, round(s, 3), stage_of[p]] for p, s in matched],
        "route": route,
        "routeLinks": links,
        "steps": steps,
    }


#: Index states worth a search: complete, partly indexed, or still filling (inserts land as they go).
_SEARCHABLE = {COMPLETE, PARTIAL, PENDING, INTERRUPTED}


def _search_unavailable(reason: str, message: str) -> HTTPException:
    """A 503 the page words itself from ``reason``: indexing, failed, empty, not_indexed or unavailable.

    ``message`` is for logs and API clients; the page never shows server text (frontend/lib/errors.ts).
    """
    return HTTPException(status_code=503, detail={"error": "search_unavailable", "reason": reason, "message": message})


def _no_index(status: dict | None) -> HTTPException:
    """Why there's nothing to search, from the analysis's index status."""
    state = (status or {}).get("status")
    if state == PENDING:
        return _search_unavailable("indexing", "This repository's code is still being indexed. Try again in a minute.")
    if state == EMPTY:
        return _search_unavailable(
            "empty", "This repository has no source files to index, so there's no code to search."
        )
    if state in (FAILED, INTERRUPTED):
        return _search_unavailable(
            "failed", "Indexing didn't finish for this analysis, so its code can't be searched. Re-analyze to retry."
        )
    if state == NOT_CONFIGURED:
        return _search_unavailable(
            "not_indexed",
            "Code search wasn't set up when this repository was analyzed. Re-analyze it to index its code.",
        )
    return _search_unavailable(
        "not_indexed", "This analysis has no code index to search. Re-analyze the repository to build one."
    )


@router.post("/tour/{repo_id}/ask", dependencies=[Depends(per_minute(5))])
async def ask_tour(
    repo_id: str,
    body: AskBody,
    request: Request,
    cache: AnalysisCache = Depends(get_cache),
    user_id: str = Depends(verify_supabase_token),
):
    from rune.vectorstore import zilliz_client

    if not get_token_tracker().check_quota(user_id):
        raise _quota_error(user_id)
    if not zilliz_client.uri or not zilliz_client.token:
        raise _search_unavailable("unavailable", "Code search isn't configured on this server.")
    record, origin = await _context(repo_id, cache, user_id)
    status = await resolve_index_status(cache, record, repo_id)
    state = (status or {}).get("status")
    if status is not None and state not in _SEARCHABLE:  # nothing to search: skip the embedding call
        raise _no_index(status)
    facts, calls, text = await _inputs(record, origin, cache)
    model = await run_sync(_model, record, repo_id, origin, facts, calls, text)
    try:
        hits = await zilliz_client.search(
            body.question,
            vector_repo_id(record, repo_id),
            limit=12,
            embedding_identity=(status or {}).get("embedding_identity") or "cloudflare",
            document_prefix=(status or {}).get("document_prefix"),
        )
    except EmbeddingProviderUnavailable as e:
        logger.warning("tour ask: search unavailable for %s: %s", repo_id, e)
        raise _search_unavailable("unavailable", "Code search is unavailable right now. Try again soon.") from e
    if not hits and state not in (COMPLETE, PARTIAL):  # still indexing, or a record with no status
        raise _no_index(status)
    return _json(build_question_tour(body.question, model, hits or [], facts), request)


# ── Grade ─────────────────────────────────────────────────────────────────


class GradeBody(BaseModel):
    card: str = Field(..., min_length=3, max_length=300)
    answer: str = Field(..., max_length=4000)


def resolve_card(card: str, model: dict) -> tuple[str, str, list[dict]] | None:
    """(question, reference answer, citations) for a gradable card, looked up server-side."""
    if card.startswith("why:stop:"):
        sid = card.removeprefix("why:stop:")
        stop = next((s for s in model["stops"] if s["id"] == sid), None)
        t = (stop or {}).get("text") or {}
        if not t.get("why"):
            return None
        cites = [c for c in [t.get("whyCite")] + [h.get("cite") for h in t.get("how") or []] if c]
        return t.get("whyQ") or f"Why is {stop['label'] if stop else sid} built this way?", t["why"], cites[:4]
    if card.startswith("why:"):
        qid = card.removeprefix("why:")
        q = next((d for d in model["deck"] if d["id"] == qid), None)
        if not q:
            return None
        reference = q.get("hint") or ""
        if q["group"] == "design" and q.get("stage"):
            stop = next((s for s in model["stops"] if s["id"] == q["stage"]), None)
            why = ((stop or {}).get("text") or {}).get("why")
            reference = " ".join(x for x in (reference, why) if x)
        return q["text"], reference, list(q.get("cites") or [])[:4]
    return None


def _allow_grade(user_id: str) -> bool:
    now = time.time()
    window = _GRADES[user_id]
    while window and now - window[0] > 3600:
        window.popleft()
    if len(window) >= GRADES_PER_HOUR:
        return False
    window.append(now)
    return True


@router.post("/tour/{repo_id}/grade", dependencies=[Depends(per_minute(10))])
async def grade_tour_answer(
    repo_id: str,
    body: GradeBody,
    request: Request,
    cache: AnalysisCache = Depends(get_cache),
    user_id: str = Depends(verify_supabase_token),
):
    from rune.tour.grade import grade_answer
    from rune.tour.source import read_lines

    record, origin = await _context(repo_id, cache, user_id)
    facts, calls, text = await _inputs(record, origin, cache)
    model = await run_sync(_model, record, repo_id, origin, facts, calls, text)
    found = resolve_card(body.card, model)
    if not found:
        raise HTTPException(
            status_code=404, detail={"error": "unknown_card", "message": "That question isn't here any more."}
        )
    if len(body.answer.strip()) >= 15:  # a too-short answer is refused without a model call or a count
        if not get_token_tracker().check_quota(user_id):
            raise _quota_error(user_id)
        if not _allow_grade(user_id):
            raise HTTPException(
                status_code=429,
                detail={"error": "rate_limited", "message": "That's 60 checks this hour. Try again later."},
            )
    question, reference, cites = found

    async def read(path: str) -> list[str] | None:
        return await read_lines(record, repo_id, path, cache=cache)

    result = await grade_answer(question, reference, cites, body.answer, read=read, user_id=user_id)
    if result.get("error") == "unavailable":
        raise HTTPException(
            status_code=503, detail={"error": "grader_unavailable", "message": result.get("message") or ""}
        )
    return _json(result, request)


# ── Recall ────────────────────────────────────────────────────────────────


def _repo_key(record: dict) -> str:
    owner, name, sha = parse_signature(record)
    full_name = f"{owner}/{name}".lower()
    return f"{full_name}@{sha}" if sha else full_name


@router.get("/tour/{repo_id}/recall", dependencies=[Depends(per_minute(30))])
async def get_tour_recall(
    repo_id: str,
    request: Request,
    cache: AnalysisCache = Depends(get_cache),
    user_id: str = Depends(verify_supabase_token),
):
    record, _ = await _context(repo_id, cache, user_id)
    persist, store = await run_sync(_recall_store(cache).get, user_id, _repo_key(record))
    return _json({"persist": persist, "store": store}, request)


@router.put("/tour/{repo_id}/recall", dependencies=[Depends(per_minute(30))])
async def put_tour_recall(
    repo_id: str,
    request: Request,
    cache: AnalysisCache = Depends(get_cache),
    user_id: str = Depends(verify_supabase_token),
):
    record, _ = await _context(repo_id, cache, user_id)
    raw = await request.body()
    if len(raw) > 300_000:
        raise HTTPException(status_code=413, detail={"error": "too_large", "message": "Recall data is too large."})
    if not raw.strip():
        raise HTTPException(status_code=400, detail={"error": "bad_recall", "message": "Recall data is empty."})
    try:
        store = json.loads(raw)
    except (ValueError, RecursionError) as e:  # RecursionError: nested too deep to parse
        raise HTTPException(
            status_code=400, detail={"error": "bad_recall", "message": "Recall data isn't valid JSON."}
        ) from e
    from rune.tour.recall_store import recall_store_problem

    problem = recall_store_problem(store)
    if problem:
        raise HTTPException(status_code=422, detail={"error": "bad_recall", "message": problem})
    persist = await run_sync(_recall_store(cache).put, user_id, _repo_key(record), store)
    return _json({"persist": persist}, request)


_RECALL: dict[int, Any] = {}


def _recall_store(cache: AnalysisCache):
    """One RecallStore per cache, sharing its Supabase client."""
    from rune.tour.recall_store import RecallStore

    store = _RECALL.get(id(cache))
    if store is None:
        store = RecallStore(cache.supabase_client)
        _RECALL[id(cache)] = store
    return store


__all__ = ["build_question_tour", "resolve_card", "router"]
