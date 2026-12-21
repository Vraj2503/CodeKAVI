"""
tour/recall_store.py — each user's spaced-recall cards for a repo, kept in Supabase.

The Tour's scheduler (frontend lib/tour/recall.ts) owns the cards; this keeps its store per
user and repo key (whatever the route names the repo by, e.g. "owner/repo") in `tour_recall`, so
the cards follow the user from one browser to the next. Until migration 004 runs, or while Supabase
isn't configured or doesn't answer, get and put say persist=False and the page keeps the cards
in localStorage instead (spec §11: "progress won't be saved").

The store is the scheduler's object, checked for shape and size but not interpreted:
    {"v": 1, "cards": {"<card id>": {"box": 0..3, "due": <ms> | null, "history": [{"t", "ok"}]}}, ...}
Other top-level keys (version, settings) are kept as they come.

Calls block on Supabase: routes run them through run_sync.
"""

from __future__ import annotations

import json
import logging
import threading
import time
from collections.abc import Callable
from datetime import UTC, datetime
from typing import Any

logger = logging.getLogger(__name__)

RECALL_TABLE = "tour_recall"
MAX_CARDS = 2000
MAX_STORE_BYTES = 256 * 1024  # of compact JSON
_MAX_KEY_CHARS = 512  # user ids, repo keys and card ids
#: After Supabase says the table is missing, ask again this much later (the migration may have run).
TABLE_RECHECK_S = 600.0


def recall_store_problem(store: object) -> str | None:
    """Why a store can't be saved, or None when it can. For a route that wants to answer 4xx."""
    if not isinstance(store, dict):
        return "the store must be a JSON object"
    cards = store.get("cards", {})
    if not isinstance(cards, dict):
        return "cards must be an object keyed by card id"
    if len(cards) > MAX_CARDS:
        return f"too many cards ({len(cards)}; at most {MAX_CARDS})"
    try:
        text = json.dumps(store, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
        size = len(text.encode("utf-8"))
    except (TypeError, ValueError, RecursionError):  # sets, NaN, lone surrogates, deep nesting
        return "the store must be plain JSON"
    if size > MAX_STORE_BYTES:
        return f"the store is too large ({size} bytes; at most {MAX_STORE_BYTES})"
    if "\\u0000" in text:  # Postgres jsonb can't hold a NUL character
        return "the store must be plain JSON"
    for card_id, card in cards.items():
        if not _valid_key(card_id):
            return "card ids must be non-empty strings"
        if not isinstance(card, dict):
            return "each card must be an object"
        if card.get("history") is not None and not isinstance(card["history"], list):
            return "a card's history must be a list"
    return None


def _valid_key(value: object) -> bool:
    return isinstance(value, str) and 0 < len(value) <= _MAX_KEY_CHARS


def _is_missing_table(error: Exception) -> bool:
    text = str(error)
    return "PGRST205" in text or "42P01" in text or (RECALL_TABLE in text and "does not exist" in text)


class RecallStore:
    """Recall cards by user and repo key. `get_supabase` returns the service-role client or None."""

    def __init__(self, get_supabase: Callable[[], Any]):
        self._supabase = get_supabase
        self._lock = threading.Lock()
        self._missing_until = 0.0  # until migration 004 runs, Supabase is skipped between checks

    @property
    def _table_missing(self) -> bool:
        """Supabase said the table is missing less than TABLE_RECHECK_S ago: skip it until then."""
        return time.monotonic() < self._missing_until

    def get(self, user_id: str, repo_key: str) -> tuple[bool, dict[str, Any] | None]:
        """(persist, store). persist False: the cards can't be kept here, so the page keeps them.

        (True, None) means Supabase answered and this user has no cards for the repo yet.
        """
        sb = self._client()
        if sb is None or not (_valid_key(user_id) and _valid_key(repo_key)):
            return False, None
        try:
            response = (
                sb.table(RECALL_TABLE)
                .select("store")
                .eq("user_id", user_id)
                .eq("repo_key", repo_key)
                .limit(1)
                .execute()
            )
        except Exception as e:
            self._log_failure("Reading", repo_key, e)
            return False, None
        rows = getattr(response, "data", None) or []
        store = rows[0].get("store") if rows and isinstance(rows[0], dict) else None
        return True, store if isinstance(store, dict) else None

    def put(self, user_id: str, repo_key: str, store: dict[str, Any]) -> bool:
        """Save the user's store for the repo; True once Supabase has it.

        False when it can't be kept here (no table, no Supabase, a failed write) and also when the
        store is malformed or too large (recall_store_problem says why); the page keeps it either way.
        """
        problem = recall_store_problem(store)
        if problem is not None:
            logger.info(f"Recall cards for {repo_key!r} not saved: {problem}")
            return False
        sb = self._client()
        if sb is None or not (_valid_key(user_id) and _valid_key(repo_key)):
            return False
        row = {"user_id": user_id, "repo_key": repo_key, "store": store, "updated_at": datetime.now(UTC).isoformat()}
        try:
            sb.table(RECALL_TABLE).upsert(row).execute()
        except Exception as e:
            self._log_failure("Saving", repo_key, e)
            return False
        return True

    def _client(self) -> Any:
        if self._table_missing:
            return None
        try:
            return self._supabase()
        except Exception as e:
            logger.warning(f"No Supabase client for recall cards: {e}")
            return None

    def _log_failure(self, action: str, repo_key: str, error: Exception) -> None:
        if _is_missing_table(error):
            with self._lock:
                first = not self._table_missing
                self._missing_until = time.monotonic() + TABLE_RECHECK_S
            if first:
                logger.warning(
                    f"Supabase has no {RECALL_TABLE} table yet (backend/supabase_migrations/004_tour.sql): "
                    "recall cards stay in the browser until it is created."
                )
            return
        logger.warning(f"{action} recall cards for {repo_key!r} in Supabase failed: {error}")
