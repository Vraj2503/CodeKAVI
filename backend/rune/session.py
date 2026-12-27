"""
session.py — Session store for active repo analyses.

Uses the 3-tier AnalysisCache (in-memory → Redis → Supabase) instead
of raw in-memory dicts.
"""

import logging
import os
import threading

from fastapi import HTTPException

from rune.cache import AnalysisCache
from rune.cloner import cleanup_repo
from rune.config import CLONE_BASE_DIR
from rune.fact_store import facts_repo_id, shape_file_facts
from rune.fingerprint import delete_fingerprints
from rune.settings import settings
from rune.utils import BoundedContentCache

logger = logging.getLogger(__name__)

# H-05: coordinates concurrent re-analysis requests for the same repo_id so
# only one background re-analysis thread runs at a time (overlapping threads
# would race on the same clone_path and cache.set() writes).
_reanalysis_lock = threading.Lock()
_reanalysis_in_progress: set[str] = set()


# What a re-analysis from the clone keeps from an outdated record of the same repo_id
# (T42): who owns it, which commit it is, and where its vectors are and how they were
# built. Facts (graphs, symbols, models) are recomputed; an older version's might not
# read, which is why the record counts as outdated.
_KEPT_ON_REANALYSIS = (
    "repo_name",
    "owner",
    "owner_user_id",
    "github_url",
    "repo_signature",
    "_origin_repo_id",
    "vector_repo_id",
    "vector_index_status",
    "index_status",
)


def _has_working_tree(path: str) -> bool:
    """A clone folder holding only `.git` (what Windows cleanup used to leave, T43) has nothing to analyze."""
    try:
        with os.scandir(path) as entries:
            return any(entry.name != ".git" for entry in entries)
    except OSError:
        return False


def find_clone_path_by_repo_id(repo_id: str) -> str | None:
    """Find an on-disk clone folder by repo_id suffix: <repo_name>_<repo_id>."""
    # Prevent path traversal by strictly validating repo_id characters
    import re

    if not re.match(r"^[a-zA-Z0-9_]+$", repo_id) or ".." in repo_id:
        return None

    if not os.path.isdir(CLONE_BASE_DIR):
        return None

    suffix = f"_{repo_id}"
    for entry in os.listdir(CLONE_BASE_DIR):
        full_path = os.path.join(CLONE_BASE_DIR, entry)
        if os.path.isdir(full_path) and entry.endswith(suffix) and _has_working_tree(full_path):
            return full_path
    return None


def assert_repo_owner(result: dict, user_id: str) -> None:
    """
    Deny access to an analysis owned by a different user.

    Legacy rows written before owner_user_id existed have no owner on
    record — treated as public/read-only rather than denied, since there's
    no recorded owner to deny access on behalf of.
    """
    owner = result.get("owner_user_id")
    if owner is not None and owner != user_id:
        raise HTTPException(status_code=404, detail="Repo not found.")  # 404 > 403: no existence oracle


def _store_unavailable() -> HTTPException:
    return HTTPException(
        status_code=503,
        detail={
            "error": "analysis_store_unavailable",
            "message": "Couldn't load this analysis right now. Please try again in a moment.",
        },
    )


def ensure_repo_loaded(repo_id: str, cache: AnalysisCache, user_id: str) -> tuple[dict | None, str | None]:
    """
    Ensure repo analysis is available for a repo_id.

    Cache chain: L1 (memory) → L2 (Redis) → L3 (Supabase) → re-analyze from clone → None.

    Returns (result_dict, clone_path) or (None, None). Raises 404 if the
    cached result belongs to a different authenticated user.
    """
    # Fast path: check L1 memory
    clone_path = cache.get_session_path(repo_id)
    found = cache.lookup(repo_id)
    result = found.record
    if result and clone_path:
        assert_repo_owner(result, user_id)
        return result, clone_path

    # If we got a result from L2/L3 but no clone_path, try to find it on disk
    if result and not clone_path:
        assert_repo_owner(result, user_id)
        clone_path = find_clone_path_by_repo_id(repo_id)
        if clone_path:
            cache.set_session_path(repo_id, clone_path)
            return result, clone_path
        # We have cached results but no clone dir. Let the caller handle it gracefully.
        return result, None

    # T42: a miss the store couldn't confirm isn't a miss. Re-analyzing would save a
    # reduced record over the real one the moment the store answers again.
    if found.unread:
        raise _store_unavailable()

    # An outdated record still says who owns this analysis.
    earlier = found.outdated
    if earlier is not None:
        assert_repo_owner(earlier, user_id)
    kept = {key: earlier[key] for key in _KEPT_ON_REANALYSIS if earlier and earlier.get(key) not in (None, "")}

    # No usable result anywhere. Try to find the clone dir and re-analyze.
    clone_path = clone_path or find_clone_path_by_repo_id(repo_id)
    if not clone_path or not _has_working_tree(clone_path):
        return None, None

    # Re-analyze from disk asynchronously
    def _bg_reanalyze():
        try:
            logger.info(f"Re-analyzing repo {repo_id} from disk: {clone_path}")

            from rune.analyzer import analyze_dependencies
            from rune.classifier import classify_files, summarize_roles
            from rune.file_selector import SmartFileSelector
            from rune.graph import build_module_graph, export_graph_json
            from rune.tour.calls import build_calls
            from rune.tour.model import parse_signature
            from rune.traverser import traverse_repo

            repo_data = traverse_repo(clone_path)
            # Create content_cache_dict for pre-population
            content_cache_dict = {}
            for f in repo_data.files:
                if f.content is not None:
                    content_cache_dict[f.path] = f.content
                    f.content = None

            content_cache = BoundedContentCache(settings.max_content_cache_bytes)
            for k, v in content_cache_dict.items():
                content_cache[k] = v

            symbols_by_file: dict = {}
            purposes: dict = {}
            file_lines: dict[str, int] = {}
            try:
                dep_data = analyze_dependencies(clone_path, repo_data.files, content_cache)
                file_profiles = classify_files(
                    clone_path,
                    repo_data.files,
                    dep_data,
                    content_cache=content_cache,
                    symbols_out=symbols_by_file,
                    facts_out=purposes,
                    lines_out=file_lines,
                )
            finally:
                content_cache.clear()
                del content_cache

            dep_data_dict = dep_data.model_dump()
            file_profiles_dicts = [p.model_dump() for p in file_profiles]
            repo_data_dict = repo_data.model_dump()
            repo_files_dicts = [f.model_dump() for f in repo_data.files]

            role_summary = summarize_roles(file_profiles)
            graph_json = export_graph_json(dep_data_dict, file_profiles_dicts)
            module_graph = build_module_graph(dep_data_dict, file_profiles_dicts)

            selector = SmartFileSelector()
            selected_files = selector.select_files(repo_files_dicts, dep_data_dict, file_profiles_dicts)

            repo_dir = os.path.basename(clone_path)
            repo_name, _, _ = repo_dir.rpartition("_")

            result = {
                "repo_name": repo_name,
                "owner": "",
                "owner_user_id": user_id,
                "repo_data": repo_data_dict,
                "dep_data": dep_data_dict,
                "file_profiles": file_profiles_dicts,
                "role_summary": role_summary,
                "graph_json": graph_json,
                "module_graph": module_graph,
                "selected_files": selected_files,
                "clone_path": clone_path,  # Cache clone_path in result
                # T42: an outdated record's owner, commit and vectors survive. No
                # pipeline_version: the facts above are a subset (no symbol graph or
                # models), so a later analysis of this commit re-runs the pipeline (T28).
                **kept,
            }

            # Publish the rebuilt artifacts before the record becomes visible.
            origin = facts_repo_id(result, repo_id)
            try:
                cache.facts.put(repo_id, shape_file_facts(symbols_by_file, purposes))
            except Exception as e:
                logger.warning(f"Saving file facts for {repo_id} failed: {e}")
            try:
                if file_profiles and (origin == repo_id or cache.tour.get(origin, "calls") is None):
                    calls = build_calls(
                        symbols_by_file,
                        dep_data.adjacency,
                        file_lines,
                        sha=parse_signature(result)[2],
                        tests={p.path for p in file_profiles if p.role == "test"},
                    )
                    cache.tour.put(origin, "calls", calls)
            except Exception as e:
                logger.warning("Saving call traces for %s failed: %s", repo_id, e)
            cache.set(repo_id, result)
            cache.set_session_path(repo_id, clone_path)

        except Exception as e:
            logger.error(f"Re-analysis failed for {repo_id}: {e}", exc_info=True)
        finally:
            with _reanalysis_lock:
                _reanalysis_in_progress.discard(repo_id)

    # H-05: only start a re-analysis thread if one isn't already running for
    # this repo_id. Concurrent requests for the same repo piggyback on the
    # in-flight run instead of spawning overlapping writers.
    with _reanalysis_lock:
        already_running = repo_id in _reanalysis_in_progress
        if not already_running:
            _reanalysis_in_progress.add(repo_id)

    if not already_running:
        threading.Thread(target=_bg_reanalyze, daemon=True).start()

    # Not an error — HTTPException is the shortest way to short-circuit a
    # sync function running under run_in_executor and surface 202 Accepted
    # to every ensure_repo_loaded() caller without threading a sentinel
    # return value through each of them.
    raise HTTPException(status_code=202, detail={"status": "re-analyzing"})


def save_analysis(repo_id: str, clone_path: str, result: dict, cache: AnalysisCache) -> None:
    """
    Persist analysis results to all cache tiers and register session path.
    Called by analyze routes after initial analysis.
    """
    cache.set(repo_id, result)
    cache.set_session_path(repo_id, clone_path)


def delete_analysis(repo_id: str, user_id: str, cache: AnalysisCache) -> bool:
    """
    Delete an analysis this user owns, with everything kept for it. False when there is none.

    Stricter than reading: a record from before owners were stored stays, since nothing
    shows it is this user's. What a copy of the analysis still reads stays too (T5).
    """
    found = cache.lookup(repo_id)
    if found.unread:
        raise _store_unavailable()
    record = found.record or found.outdated
    if not record or record.get("owner_user_id") != user_id:
        return False

    clone_path = cache.get_session_path(repo_id) or find_clone_path_by_repo_id(repo_id)
    cache.delete(repo_id)
    cache.delete_session(repo_id)
    delete_fingerprints(repo_id)
    if clone_path:
        try:
            cleanup_repo(clone_path)
        except OSError as e:
            logger.warning(f"Could not remove the clone at {clone_path}; the hourly clean-up will: {e}")

    vectors = record.get("vector_repo_id") or repo_id
    if settings.zilliz_uri and not cache.in_use(vectors, "vector_repo_id", record):
        from rune.vectorstore import zilliz_client

        try:
            zilliz_client.clear_repo(vectors)
        except Exception as e:
            logger.warning(f"Could not remove the vectors of {vectors}; the next start-up will: {e}")
    return True
