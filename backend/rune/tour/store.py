"""
tour/store.py — the Tour's artifacts for an analysis, kept beside the record, never in it.

Two kinds, one entry each per analysis:
  calls  the call traces (CALLS v1), extracted during the analysis because the clone may be
         gone by the time someone opens the Tour.
  text   the model-written prose, written on the first Tour open of a commit (and its
         pending / failed status while that runs).
Chat loads the whole record on every cache miss (P3-2), so neither rides on it.

Tiers, like the fact store (T16): memory (its own cache, bounded in bytes), Redis (one string
per entry, `codekavi:tour:<repo_id>:<kind>`) and Supabase (table `analysis_tour_artifacts`,
one row per entry). Every tier holds the same blob, base64(zlib(json)). Memory keeps the blob
rather than the dict: decoded, call traces take about 8x their JSON size in Python objects,
while the blob is a fraction of it. A get decodes it (~30 ms per MB of JSON).

The Supabase write runs in the background, one at a time, and a write that a newer put of the
same entry has overtaken is skipped, so a slow upload can't land last and roll the entry back.
Any Supabase failure leaves the artifact in memory and Redis, never an error for the caller.
"""

from __future__ import annotations

import base64
import json
import logging
import threading
import time
import zlib
from collections.abc import Callable
from datetime import UTC, datetime
from typing import Any

from cachetools import TTLCache

logger = logging.getLogger(__name__)

TOUR_TABLE = "analysis_tour_artifacts"
TOUR_KINDS = ("calls", "text")
TOUR_TTL_SECONDS = 24 * 60 * 60  # the same as the records' Redis TTL
_REDIS_PREFIX = "codekavi:tour:"
_MEMORY_BYTES = 32 * 1024 * 1024  # blobs held in this process, by length
#: The most JSON one blob may inflate to; a blob that inflates past it is refused, not decoded.
_MAX_JSON_BYTES = 256 * 1024 * 1024
#: After Supabase says the table is missing, ask again this much later (the migration may have run).
TABLE_RECHECK_S = 600.0


def encode_blob(data: dict[str, Any]) -> str:
    """base64(zlib(json)): what every tier stores. Raises TypeError for data JSON can't hold."""
    raw = json.dumps(data, separators=(",", ":")).encode("utf-8")
    return base64.b64encode(zlib.compress(raw)).decode("ascii")


def decode_blob(blob: str | bytes) -> dict[str, Any] | None:
    """The dict a blob holds, or None when it doesn't hold one (corrupt or foreign)."""
    try:
        inflater = zlib.decompressobj()
        raw = inflater.decompress(base64.b64decode(blob, validate=True), _MAX_JSON_BYTES)
        if inflater.unconsumed_tail or not inflater.eof:  # inflates past the cap, or the stream is cut short
            return None
        data = json.loads(raw)
    except (ValueError, TypeError, zlib.error, RecursionError):  # binascii.Error, JSONDecodeError: ValueErrors
        return None
    return data if isinstance(data, dict) else None


def _check_kind(kind: str) -> None:
    if kind not in TOUR_KINDS:
        raise ValueError(f"Unknown tour artifact kind {kind!r}; the kinds are {', '.join(TOUR_KINDS)}")


def _redis_key(repo_id: str, kind: str) -> str:
    return f"{_REDIS_PREFIX}{repo_id}:{kind}"


def _is_missing_table(error: Exception) -> bool:
    text = str(error)
    return "PGRST205" in text or "42P01" in text or (TOUR_TABLE in text and "does not exist" in text)


def _in_background(work: Callable[[], None]) -> None:
    threading.Thread(target=work, daemon=True).start()


