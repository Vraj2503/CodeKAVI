"""
routes/explain.py — The written report.

Endpoints:
    POST /explain/{repo_id}/stream — SSE streaming parallel explanation.
"""

import json
import logging

from fastapi import APIRouter, Depends, HTTPException, Request

# pyrefly: ignore [missing-import]
from fastapi.responses import StreamingResponse

from rune.auth import verify_supabase_token
from rune.cache import AnalysisCache
from rune.exceptions import ProviderError, RateLimitError
from rune.fact_store import facts_repo_id
from rune.limiter import per_minute
from rune.orchestrator import ExplanationOrchestrator
from rune.quota import get_token_tracker
from rune.routes._errors import internal_error, scrub_message
from rune.routes.analyze import with_keepalive
from rune.routes.dependencies import get_cache
from rune.schemas import ExplainRequest
from rune.session import ensure_repo_loaded
from rune.tour_generator import generate_deterministic_tour
from rune.utils import run_sync

router = APIRouter()
logger = logging.getLogger(__name__)


def _enforce_user_quota(user_id: str | None) -> int:
    """
    T4.1 — soft-or-hard quota gate (controlled by ``settings.enforce_token_quota``).

    Always returns HTTPException-raise-on-block; if enforcement is disabled,
    just returns the user's remaining tokens and lets the request proceed.
    """
    tracker = get_token_tracker()
    remaining = tracker.get_remaining(user_id)
    if not tracker.check_quota(user_id):
        from fastapi import HTTPException

        raise HTTPException(
            status_code=429,
            detail={
                "error": "quota_exceeded",
                "message": "Daily LLM token quota exceeded. Please retry tomorrow.",
                "remaining_tokens": remaining,
            },
        )
    return remaining


@router.post("/explain/{repo_id}/stream", dependencies=[Depends(per_minute(5))])
async def explain_repo_stream(
    request: Request,
    repo_id: str,
    body: ExplainRequest,
    cache: AnalysisCache = Depends(get_cache),
    user_id: str = Depends(verify_supabase_token),
):
    """
    Stream explanation sections via Server-Sent Events (SSE).
    """
    try:
        result, clone_path = await run_sync(ensure_repo_loaded, repo_id, cache, user_id)
    except HTTPException:
        raise
    except Exception as e:
        raise internal_error(e, context="explain: failed to load repo") from e

    if not result:
        raise HTTPException(status_code=404, detail="Repo not found. Run /api/analyze first.")

    # T36: a finished report is kept with the analysis. A custom prompt makes a
    # different report, so it neither reads nor replaces the kept one.
    keepable = not body.prompt
    kept = result.get("report") if keepable and not body.refresh else None
    kept_sections = kept.get("sections") if isinstance(kept, dict) else None
    will_call_llm = not getattr(body, "use_tour", False) and not kept_sections
    if will_call_llm:
        if not clone_path:  # clones are deleted after a day; the analysis and a kept report stay
            raise HTTPException(
                status_code=404,
                detail="A new report needs the repository's code, which is no longer on the server. "
                "Re-analyze the repository, then create the report.",
            )
        # The report is 8 LLM calls and never checked the quota (M-22's gap, on the
        # route the UI uses).
        _enforce_user_quota(user_id=user_id)
    shown = sorted(
        (p for p in result.get("file_profiles", []) if p.get("path")),
        key=lambda p: -(p.get("importance_score") or 0),
    )
    facts = (
        await run_sync(cache.facts.get, facts_repo_id(result, repo_id), [p["path"] for p in shown[:40]])
        if will_call_llm
        else {}
    )

    async def event_stream():
        from rune.logging_config import repo_id_ctx

        token = repo_id_ctx.set(repo_id)

        if getattr(body, "use_tour", False):
            tour = generate_deterministic_tour(result.get("dep_data", {}), result.get("file_profiles", []))
            seq = 1
            yield (
                f"event: fallback\nid: {seq}\n"
                f"data: {json.dumps({'seq': seq, 'fallback': True, 'tour': tour, 'fallback_reason': 'Deterministic tour requested'})}\n\n"
            )
            seq += 1
            yield f"event: done\nid: {seq}\ndata: {json.dumps({'status': 'complete', 'total_events': seq, 'seq': seq})}\n\n"
            repo_id_ctx.reset(token)
            return

        orchestrator = ExplanationOrchestrator(
            repo_path=clone_path or "",
            tree=result.get("repo_data", {}),
            analysis=result.get("dep_data", {}),
            classification=result.get("file_profiles", []),
            selected_files=result.get("selected_files", []),
            depth=body.depth if hasattr(body, "depth") else "detailed",
            facts=facts,
            user_id=user_id,
        )
        # T2.4 — single seq counter threaded through the orchestrator's
        # event stream so the client can verify completeness.
        seq = 0
        if kept_sections:
            # T36: the kept report, as the events a fresh run sends; no LLM call.
            for event in orchestrator.replay(kept_sections):
                seq += 1
                yield f"event: {event['type']}\nid: {seq}\ndata: {json.dumps({**event['data'], 'seq': seq})}\n\n"
            seq += 1
            yield f"event: done\nid: {seq}\ndata: {json.dumps({'status': 'complete', 'total_events': seq, 'seq': seq})}\n\n"
            repo_id_ctx.reset(token)
            return
        sections: list[dict] = []
        finished = False
        try:
            async for event in orchestrator.run():
                if await request.is_disconnected():
                    logger.info(f"Client disconnected from explain stream for {repo_id}. Aborting orchestrator run.")
                    break
                if event["type"] == "section":
                    sections.append(event["data"])
                elif event["type"] == "progress" and event["data"].get("phase") == "complete":
                    finished = True
                seq += 1
                yield f"event: {event['type']}\nid: {seq}\ndata: {json.dumps({**event['data'], 'seq': seq})}\n\n"
            # Kept only when every section came back with content; a partial report would stick.
            complete = sections and not any(s.get("_validation_failed") for s in sections)
            if finished and keepable and orchestrator.sections_failed == 0 and complete:
                await run_sync(cache.update, repo_id, {"report": {"sections": sections}})
        except (TimeoutError, RateLimitError, ProviderError) as e:
            # The orchestrator is LLM-bound; if Groq/Gemini is unavailable the
            # stream errors mid-flight. Emit a deterministic-tour fallback so
            # the client still gets a usable response (zero LLM cost).
            logger.warning(f"Explain stream fell back to deterministic tour for {repo_id}: {e}")
            tour = generate_deterministic_tour(result.get("dep_data", {}), result.get("file_profiles", []))
            seq += 1
            yield (
                f"event: fallback\nid: {seq}\n"
                f"data: {json.dumps({'seq': seq, 'fallback': True, 'fallback_reason': str(e)[:200], 'tour': tour})}\n\n"
            )
        except Exception as e:
            message = scrub_message(e, context=f"SSE stream error for {repo_id}")
            seq += 1
            yield f"event: error\nid: {seq}\ndata: {json.dumps({'seq': seq, 'message': message})}\n\n"
        finally:
            repo_id_ctx.reset(token)
            seq += 1
            yield f"event: done\nid: {seq}\ndata: {json.dumps({'status': 'complete', 'total_events': seq, 'seq': seq})}\n\n"

    return StreamingResponse(
        with_keepalive(event_stream),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )
