"""
routes/analyze.py — Repo analysis, graph export, and cleanup endpoints.

Endpoints:
    POST   /analyze             — Clone a GitHub repo and return full analysis.
    POST   /analyze/stream      — SSE streaming version with stage-by-stage progress.
    GET    /graph/{repo_id}     — Get dependency graph in a specific format.
    DELETE /cleanup/{repo_id}   — Remove a previously cloned repo.
"""

import asyncio
import hashlib
import json
import logging
import re
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from functools import partial
from typing import Any

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, Request
from fastapi.encoders import jsonable_encoder
from fastapi.responses import PlainTextResponse, StreamingResponse

from rune.analyzer import analyze_dependencies, patch_dep_graph
from rune.auth import verify_supabase_token
from rune.cache import PIPELINE_VERSION, AnalysisCache
from rune.classifier import classify_files, summarize_roles
from rune.cloner import cleanup_repo, clone_repo, parse_repo_url
from rune.config import shown_in_views
from rune.embedding import configured_index_embedding, indexing_embedding_is_configured
from rune.fact_store import facts_repo_id, shape_file_facts
from rune.file_selector import SmartFileSelector
from rune.file_summaries import summarize_files
from rune.fingerprint import ChangeClassification
from rune.graph import (
    build_module_graph,
    detect_cycles,
    export_dot,
    export_graph_json,
    export_mermaid,
)
from rune.index_status import COMPLETE, NOT_CONFIGURED, PENDING, make_status, resolve_index_status
from rune.indexer import index_recipe, index_repository_and_record
from rune.limiter import per_minute
from rune.logging_config import repo_id_ctx
from rune.nn_extractor import extract_all_models, select_nn_candidates
from rune.pipeline_models import DepGraph
from rune.routes._errors import internal_error, scrub_message
from rune.routes.dependencies import get_cache
from rune.schemas import AnalyzeRequest
from rune.session import assert_repo_owner, ensure_repo_loaded, save_analysis
from rune.settings import settings
from rune.symbol_graph import build_symbol_graph
from rune.tour.calls import build_calls
from rune.traverser import traverse_repo
from rune.utils import BoundedContentCache
from rune.utils import run_sync as _run_sync

logger = logging.getLogger(__name__)


def _empty_symbol_graph(error: BaseException | str) -> dict:
    """Degraded symbol graph. The endpoint renders an empty view rather than 404ing."""
    logger.warning(f"Symbol graph failed: {error}")
    return {
        "nodes": [],
        "edges": [],
        "metadata": {
            "total_symbols": 0,
            "resolved_calls": 0,
            "unresolved_calls": 0,
            "is_truncated": False,
            "truncated_count": 0,
            "unsupported_languages": [],
            "error": str(error),
        },
        "diagnostics": {"node_count": 0, "edge_count": 0, "resolution_rate": 0.0, "unsupported_languages": []},
    }


def safe_cleanup(path: str):
    """Best-effort repo cleanup. Logs a warning on failure instead of raising."""
    try:
        cleanup_repo(path)
    except Exception as e:
        logger.warning(f"Failed to clean up repo at {path}: {e}")


router = APIRouter()


@dataclass
class PipelineResult:
    """Output of ``_run_pipeline`` — everything /analyze and /analyze/stream need
    to build their (differently-shaped) response and cache entry."""

    dep_data: DepGraph
    dep_data_dict: dict
    file_profiles: list
    file_profiles_dicts: list
    role_summary: dict
    graph_json: dict
    module_graph: dict
    cycles_data: dict
    mermaid: dict  # {"file_level": str, "module_level": str} — unified shape (IMPL-13/B-3)
    selected_files: list
    nn_models: list
    symbol_graph: dict


async def _run_pipeline(
    repo_id: str,
    clone_info: dict,
    repo_data,
    content_cache_dict: dict,
    fingerprints: dict,
    change_class: ChangeClassification,
    cache: AnalysisCache,
    user_id: str,
):
    """Shared dependency-analysis → classify → NN-extract → graph-export →
    select pipeline used by both /analyze and /analyze/stream.

    The two routes differ only in emit strategy (IMPL-13): this yields
    ``(stage, progress, message, data)`` tuples right before each stage's work
    starts, so a caller can stop advancing the generator (e.g. on client
    disconnect) and the not-yet-started stage simply never runs. The final
    yield is ``("__result__", 100, "", PipelineResult)``.
    """
    from rune.fingerprint import save_fingerprints
    from rune.metrics import analysis_stage_timer

    await _run_sync(save_fingerprints, repo_id, clone_info["clone_path"], fingerprints)

    dep_data = None
    if change_class == ChangeClassification.PARTIAL_UPDATE:
        try:
            cached_result, _ = await _run_sync(ensure_repo_loaded, repo_id, cache, user_id)
            if cached_result and "dep_data" in cached_result and "file_profiles" in cached_result:
                logger.info(f"PARTIAL_UPDATE detected for {repo_id}. Merging changed files.")
                changed_paths = {path for path, fp in fingerprints.items() if fp.change_type in ("STRUCTURAL", "NEW")}
                _cached_rd = cached_result.get("repo_data", {})
                _cached_rd_dict = _cached_rd if isinstance(_cached_rd, dict) else _cached_rd.model_dump()
                deleted_paths = {f["path"] for f in _cached_rd_dict.get("files", []) if f["path"] not in fingerprints}

                partial_files = [f for f in repo_data.files if f.path in changed_paths]
                partial_dep = await _run_sync(
                    analyze_dependencies, clone_info["clone_path"], partial_files, content_cache_dict
                )

                cached_dep_graph = DepGraph(**cached_result["dep_data"])
                known_files = {f.path for f in repo_data.files}

                dep_data = patch_dep_graph(
                    cached_dep_graph,
                    partial_dep,
                    changed_paths,
                    deleted_paths,
                    known_files,
                    clone_info["clone_path"],
                    content_cache_dict,
                )
            else:
                logger.warning("PARTIAL_UPDATE failed to load cache. Falling back to FULL_UPDATE.")
        except Exception as e:
            logger.warning(f"PARTIAL_UPDATE exception: {e}. Falling back to FULL_UPDATE.")

    content_cache = BoundedContentCache(settings.max_content_cache_bytes)
    for k, v in content_cache_dict.items():
        content_cache[k] = v

    yield ("analyzing", 40, "Analyzing dependencies…", None)
    if dep_data is None:
        start_time = time.perf_counter()
        try:
            with analysis_stage_timer("analyzing"):
                dep_data = await _run_sync(
                    analyze_dependencies, clone_info["clone_path"], repo_data.files, content_cache
                )
            duration = (time.perf_counter() - start_time) * 1000
            logger.info(
                f"Stage analyzing completed in {duration:.2f}ms", extra={"stage": "analyzing", "duration_ms": duration}
            )
        except Exception as e:
            dep_data = DepGraph(
                error=f"Dependency analysis failed: {e}",
                edges=[],
                adjacency={},
                reverse_adjacency={},
                file_imports={},
                entry_points=[],
                file_signals={},
                central_files=[],
                stats={},
            )
    else:
        logger.info("Skipped full analyze_dependencies, using patched graph.")

    yield ("analyzing", 60, "Classifying file roles…", None)
    start_time = time.perf_counter()
    # Symbols ride along with the complexity parse classify_files already does;
    # they must be collected here because content_cache is cleared before graphing.
    symbols_by_file: dict[str, list[dict]] = {}
    purposes: dict[str, dict] = {}
    file_lines: dict[str, int] = {}
    try:
        with analysis_stage_timer("classifying"):
            file_profiles = await _run_sync(
                classify_files,
                clone_info["clone_path"],
                repo_data.files,
                dep_data,
                content_cache=content_cache,
                symbols_out=symbols_by_file,
                facts_out=purposes,
                lines_out=file_lines,
            )
            role_summary = summarize_roles(file_profiles)
        duration = (time.perf_counter() - start_time) * 1000
        logger.info(
            f"Stage classifying completed in {duration:.2f}ms", extra={"stage": "classifying", "duration_ms": duration}
        )
    except Exception as e:
        file_profiles = []
        role_summary = {"error": f"Classification failed: {e}"}

    # T16: the views' per-file facts, saved before the record so a view opened the
    # moment the analysis finishes finds them. A failure costs the views their
    # facts, never the analysis.
    try:
        await _run_sync(cache.facts.put, repo_id, shape_file_facts(symbols_by_file, purposes))
    except Exception as e:
        logger.warning(f"Saving file facts for {repo_id} failed: {e}")

    # NN Model Extraction (before content_cache is cleared)
    # Candidates come from the parsed import graph (immune to the classifier's
    # 4KB window / import aliasing), not just the winner-takes-all role label.
    nn_models = []
    ml_model_files = select_nn_candidates(file_profiles, dep_data)
    try:
        if ml_model_files and content_cache:
            try:
                nn_models = await extract_all_models(
                    ml_model_files,
                    content_cache=content_cache,
                    repo_root=clone_info["clone_path"],
                )
            except Exception as e:
                logger.warning(f"NN extraction failed: {e}")
    finally:
        # M-09: clear in finally so a failure/cancellation during NN
        # extraction can't skip cache cleanup and leak content_cache.
        if content_cache:
            content_cache.clear()
            del content_cache

    yield ("graphing", 70, "Building dependency graphs…", None)
    start_time = time.perf_counter()
    try:
        with analysis_stage_timer("graphing"):
            dep_data_dict = dep_data.model_dump()
            file_profiles_dicts = [p.model_dump() for p in file_profiles]
            repo_files_dicts = [f.model_dump() for f in repo_data.files]

            graph_json_future = _run_sync(
                export_graph_json, dep_data_dict, file_profiles_dicts, max_nodes=settings.graph_max_nodes
            )
            module_graph_future = _run_sync(build_module_graph, dep_data_dict, file_profiles_dicts)
            cycles_future = _run_sync(detect_cycles, dep_data_dict)
            symbol_graph_future = _run_sync(build_symbol_graph, symbols_by_file, file_profiles_dicts, dep_data_dict)

            results = await asyncio.gather(
                graph_json_future, module_graph_future, cycles_future, symbol_graph_future, return_exceptions=True
            )

            graph_json = (
                results[0]
                if isinstance(results[0], dict)
                else {"error": f"Graph export failed: {results[0]}", "nodes": [], "edges": []}
            )
            module_graph = (
                results[1] if isinstance(results[1], dict) else {"error": f"Module graph failed: {results[1]}"}
            )
            cycles_data = (
                results[2]
                if isinstance(results[2], dict)
                else {"has_cycles": False, "cycles": [], "summary": f"Detection failed: {results[2]}"}
            )
            symbol_graph = results[3] if isinstance(results[3], dict) else _empty_symbol_graph(results[3])

            try:
                mermaid_file = await _run_sync(export_mermaid, graph_json)
            except Exception as e:
                logger.warning(f"Mermaid export failed: {e}")
                mermaid_file = ""
        duration = (time.perf_counter() - start_time) * 1000
        logger.info(
            f"Stage graphing completed in {duration:.2f}ms", extra={"stage": "graphing", "duration_ms": duration}
        )
    except Exception as e:
        logger.warning(f"Graph export failed: {e}")
        graph_json = {"error": f"Graph export failed: {e}", "nodes": [], "edges": []}
        mermaid_file = ""
        module_graph = {"error": f"Module graph failed: {e}"}
        cycles_data = {"has_cycles": False, "cycles": [], "summary": f"Detection failed: {e}"}
        symbol_graph = _empty_symbol_graph(e)

        dep_data_dict = dep_data.model_dump()
        file_profiles_dicts = [p.model_dump() for p in file_profiles]
        repo_files_dicts = [f.model_dump() for f in repo_data.files]

    if file_profiles:
        try:
            calls = await _run_sync(
                build_calls,
                symbols_by_file,
                dep_data.adjacency,
                file_lines,
                sha=clone_info.get("commit_sha"),
                tests={p.path for p in file_profiles if p.role == "test"},
                important={node["id"] for node in symbol_graph.get("nodes", [])},
            )
            await _run_sync(cache.tour.put, repo_id, "calls", calls)
        except Exception as e:
            logger.warning("Saving call traces for %s failed: %s", repo_id, e)

    # B-3: unified mermaid shape — both routes now return {file_level, module_level}
    # instead of /analyze's bare string vs /analyze/stream's dict.
    mermaid = {
        "file_level": mermaid_file,
        "module_level": module_graph.get("mermaid", "") if isinstance(module_graph, dict) else "",
    }

    yield ("selecting", 80, "Selecting key files…", None)
    selector = SmartFileSelector()
    start_time = time.perf_counter()
    try:
        with analysis_stage_timer("selecting"):
            selected_files = selector.select_files(repo_files_dicts, dep_data_dict, file_profiles_dicts)
        duration = (time.perf_counter() - start_time) * 1000
        logger.info(
            f"Stage selecting completed in {duration:.2f}ms", extra={"stage": "selecting", "duration_ms": duration}
        )
    except Exception as e:
        logger.warning(f"Smart file selection failed: {e}")
        selected_files = []

    result = PipelineResult(
        dep_data=dep_data,
        dep_data_dict=dep_data_dict,
        file_profiles=file_profiles,
        file_profiles_dicts=file_profiles_dicts,
        role_summary=role_summary,
        graph_json=graph_json,
        module_graph=module_graph,
        cycles_data=cycles_data,
        mermaid=mermaid,
        selected_files=selected_files,
        nn_models=nn_models,
        symbol_graph=symbol_graph,
    )
    yield ("__result__", 100, "", result)


# ── Routes ──


@dataclass(frozen=True)
class EarlierAnalysis:
    """An earlier analysis of this exact commit, with an index as good as a fresh one."""

    repo_id: str
    record: dict
    signature: str
    index_status: dict  # of the vectors it points at: complete
    # Its per-file facts (T16) can still be read, and its main files have sentences (T34).
    facts_present: bool = True
    has_summaries: bool = True

    @property
    def vector_repo_id(self) -> str:
        """The analysis whose vectors hold this commit's code."""
        return self.record.get("vector_repo_id") or self.repo_id

    @property
    def pipeline_version(self) -> int:
        """Which pipeline produced its facts; records from before T28 carry none."""
        return self.record.get("pipeline_version") or 0

    @property
    def reusable_whole(self) -> bool:
        """Same pipeline and its facts still readable: answer from it as it is (T5)."""
        return self.pipeline_version == PIPELINE_VERSION and self.facts_present

    @property
    def facts_repo_id(self) -> str:
        """The analysis whose facts (and sentences) it uses."""
        return facts_repo_id(self.record, self.repo_id)


async def _earlier_analysis_to_reuse(cache: AnalysisCache, clone_info: dict, *, force: bool) -> EarlierAnalysis | None:
    """The earlier analysis of this commit whose index a fresh run would rebuild; None to index afresh.

    Its index must be complete, in the embedding space a fresh index would use
    (identity and document prefix, T5), and chunked from the same recipe
    (T28: index version, test exclusion, local chunk sizes). Indexes recorded
    before T28 carry no recipe and count as built from today's. The analysis
    itself must be readable by this code (``resolve_signature`` checks
    ``ANALYSIS_VERSION``); whether its facts are current is the caller's call.
    """
    signature = clone_info.get("repo_signature") if isinstance(clone_info, dict) else None
    if not signature or force or not settings.analyze_reuse_unchanged_commits:
        return None
    resolved = await _run_sync(cache.resolve_signature, signature)
    if not resolved:
        return None
    indexed_repo_id, earlier = resolved
    status = await resolve_index_status(cache, earlier, indexed_repo_id) or {}
    built_with = (status.get("embedding_identity") or "cloudflare", status.get("document_prefix") or "")
    if status.get("status") != COMPLETE or built_with != configured_index_embedding():
        logger.info(
            f"Not reusing the earlier analysis of {signature}: its index is {status.get('status')} "
            f"via {built_with}; a fresh one would use {configured_index_embedding()}."
        )
        return None
    recipe = status.get("index_recipe")
    if recipe is not None and recipe != index_recipe(built_with[0]):
        logger.info(
            f"Not reusing the index of {signature}: it was chunked with {recipe}; "
            f"a fresh one would use {index_recipe(built_with[0])}."
        )
        return None
    facts_present, has_summaries = True, True
    if (earlier.get("pipeline_version") or 0) == PIPELINE_VERSION:
        facts_present, has_summaries = await _probe_facts(cache, earlier, indexed_repo_id)
    return EarlierAnalysis(
        repo_id=indexed_repo_id,
        record=earlier,
        signature=signature,
        index_status=status,
        facts_present=facts_present,
        has_summaries=has_summaries,
    )


#: Files read to tell whether an earlier analysis's facts survive: its most important code files.
_FACT_PROBE_FILES = 5
_FACT_LANGUAGES = frozenset({"Python", "JavaScript", "TypeScript"})


async def _probe_facts(cache: AnalysisCache, record: dict, repo_id: str) -> tuple[bool, bool]:
    """(facts readable, sentences written) for an earlier analysis, from its top code files.

    Facts live in memory, Redis and Supabase. One saved while the table didn't exist,
    or whose upload failed, is gone after a restart; reusing it whole would leave the
    views without facts for as long as the commit doesn't change.
    """
    code = sorted(
        (
            p
            for p in record.get("file_profiles") or []
            if isinstance(p, dict)
            and p.get("language") in _FACT_LANGUAGES
            and p.get("path")
            and shown_in_views(p["path"], p.get("role"))
        ),
        key=lambda p: -(p.get("importance_score") or 0),
    )
    paths = [p["path"] for p in code[:_FACT_PROBE_FILES]]
    if not paths:
        return True, True  # nothing here would carry facts
    found = await _run_sync(cache.facts.get, facts_repo_id(record, repo_id), paths)
    return bool(found), any(facts.get("summary") for facts in found.values())


async def _run_concurrently(*jobs: Callable[[], Awaitable[None]]) -> None:
    """Background work that need not wait for each other (the index, the file summaries).

    Starlette runs background tasks one after another, so the summaries' few seconds would
    otherwise wait minutes for the index. One tracked task keeps shutdown's drain (H-02).
    """
    results = await asyncio.gather(*(job() for job in jobs), return_exceptions=True)
    for result in results:
        if isinstance(result, BaseException) and not isinstance(result, asyncio.CancelledError):
            logger.warning(f"Background job failed: {result!r}")


#: An analysis id as cloner.clone_repo makes them; a sessions row is the user's to write, so its id is checked
#: before it names a file.
_ANALYSIS_ID = re.compile(r"[0-9a-f]{12}")


def _earlier_fingerprints(cache: AnalysisCache, user_id: str, owner: str, repo_name: str, repo_id: str) -> dict:
    """Fingerprints of the user's latest earlier analysis of this repository, or {} when there's none.

    Each analysis gets a new id and its fingerprints are kept per id, so the Tour's "what changed"
    finds the one before it through the user's history (sessions). The fingerprints live on this
    server's disk: after a redeploy they're gone, and the Tour says it's a first analysis.
    """
    from rune.fingerprint import load_fingerprints

    try:
        sb = cache.supabase_client()
        if sb is None:
            return {}
        rows = (
            sb.table("sessions")
            .select("repo_id")
            .eq("user_id", user_id)
            .eq("owner", owner)
            .eq("repo_name", repo_name)
            .neq("repo_id", repo_id)
            .order("updated_at", desc=True)
            .limit(5)
            .execute()
        )
    except Exception as e:
        logger.warning(f"Looking up the earlier analysis of {owner}/{repo_name} failed: {e}")
        return {}
    for row in getattr(rows, "data", None) or []:
        earlier_id = str((row or {}).get("repo_id") or "")
        if _ANALYSIS_ID.fullmatch(earlier_id) and (found := load_fingerprints(earlier_id)):
            return found
    return {}


def _index_fields(earlier: EarlierAnalysis | None, indexing_enabled: bool) -> dict:
    """A fresh analysis's index: its own, scheduled now, or the earlier analysis's (T28)."""
    if earlier is not None:
        # No index_status of its own: like a deduplicated analysis, it reads
        # the status of the analysis whose vectors it points at, and keeps a
        # copy for when that record is gone (resolve_index_status).
        return {"vector_repo_id": earlier.vector_repo_id, "vector_index_status": earlier.index_status}
    # Replaced with the outcome when the index job finishes; a job that
    # never gets to run leaves "pending" behind (see index_status.py).
    return {"index_status": make_status(PENDING if indexing_enabled else NOT_CONFIGURED)}


def _log_index_kept(earlier: EarlierAnalysis) -> None:
    if earlier.pipeline_version != PIPELINE_VERSION:
        why = f"came from pipeline v{earlier.pipeline_version}, this is v{PIPELINE_VERSION}"
    else:
        why = "has no per-file facts left (saved before their table existed, or the upload failed)"
    logger.info(
        f"Analyzing {earlier.signature} again: {earlier.repo_id} {why}. Keeping its index ({earlier.vector_repo_id})."
    )


def _write_missing_summaries(
    earlier: EarlierAnalysis, background_tasks: BackgroundTasks, registry: Any, cache: AnalysisCache, user_id: str
) -> None:
    """A reused commit whose origin never got its sentences (T34) gets them now, once:
    they go into the origin's facts, where the next reuse finds them."""
    if settings.file_summaries and not earlier.has_summaries:
        logger.info(f"Writing the file summaries {earlier.facts_repo_id} is missing.")
        background_tasks.add_task(registry.wrap(summarize_files), earlier.facts_repo_id, earlier.record, cache, user_id)


async def _reuse_unchanged_commit(
    cache: AnalysisCache, clone_info: dict, user_id: str, github_url: str, earlier: EarlierAnalysis
) -> dict:
    """Answer from an earlier analysis of this exact commit, made by this pipeline.

    T4.4 shared analyses across users on /analyze only. T5 uses it on both
    routes, because the stream re-analyzed an unchanged commit on every click
    and re-embedded the repo into a duplicate vector set. Reused only when
    that is as good as a fresh run: the index passes
    ``_earlier_analysis_to_reuse`` and the facts come from this pipeline
    (``PIPELINE_VERSION``).

    This request's repo_id then gets a copy of the analysis, owned by this
    user, with ``vector_repo_id`` pointing at the vectors. Nothing is
    analyzed or embedded. The repo_id stays the freshly allocated, opaque one.
    """
    signature = earlier.signature
    indexed_repo_id, earlier_record = earlier.repo_id, earlier.record
    repo_id = clone_info["repo_id"]
    logger.info(f"Reusing the analysis of {signature} from {indexed_repo_id}: nothing re-analyzed or re-embedded.")
    # H-01: keep the signature pinned to the ORIGIN repo_id (the one whose
    # result is actually cached), not this request's freshly cloned repo_id.
    # Without ``_origin_repo_id`` persisted on first write, this fell back to
    # ``repo_id`` and re-pointed the shared signature index at a repo_id whose
    # result was never cached — an ownership-transfer that broke dedup for
    # every later caller.
    origin_repo_id = earlier_record.get("_origin_repo_id", indexed_repo_id)
    await _run_sync(cache.register_signature, signature, origin_repo_id)

    # This request's repo_id has no analysis or vectors of its own. Save the
    # shared analysis under it, owned by this user, pointing ``vector_repo_id``
    # at the analysis whose vectors hold the code. Without this, every later
    # call on this repo_id misses the cache, re-analyzes from disk, and chat
    # has nothing to search. Saved before responding (not as a background
    # task) so an immediate follow-up can't trigger that re-analysis and lose
    # the pointer.
    shared = {k: v for k, v in earlier_record.items() if k not in ("index_status", "_analysis_version")}
    shared.update(
        repo_name=clone_info["repo_name"],
        owner=clone_info["owner"],
        owner_user_id=user_id,
        _origin_repo_id=origin_repo_id,
        vector_repo_id=earlier.vector_repo_id,
        vector_index_status=earlier.index_status,
        repo_signature=signature,
    )
    await _run_sync(save_analysis, repo_id, clone_info["clone_path"], shared, cache)
    repo_data = earlier_record.get("repo_data", {}) or {
        "total_files": 0,
        "total_size": 0,
        "total_size_formatted": "0 B",
        "languages": {},
        "tree": [],
        "files": [],
        "skipped_files": [],
    }
    return {
        "success": True,
        "repo_id": repo_id,
        "repo_name": clone_info["repo_name"],
        "owner": clone_info["owner"],
        "github_url": github_url,
        "deduplicated": True,
        "signature": signature,
        **repo_data,
        "dependencies": earlier_record.get("dep_data", {}),
        "file_profiles": earlier_record.get("file_profiles", []),
        "role_summary": earlier_record.get("role_summary", {}),
        "graph": earlier_record.get("graph_json", {}),
        "module_graph": earlier_record.get("module_graph", {}),
        "cycles": {"has_cycles": False, "cycles": []},
        "mermaid": {"file_level": "", "module_level": ""},
        "nn_models": earlier_record.get("nn_models", []),
        "index_status": await resolve_index_status(cache, shared, repo_id),
    }


@router.post("/analyze", dependencies=[Depends(per_minute(5))])
async def analyze(
    request: Request,
    body: AnalyzeRequest,
    background_tasks: BackgroundTasks,
    cache: AnalysisCache = Depends(get_cache),
    user_id: str = Depends(verify_supabase_token),
):
    """Clone a GitHub repo and return its file metadata."""
    github_url = body.github_url.strip()

    # Validate URL format
    try:
        parse_repo_url(github_url)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e

    # Clone the repository (blocking I/O)
    from rune.metrics import analysis_stage_timer  # T4.3 — Prometheus stage timing

    start_time = time.perf_counter()
    try:
        # L-09: clone_repo() blocks on git subprocess I/O, not CPU, so it
        # runs on the io executor (_run_sync's default) rather than the
        # separate cpu executor reserved for parsing/analysis work.
        with analysis_stage_timer("cloning"):
            clone_info = await _run_sync(clone_repo, github_url)
        duration = (time.perf_counter() - start_time) * 1000
        logger.info(f"Stage cloning completed in {duration:.2f}ms", extra={"stage": "cloning", "duration_ms": duration})
    except Exception as e:
        raise internal_error(e, context="clone failed") from e

    repo_id = clone_info["repo_id"]
    token = repo_id_ctx.set(repo_id)

    signature = clone_info.get("repo_signature") if isinstance(clone_info, dict) else None
    earlier = await _earlier_analysis_to_reuse(cache, clone_info, force=body.force)
    if earlier is not None and earlier.reusable_whole:
        _write_missing_summaries(earlier, background_tasks, request.app.state.task_registry, cache, user_id)
        return await _reuse_unchanged_commit(cache, clone_info, user_id, github_url, earlier)
    if earlier is not None:
        _log_index_kept(earlier)

    try:
        # Traverse and collect metadata
        start_time = time.perf_counter()
        try:
            with analysis_stage_timer("traversing"):
                repo_data = await _run_sync(traverse_repo, clone_info["clone_path"])
            duration = (time.perf_counter() - start_time) * 1000
            logger.info(
                f"Stage traversing completed in {duration:.2f}ms",
                extra={"stage": "traversing", "duration_ms": duration},
            )
        except Exception as e:
            safe_cleanup(clone_info["clone_path"])
            raise internal_error(e, context="traverse failed") from e

        # Build initial content cache from traverser
        content_cache_dict = {}
        for f in repo_data.files:
            if f.content is not None:
                content_cache_dict[f.path] = f.content
                f.content = None

        # Fingerprint check for incremental analysis
        from rune.fingerprint import change_map, compare_and_classify_repo, load_fingerprints

        # What the incremental pipeline compares with: this analysis id's own fingerprints (a re-run).
        previous = await _run_sync(load_fingerprints, repo_id)
        # What the Tour's "what changed" compares with: those, else the user's latest earlier analysis
        # of the same repository. None at all: no change map, and the Tour says it's the first analysis.
        baseline = previous or await _run_sync(
            _earlier_fingerprints, cache, user_id, clone_info["owner"], clone_info["repo_name"], repo_id
        )
        fingerprints, _deleted, change_class = await _run_sync(
            compare_and_classify_repo,
            repo_id,
            clone_info["clone_path"],
            repo_data.files,
            content_cache_dict,
            cached=previous,
        )

        if change_class == ChangeClassification.SKIP:
            try:
                cached_result, _ = await _run_sync(ensure_repo_loaded, repo_id, cache, user_id)
                if cached_result:
                    logger.info(f"Skipping analysis for {repo_id}: NO STRUCTURAL CHANGES.")
                    _cached_rd = cached_result.get("repo_data", repo_data)
                    _cached_rd_dict = _cached_rd if isinstance(_cached_rd, dict) else _cached_rd.model_dump()
                    return {
                        "success": True,
                        "repo_id": repo_id,
                        "repo_name": clone_info["repo_name"],
                        "owner": clone_info["owner"],
                        "github_url": github_url,
                        **_cached_rd_dict,
                        "dependencies": cached_result.get("dep_data", {}),
                        "file_profiles": cached_result.get("file_profiles", []),
                        "role_summary": cached_result.get("role_summary", {}),
                        "graph": cached_result.get("graph_json", {}),
                        "module_graph": cached_result.get("module_graph", {}),
                        "cycles": {"has_cycles": False, "cycles": []},  # Default fallback
                        "mermaid": {"file_level": "", "module_level": ""},
                        "nn_models": cached_result.get("nn_models", []),
                    }
            except Exception as e:
                logger.warning(f"Failed to load cached analysis despite no structural changes: {e}")

        # IMPL-13: shared with /analyze/stream via _run_pipeline so the two
        # routes' dependency/classify/graph/select stages can't drift apart.
        pipeline_result: PipelineResult | None = None
        async for stage, _progress, _message, data in _run_pipeline(
            repo_id, clone_info, repo_data, content_cache_dict, fingerprints, change_class, cache, user_id
        ):
            if stage == "__result__":
                pipeline_result = data
        assert pipeline_result is not None

        dep_data_dict = pipeline_result.dep_data_dict
        file_profiles_dicts = pipeline_result.file_profiles_dicts
        role_summary = pipeline_result.role_summary
        graph_json = pipeline_result.graph_json
        module_graph = pipeline_result.module_graph
        cycles_data = pipeline_result.cycles_data
        mermaid = pipeline_result.mermaid
        nn_models = pipeline_result.nn_models

        # L-15: gate on the credentials indexing actually uses (Cloudflare
        # embeddings + Zilliz), not gemini_api_key — otherwise we schedule an
        # index task that is guaranteed to no-op when Cloudflare creds are unset.
        indexing_enabled = bool(settings.zilliz_uri and indexing_embedding_is_configured())

        # Store session and results in 3-tier cache (memory + Redis + Supabase)
        result_data = {
            "repo_name": clone_info["repo_name"],
            "owner": clone_info["owner"],
            "owner_user_id": user_id,
            "repo_data": repo_data,
            "dep_data": pipeline_result.dep_data,
            "file_profiles": pipeline_result.file_profiles,
            "role_summary": role_summary,
            "graph_json": graph_json,
            "module_graph": module_graph,
            "selected_files": pipeline_result.selected_files,
            "nn_models": nn_models,
            # Cached, not returned in the response body — /visualize/knowledge
            # serves it from here, and the browser already receives file_profiles
            # in full without a second per-symbol payload on top.
            "symbol_graph": pipeline_result.symbol_graph,
            # H-01: pin this result to its origin repo_id so cross-user
            # signature dedup (T4.4) can never rebind the signature index
            # to a requester's repo_id whose result was never cached.
            "_origin_repo_id": repo_id,
            # T5: lets a later analysis of this commit find and reuse it
            # after a restart, when the in-memory signature index is gone.
            "repo_signature": signature,
            # T28: a later analysis of this commit reuses these facts only if
            # the same pipeline would produce them.
            "pipeline_version": PIPELINE_VERSION,
            # H1: the Tour's changes input — what changed since the user's earlier analysis
            # of this repository (see `baseline`). None when there's none to compare with,
            # which the Tour shows as "no earlier analysis" rather than "nothing
            # changed" (what an empty dict here would mean).
            # Deleted paths (in the old fingerprint cache, gone from
            # current_files) are marked "DELETED" — they have no graph node
            # to become a step, but assemble_diff_tour counts them for H4's banner.
            "last_change_map": change_map(baseline, fingerprints) if baseline else None,
            **_index_fields(earlier, indexing_enabled),
        }
        # H-02: route through the task registry so shutdown can wait for this
        # to actually finish before draining the executors it runs on.
        task_registry = request.app.state.task_registry
        background_tasks.add_task(
            task_registry.wrap(save_analysis), repo_id, clone_info["clone_path"], result_data, cache
        )

        # T4.4 — register cross-user signature so subsequent callers probing
        # this commit at this SHA skip the pipeline.
        if signature:
            await _run_sync(cache.register_signature, signature, repo_id)

        # Index repository for RAG in the background (prevents proxy timeouts),
        # unless this commit's earlier index is kept (T28); write the file
        # summaries (T34) beside it.
        jobs: list[Callable[[], Awaitable[None]]] = []
        if indexing_enabled and earlier is None:
            jobs.append(
                partial(index_repository_and_record, repo_id, file_profiles_dicts, clone_info["clone_path"], cache)
            )
        jobs.append(partial(summarize_files, repo_id, result_data, cache, user_id))
        background_tasks.add_task(task_registry.wrap(_run_concurrently), *jobs)

        final_result = {
            "success": True,
            "repo_id": repo_id,
            "repo_name": clone_info["repo_name"],
            "owner": clone_info["owner"],
            "github_url": github_url,
            **repo_data.model_dump(),
            "dependencies": dep_data_dict,
            "file_profiles": file_profiles_dicts,
            "role_summary": role_summary,
            "graph": graph_json,
            "module_graph": module_graph,
            "cycles": cycles_data,
            "mermaid": mermaid,
            "nn_models": nn_models,
            "index_status": await resolve_index_status(cache, result_data, repo_id),
        }
        return final_result
    finally:
        repo_id_ctx.reset(token)