class TourStore:
    """The Tour's artifacts by analysis and kind: put, get, and delete with the record."""

    def __init__(
        self,
        redis_client: Callable[[], Any],
        supabase_client: Callable[[], Any],
        run_in_background: Callable[[Callable[[], None]], None] = _in_background,
    ):
        self._memory: TTLCache = TTLCache(maxsize=_MEMORY_BYTES, ttl=TOUR_TTL_SECONDS, getsizeof=len)
        self._lock = threading.Lock()
        self._upload_lock = threading.Lock()  # one Supabase write at a time
        self._uploads: dict[tuple[str, str], int] = {}  # entry → the put whose upload is still due
        self._puts = 0
        self._redis = redis_client
        self._supabase = supabase_client
        self._run_in_background = run_in_background
        self._missing_until = 0.0  # until migration 004 runs, Supabase is skipped between checks

    @property
    def _table_missing(self) -> bool:
        """Supabase said the table is missing less than TABLE_RECHECK_S ago: skip it until then."""
        return time.monotonic() < self._missing_until

    # ── Write ──

    def put(self, repo_id: str, kind: str, data: dict[str, Any]) -> None:
        """Save one artifact: memory and Redis now, Supabase in the background."""
        _check_kind(kind)
        blob = encode_blob(data)
        ticket = 0
        with self._lock:
            self._remember((repo_id, kind), blob, replace=True)
            if not self._table_missing:
                self._puts += 1
                ticket = self._uploads[(repo_id, kind)] = self._puts
        self._redis_set(repo_id, kind, blob)
        if ticket:
            self._run_in_background(lambda: self._upload(repo_id, kind, blob, ticket))

    def _upload(self, repo_id: str, kind: str, blob: str, ticket: int) -> None:
        entry = (repo_id, kind)
        with self._upload_lock:
            try:
                with self._lock:
                    if self._uploads.get(entry) != ticket:
                        return  # a newer put uploads its own blob, or a delete came first
                sb = self._supabase()
                if sb is None or self._table_missing:
                    return
                row = {"repo_id": repo_id, "kind": kind, "blob": blob, "updated_at": datetime.now(UTC).isoformat()}
                sb.table(TOUR_TABLE).upsert(row).execute()
            except Exception as e:
                self._log_supabase_failure("Saving", repo_id, e)
            finally:
                with self._lock:
                    if self._uploads.get(entry) == ticket:
                        del self._uploads[entry]

    # ── Read ──

    def get(self, repo_id: str, kind: str) -> dict[str, Any] | None:
        """The artifact, or None. Lower tiers are asked only when memory lacks it; a hit fills the tiers above.

        Each call decodes a fresh dict, so the caller may change what it gets.
        """
        _check_kind(kind)
        entry = (repo_id, kind)
        with self._lock:
            blob = self._memory.get(entry)
        if blob is not None and (data := decode_blob(blob)) is not None:
            return data

        blob = self._redis_get(repo_id, kind)
        if blob is not None:
            if (data := decode_blob(blob)) is not None:
                with self._lock:
                    self._remember(entry, blob, replace=False)
                return data
            logger.warning(f"Tour {kind} for {repo_id} in Redis doesn't decode; asking Supabase")

        blob = self._supabase_get(repo_id, kind)
        if blob is not None:
            if (data := decode_blob(blob)) is not None:
                with self._lock:
                    self._remember(entry, blob, replace=False)
                self._redis_set(repo_id, kind, blob, only_if_absent=True)
                return data
            logger.warning(f"Tour {kind} for {repo_id} in Supabase doesn't decode")
        return None

    def _remember(self, entry: tuple[str, str], blob: str, *, replace: bool) -> None:
        """Keep a blob in memory. Callers hold self._lock.

        A read fills memory only where nothing is held: a put that landed while the read was
        asking a lower tier is newer than what the read found.
        """
        if not replace and entry in self._memory:
            return
        try:
            self._memory[entry] = blob
        except ValueError:  # larger than the whole memory budget: Redis and Supabase hold it
            self._memory.pop(entry, None)

    def _redis_set(self, repo_id: str, kind: str, blob: str, *, only_if_absent: bool = False) -> None:
        r = self._redis()
        if r is None:
            return
        try:
            r.set(_redis_key(repo_id, kind), blob, ex=TOUR_TTL_SECONDS, nx=only_if_absent)
        except Exception as e:
            logger.warning(f"Saving tour {kind} for {repo_id} to Redis failed: {e}")

    def _redis_get(self, repo_id: str, kind: str) -> str | None:
        r = self._redis()
        if r is None:
            return None
        try:
            value = r.get(_redis_key(repo_id, kind))
            if isinstance(value, bytes):  # a client without decode_responses
                value = value.decode("ascii")
        except Exception as e:
            logger.warning(f"Reading tour {kind} for {repo_id} from Redis failed: {e}")
            return None
        return value if isinstance(value, str) and value else None

    def _supabase_get(self, repo_id: str, kind: str) -> str | None:
        if self._table_missing:
            return None
        sb = self._supabase()
        if sb is None:
            return None
        try:
            response = sb.table(TOUR_TABLE).select("blob").eq("repo_id", repo_id).eq("kind", kind).limit(1).execute()
        except Exception as e:
            self._log_supabase_failure("Reading", repo_id, e)
            return None
        rows = getattr(response, "data", None) or []
        blob = rows[0].get("blob") if rows and isinstance(rows[0], dict) else None
        return blob if isinstance(blob, str) and blob else None

    # ── Delete ──

    def delete(self, repo_id: str) -> None:
        """Remove every kind of an analysis's artifacts from every tier (with its record, on /cleanup)."""
        with self._lock:
            for kind in TOUR_KINDS:
                self._memory.pop((repo_id, kind), None)
                self._uploads.pop((repo_id, kind), None)  # an upload not yet under way is dropped
        r = self._redis()
        if r is not None:
            try:
                r.delete(*(_redis_key(repo_id, kind) for kind in TOUR_KINDS))
            except Exception as e:
                logger.warning(f"Deleting tour artifacts for {repo_id} from Redis failed: {e}")
        if self._table_missing:
            return
        sb = self._supabase()
        if sb is None:
            return
        with self._upload_lock:  # after an upload already under way, so it can't land after the delete
            try:
                sb.table(TOUR_TABLE).delete().eq("repo_id", repo_id).execute()
            except Exception as e:
                self._log_supabase_failure("Deleting", repo_id, e)

    def _log_supabase_failure(self, action: str, repo_id: str, error: Exception) -> None:
        if _is_missing_table(error):
            with self._lock:
                first = not self._table_missing
                self._missing_until = time.monotonic() + TABLE_RECHECK_S
            if first:
                logger.warning(
                    f"Supabase has no {TOUR_TABLE} table yet (backend/supabase_migrations/004_tour.sql): "
                    "tour artifacts stay in memory and Redis until it is created."
                )
            return
        logger.warning(f"{action} tour artifacts for {repo_id} in Supabase failed: {error}")