# ── SSE Streaming Analysis ──


def _sse_event(
    stage: str,
    progress: int,
    message: str,
    data: dict | None = None,
    seq: int = 0,
) -> str:
    """Format a single SSE event.

    Includes ``seq`` in the JSON payload for client drop-detection AND emits
    a FrameWire ``id:`` line so SSE-aware clients can resume via the standard
    ``Last-Event-ID`` HTTP header.
    """
    payload = {"stage": stage, "progress": progress, "message": message, "seq": seq}
    if data is not None:
        payload["data"] = data
    return f"id: {seq}\ndata: {json.dumps(jsonable_encoder(payload))}\n\n"


def _next_seq(counter_ref: list[int]) -> int:
    """Increment-and-return helper for threading seq through event_generator."""
    counter_ref[0] += 1
    return counter_ref[0]


async def with_keepalive(async_gen_func):
    """
    Wraps an async generator to yield a keepalive comment every 15 seconds
    if the generator hasn't produced an event. Prevents proxy timeouts.
    """
    import asyncio

    q: asyncio.Queue = asyncio.Queue()

    async def producer():
        try:
            async for item in async_gen_func():
                await q.put(item)
        except asyncio.CancelledError:
            pass
        except Exception as e:
            await q.put(e)
        finally:
            await q.put(None)

    task = asyncio.create_task(producer())
    try:
        while True:
            try:
                item = await asyncio.wait_for(q.get(), timeout=15.0)
                if item is None:
                    break
                if isinstance(item, Exception):
                    raise item
                yield item
            except TimeoutError:
                yield ":keepalive\n\n"
    except asyncio.CancelledError:
        task.cancel()
        raise


@router.post("/analyze/stream", dependencies=[Depends(per_minute(5))])
async def analyze_stream(
    request: Request,
    body: AnalyzeRequest,
    background_tasks: BackgroundTasks,
    cache: AnalysisCache = Depends(get_cache),
    user_id: str = Depends(verify_supabase_token),
):
    """
    SSE streaming version of /analyze.
    Yields progress events as each stage completes, then the final result.
    """
    github_url = body.github_url.strip()

    try:
        parse_repo_url(github_url)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e

    async def event_generator():
        # T2.4 — single counter threaded through every yield so the client
        # can verify seq === total_events and resume via Last-Event-ID.
        seq_box: list[int] = [0]

        # Stage 1: Cloning
        if await request.is_disconnected():
            logger.info("Client disconnected before cloning.")
            return

        yield _sse_event("cloning", 10, "Cloning repository…", seq=_next_seq(seq_box))
        from rune.metrics import analysis_stage_timer  # T4.3 — Prometheus stage timing

        start_time = time.perf_counter()
        try:
            with analysis_stage_timer("cloning"):
                clone_info = await _run_sync(clone_repo, github_url)
            duration = (time.perf_counter() - start_time) * 1000
            logger.info(
                f"Stage cloning completed in {duration:.2f}ms", extra={"stage": "cloning", "duration_ms": duration}
            )
        except Exception as e:
            message = scrub_message(e, context="stream clone failed")
            yield _sse_event("error", 0, f"Failed to clone repository: {message}", seq=_next_seq(seq_box))
            return

        repo_id = clone_info["repo_id"]
        signature = clone_info.get("repo_signature") if isinstance(clone_info, dict) else None
        token = repo_id_ctx.set(repo_id)

        try:
            # T5: an unchanged, fully indexed commit is answered from its earlier
            # analysis: no pipeline, no new vector set. T28: if an older
            # pipeline made that analysis, run this one but keep its index.
            earlier = await _earlier_analysis_to_reuse(cache, clone_info, force=body.force)
            if earlier is not None and not earlier.reusable_whole:
                _log_index_kept(earlier)
            elif earlier is not None:
                _write_missing_summaries(earlier, background_tasks, request.app.state.task_registry, cache, user_id)
                reused = await _reuse_unchanged_commit(cache, clone_info, user_id, github_url, earlier)
                final_seq = _next_seq(seq_box)
                yield _sse_event(
                    "complete",
                    100,
                    "Same commit as an earlier analysis: reused it.",
                    data={"total_events": final_seq, "result": reused},
                    seq=final_seq,
                )
                return

            # Stage 2: Traversing
            if await request.is_disconnected():
                logger.info(f"Client disconnected before traversing repo {repo_id}.")
                safe_cleanup(clone_info["clone_path"])
                return

            yield _sse_event("traversing", 25, "Scanning file structure…", seq=_next_seq(seq_box))
            start_time = time.perf_counter()
            try:
                with analysis_stage_timer("traversing"):
                    repo_data = await _run_sync(traverse_repo, clone_info["clone_path"])
                duration = (time.perf_counter() - start_time) * 1000
                logger.info(
                    f"Stage traversing completed in {duration:.2f}ms",
                    extra={"stage": "traversing", "duration_ms": duration},
                )
            except Exception as e:
                safe_cleanup(clone_info["clone_path"])
                message = scrub_message(e, context="stream traverse failed")
                yield _sse_event("error", 0, f"Failed to traverse repository: {message}", seq=_next_seq(seq_box))
                return

            # Build initial content cache from traverser
            content_cache_dict = {}
            for f in repo_data.files:
                if f.content is not None:
                    content_cache_dict[f.path] = f.content
                    f.content = None

            # Fingerprint check for incremental analysis
            from rune.fingerprint import change_map, compare_and_classify_repo, load_fingerprints

            # What the incremental pipeline compares with: this analysis id's own fingerprints (a re-run).
            previous = await _run_sync(load_fingerprints, repo_id)
            # What the Tour's "what changed" compares with: those, else the user's latest earlier analysis
            # of the same repository. None at all: no change map, and the Tour says it's the first analysis.
            baseline = previous or await _run_sync(
                _earlier_fingerprints, cache, user_id, clone_info["owner"], clone_info["repo_name"], repo_id
            )
            fingerprints, _deleted, change_class = await _run_sync(
                compare_and_classify_repo,
                repo_id,
                clone_info["clone_path"],
                repo_data.files,
                content_cache_dict,
                cached=previous,
            )

            if change_class == ChangeClassification.SKIP:
                try:
                    cached_result, _ = await _run_sync(ensure_repo_loaded, repo_id, cache, user_id)
                    if cached_result:
                        logger.info(f"Skipping analysis for {repo_id}: NO STRUCTURAL CHANGES.")
                        yield _sse_event(
                            "analyzing",
                            100,
                            "No structural changes. Using cached analysis!",
                            seq=_next_seq(seq_box),
                        )
                        return
                except Exception as e:
                    logger.warning(f"Failed to load cached analysis despite no structural changes: {e}")

            # Stages 3-6 (analyzing/classifying/graphing/selecting), including the
            # PARTIAL_UPDATE merge and fingerprint save, are shared with /analyze
            # via _run_pipeline (IMPL-13) so the two routes can't drift apart.
            pipeline_result: PipelineResult | None = None
            pipeline_gen = _run_pipeline(
                repo_id, clone_info, repo_data, content_cache_dict, fingerprints, change_class, cache, user_id
            )
            try:
                async for stage, progress, message, data in pipeline_gen:
                    if stage == "__result__":
                        pipeline_result = data
                        break
                    if await request.is_disconnected():
                        logger.info(f"Client disconnected before {stage} stage of {repo_id}.")
                        safe_cleanup(clone_info["clone_path"])
                        return
                    yield _sse_event(stage, progress, message, seq=_next_seq(seq_box))
            finally:
                await pipeline_gen.aclose()
            assert pipeline_result is not None

            dep_data = pipeline_result.dep_data
            file_profiles = pipeline_result.file_profiles
            role_summary = pipeline_result.role_summary
            graph_json = pipeline_result.graph_json
            module_graph = pipeline_result.module_graph
            cycles_data = pipeline_result.cycles_data
            mermaid_code = pipeline_result.mermaid
            selected_files = pipeline_result.selected_files
            nn_models = pipeline_result.nn_models

            # L-15: gate on the credentials indexing actually uses.
            indexing_enabled = bool(settings.zilliz_uri and indexing_embedding_is_configured())

            # Store session and results in 3-tier cache
            stream_result_data = {
                "repo_name": clone_info["repo_name"],
                "owner": clone_info["owner"],
                "owner_user_id": user_id,
                "repo_data": repo_data,
                "dep_data": dep_data,
                "file_profiles": file_profiles,
                "role_summary": role_summary,
                "graph_json": graph_json,
                "module_graph": module_graph,
                "selected_files": selected_files,
                "nn_models": nn_models,
                # See non-streaming /analyze — cached for /visualize/knowledge only.
                "symbol_graph": pipeline_result.symbol_graph,
                # H-01: see non-streaming /analyze — pins dedup to the origin repo_id.
                "_origin_repo_id": repo_id,
                # T5, T28: see non-streaming /analyze.
                "repo_signature": signature,
                "pipeline_version": PIPELINE_VERSION,
                # H1: see non-streaming /analyze — the Tour's changes input, including
                # deleted paths for H4's banner (see comment there).
                "last_change_map": change_map(baseline, fingerprints) if baseline else None,
                # See non-streaming /analyze.
                **_index_fields(earlier, indexing_enabled),
            }
            # H-02: route through the task registry so shutdown can wait for
            # this to actually finish before draining the executors it runs on.
            task_registry = request.app.state.task_registry
            background_tasks.add_task(
                task_registry.wrap(save_analysis), repo_id, clone_info["clone_path"], stream_result_data, cache
            )

            # Stage 7: Indexing (embedding) — move to background task, unless
            # this commit's earlier index is kept (T28).
            if earlier is not None:
                yield _sse_event(
                    "indexing",
                    90,
                    "Same commit as an earlier analysis: kept its search index.",
                    seq=_next_seq(seq_box),
                )
            elif indexing_enabled:
                yield _sse_event("indexing", 90, "Creating embeddings for RAG in background…", seq=_next_seq(seq_box))
            # The index (unless kept, T28) and the file summaries (T34), side by side.
            stream_jobs: list[Callable[[], Awaitable[None]]] = []
            if indexing_enabled and earlier is None:
                stream_jobs.append(
                    partial(index_repository_and_record, repo_id, file_profiles, clone_info["clone_path"], cache)
                )
            stream_jobs.append(partial(summarize_files, repo_id, stream_result_data, cache, user_id))
            background_tasks.add_task(task_registry.wrap(_run_concurrently), *stream_jobs)

            # Stage 8: Complete — include full result data
            # T4.4 — register the freshly-computed repo_id under its commit
            # signature so any future caller (same URL + same sha) sees the
            # dedup hit instead of re-running the whole pipeline.
            if signature:
                await _run_sync(cache.register_signature, signature, repo_id)
            result = {
                "success": True,
                "repo_id": repo_id,
                "repo_name": clone_info["repo_name"],
                "owner": clone_info["owner"],
                "github_url": github_url,
                **repo_data.model_dump(),
                "dependencies": dep_data,
                "file_profiles": file_profiles,
                "role_summary": role_summary,
                "graph": graph_json,
                "module_graph": module_graph,
                "cycles": cycles_data,
                "mermaid": mermaid_code,
                "nn_models": nn_models,
                "index_status": await resolve_index_status(cache, stream_result_data, repo_id),
            }
            # T2.4 — final event carries seq + total_events so the client can
            # verify completeness. Replaces the previous bare "data: [DONE]\n\n"
            # sentinel, which had no seq field.
            final_seq = _next_seq(seq_box)
            final_data = {
                "total_events": final_seq,
                "result": result,
            }
            yield _sse_event("complete", 100, "Analysis complete!", data=final_data, seq=final_seq)
        finally:
            repo_id_ctx.reset(token)

    return StreamingResponse(
        with_keepalive(event_generator),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@router.get("/graph/{repo_id}", dependencies=[Depends(per_minute(30))])
async def get_graph(
    request: Request,
    repo_id: str,
    format: str = Query("json", description="Export format: json, dot, mermaid, module"),
    depth: int = Query(1, description="Directory depth for module grouping (1-3)", ge=1, le=3),
    max_nodes: int = Query(50, description="Max nodes for Mermaid diagrams", ge=10, le=200),
    cache: AnalysisCache = Depends(get_cache),
    user_id: str = Depends(verify_supabase_token),
):
    """
    Retrieve the dependency graph for a previously analyzed repo
    in a specific export format.
    """
    try:
        result, _ = await _run_sync(ensure_repo_loaded, repo_id, cache, user_id)
    except HTTPException:
        raise
    except Exception as e:
        raise internal_error(e, context="get_graph: failed to load repo") from e

    if not result:
        raise HTTPException(status_code=404, detail="Repo not found. Run /api/analyze first.")

    dep_data = result["dep_data"]
    file_profiles = result["file_profiles"]
    graph_json = result["graph_json"]

    if format == "json":
        return graph_json

    elif format == "dot":
        dot_str = export_dot(graph_json, title=f"Dependencies — {repo_id}")
        return PlainTextResponse(content=dot_str, media_type="text/vnd.graphviz")

    elif format == "mermaid":
        mermaid_str = export_mermaid(graph_json, max_nodes=max_nodes)
        return PlainTextResponse(content=mermaid_str, media_type="text/plain")

    elif format == "module":
        module_data = build_module_graph(dep_data, file_profiles, depth=depth)
        return module_data

    else:
        raise HTTPException(status_code=400, detail=f"Unknown format: {format}. Use json, dot, mermaid, or module.")


@router.get("/restore/{repo_id}", dependencies=[Depends(per_minute(30))])
async def restore_repo(
    request: Request,
    repo_id: str,
    cache: AnalysisCache = Depends(get_cache),
    user_id: str = Depends(verify_supabase_token),
):
    """Restore analysis results from cache chain for a previously analyzed repo."""
    try:
        result, _ = await _run_sync(ensure_repo_loaded, repo_id, cache, user_id)
    except HTTPException:
        raise
    except Exception as e:
        raise internal_error(e, context="restore_repo: failed to load repo") from e

    if not result:
        raise HTTPException(status_code=404, detail="Repo not found or expired. Please re-analyze.")

    repo_data = result.get("repo_data", {})
    dep_data = result.get("dep_data", {})
    graph_json = result.get("graph_json", {})
    module_graph = result.get("module_graph", {})

    response_data = {
        "success": True,
        "repo_id": repo_id,
        "repo_name": result.get("repo_name", ""),
        "owner": result.get("owner", ""),
        **repo_data,
        "dependencies": dep_data,
        "file_profiles": result.get("file_profiles", []),
        "role_summary": result.get("role_summary", {}),
        "graph": graph_json,
        "module_graph": module_graph,
        "nn_models": result.get("nn_models", []),
        "index_status": await resolve_index_status(cache, result, repo_id),
    }

    response_bytes = json.dumps(response_data, separators=(",", ":")).encode("utf-8")
    etag = f'W/"{hashlib.md5(response_bytes).hexdigest()}"'

    if request.headers.get("if-none-match") == etag:
        from fastapi.responses import Response

        return Response(status_code=304)

    from fastapi.responses import Response

    return Response(
        content=response_bytes,
        media_type="application/json",
        headers={"ETag": etag, "Cache-Control": "private, max-age=300"},
    )


@router.delete("/cleanup/{repo_id}", dependencies=[Depends(per_minute(30))])
async def cleanup(
    request: Request,
    repo_id: str,
    cache: AnalysisCache = Depends(get_cache),
    user_id: str = Depends(verify_supabase_token),
):
    """Remove a previously cloned repo by its ID."""
    existing = await _run_sync(cache.get, repo_id)
    if existing:
        assert_repo_owner(existing, user_id)

    clone_path = await _run_sync(cache.get_session_path, repo_id)
    await _run_sync(cache.delete, repo_id)
    await _run_sync(cache.delete_session, repo_id)
    if clone_path:
        try:
            await _run_sync(cleanup_repo, clone_path)
        except Exception as e:
            logger.warning(f"cleanup_repo failed for {repo_id} at {clone_path}: {e}")
            return {"success": True, "message": f"Repo {repo_id} data cleared (disk cleanup failed: {e})."}
        return {"success": True, "message": f"Repo {repo_id} cleaned up."}
    raise HTTPException(status_code=404, detail="Session not found")
