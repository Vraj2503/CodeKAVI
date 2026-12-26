"""
tour/source.py — the lines of a repo file at the analyzed commit, for the grader and the prose pass.

Reads the clone while it is on disk, else GitHub's raw file at the commit sha
(raw.githubusercontent.com/<owner>/<repo>/<sha>/<path>), else gives up with None. It never
raises: a file it can't read becomes "no evidence" for the caller, never an error.

Paths come from analysis records, cards and model-written citations, so they are checked before
anything is read: repo-relative, no `..`, no backslashes, and the file the clone resolves them
to (symlinks followed) must lie inside the clone. Both sources cap a file at 512 KB, so a file
reads the same whether the clone is still there or not.

Raw files at a sha never change, so they are cached (by signature and path, bounded in bytes);
so is a definite miss (404, too large, binary). A timeout or an error status is not cached.
Lines follow the pipeline's own reading (universal newlines), so line n here is line n in the
analysis's symbols and in the call traces.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import posixpath
import re
import threading
import weakref
from typing import Any, Protocol
from urllib.parse import quote, urljoin, urlsplit

import httpx
from cachetools import TTLCache

from rune.utils import run_sync

logger = logging.getLogger(__name__)

MAX_FILE_BYTES = 512 * 1024
RAW_TIMEOUT_S = 10.0  # the whole fetch, redirects and body included
RAW_HOST = "raw.githubusercontent.com"
_RAW_CACHE_BYTES = 16 * 1024 * 1024  # estimated memory of the cached lines
_RAW_CACHE_TTL_S = 30 * 60
_MAX_REDIRECTS = 3
_MAX_PATH_CHARS = 1024

_DRIVE = re.compile(r"^[A-Za-z]:")
_NAME = re.compile(r"^[A-Za-z0-9_.-]{1,100}$")  # GitHub owner and repository names
_SHA = re.compile(r"^[0-9a-fA-F]{7,64}$")  # not "unknown-<mtime>", the cloner's fallback
_REDIRECTS = (301, 302, 303, 307, 308)

Lines = tuple[str, ...]


class ClonePaths(Protocol):
    """Where an analysis's clone is on disk, if it still is (AnalysisCache has this)."""

    def get_session_path(self, repo_id: str) -> str | None: ...


# ── Paths ──


def clean_path(path: object) -> str | None:
    """A repo-relative POSIX path, normalized ("./a//b" → "a/b"), or None when it could leave the repo."""
    if not isinstance(path, str) or not path or len(path) > _MAX_PATH_CHARS:
        return None
    if "\\" in path or path.startswith("/") or _DRIVE.match(path) or any(ord(ch) < 32 for ch in path):
        return None
    if ".." in path.split("/"):
        return None
    norm = posixpath.normpath(path)
    if norm in (".", "") or norm.startswith("/"):
        return None
    return norm


def on_github(record: dict[str, Any]) -> bool:
    """False when the record's `github_url` names another host. Records from before it was saved count as GitHub."""
    url = record.get("github_url")
    if not isinstance(url, str) or not url:
        return True
    try:
        return (urlsplit(url).hostname or "").lower() in ("github.com", "www.github.com")
    except ValueError:
        return False


def repo_coordinates(record: dict[str, Any]) -> tuple[str, str, str] | None:
    """(owner, repo, sha) of a GitHub repository at the analyzed commit, or None when it isn't one.

    From the record's signature ("owner/repo@sha"); owner and repo fall back to the record's own
    fields.
    """
    if not on_github(record):
        return None
    signature = record.get("repo_signature")
    prefix, _, sha = signature.rpartition("@") if isinstance(signature, str) else ("", "", "")
    owner, _, repo = prefix.partition("/")
    if not (_NAME.match(owner) and _NAME.match(repo)):
        owner, repo = str(record.get("owner") or ""), str(record.get("repo_name") or "")
    names_ok = _NAME.match(owner) and _NAME.match(repo) and not {owner, repo} & {".", ".."}
    if not (names_ok and _SHA.match(sha)):
        return None
    return owner, repo, sha


# ── Reading ──


async def read_lines(
    record: dict[str, Any] | None,
    repo_id: str,
    path: str,
    *,
    cache: ClonePaths | None,
    client: httpx.AsyncClient | None = None,
) -> list[str] | None:
    """The file's lines at the analyzed commit (line n is item n - 1), or None. Never raises.

    The clone first (`cache.get_session_path(repo_id)`), then GitHub raw at the commit sha.
    `client` is for tests; by default each event loop shares one client.
    For the grader: `functools.partial(read_lines, record, repo_id, cache=cache)`.
    """
    try:
        rel = clean_path(path)
        if rel is None:
            return None
        clone = cache.get_session_path(repo_id) if cache is not None else None
        if clone:
            settled, lines = await run_sync(_read_clone, clone, rel)
            if settled:
                return lines
        return await _read_raw(record or {}, rel, client)
    except Exception as e:
        logger.warning(f"Reading {path!r} of {repo_id} failed: {e}")
        return None


def _read_clone(clone: str, rel: str) -> tuple[bool, list[str] | None]:
    """(settled, lines). Not settled: the clone doesn't have the file, so GitHub is asked."""
    try:
        root = os.path.realpath(clone)
        full = os.path.realpath(os.path.join(root, *rel.split("/")))
        if os.path.commonpath([os.path.normcase(full), os.path.normcase(root)]) != os.path.normcase(root):
            return True, None  # a symlink out of the clone: not read here, not fetched either
        if not os.path.isfile(full):
            return False, None
        if os.path.getsize(full) > MAX_FILE_BYTES:
            return True, None
        with open(full, "rb") as f:
            data = f.read(MAX_FILE_BYTES + 1)
    except (OSError, ValueError):
        return False, None
    if len(data) > MAX_FILE_BYTES:
        return True, None
    return True, _to_lines(data)


def _to_lines(data: bytes) -> list[str] | None:
    """Text lines as the pipeline reads them (UTF-8, universal newlines); None for a binary file."""
    if b"\x00" in data:
        return None
    text = data.decode("utf-8-sig", errors="replace").replace("\r\n", "\n").replace("\r", "\n")
    lines = text.split("\n")
    if lines[-1] == "":
        lines.pop()
    return lines


async def _read_raw(record: dict[str, Any], rel: str, client: httpx.AsyncClient | None) -> list[str] | None:
    coordinates = repo_coordinates(record)
    if coordinates is None:
        return None
    owner, repo, sha = coordinates
    key = (f"{owner}/{repo}@{sha}", rel)
    with _raw_lock:
        hit = _raw_cache.get(key, _NOT_CACHED)
    if hit is not _NOT_CACHED:
        return list(hit) if hit is not None else None
    url = f"https://{RAW_HOST}/{owner}/{repo}/{sha}/{quote(rel)}"
    try:
        settled, lines = await _fetch(client or _shared_client(), url)
    except Exception as e:  # timeout, connection error: worth another try later, so not cached
        logger.info(f"Fetching {rel} of {owner}/{repo}@{sha[:12]} from GitHub failed: {type(e).__name__}")
        return None
    if settled:
        _remember(key, tuple(lines) if lines is not None else None)
    return lines


async def _fetch(client: httpx.AsyncClient, url: str) -> tuple[bool, list[str] | None]:
    """(settled, lines). Not settled: an answer that may change (rate limit, server error)."""
    async with asyncio.timeout(RAW_TIMEOUT_S):
        for _ in range(_MAX_REDIRECTS + 1):
            async with client.stream("GET", url) as response:
                if response.status_code in _REDIRECTS:  # a renamed repo; only within the raw host
                    target = urljoin(url, response.headers.get("location", ""))
                    parts = urlsplit(target)
                    if parts.scheme != "https" or parts.hostname != RAW_HOST:
                        return True, None
                    url = target
                    continue
                if response.status_code == 404:
                    return True, None
                if response.status_code != 200:
                    return False, None
                declared = response.headers.get("content-length", "")
                if declared.isdigit() and int(declared) > MAX_FILE_BYTES:
                    return True, None
                body = bytearray()
                async for chunk in response.aiter_bytes():
                    body += chunk
                    if len(body) > MAX_FILE_BYTES:
                        return True, None
                return True, _to_lines(bytes(body))
    return True, None  # redirected too many times


# ── The raw cache and the shared client ──


def _lines_size(lines: Lines | None) -> int:
    """Rough memory of cached lines: a str's header is ~57 bytes, plus one byte per ASCII char."""
    return 64 + sum(len(line) + 57 for line in lines) if lines else 64


_NOT_CACHED = object()
_raw_cache: TTLCache = TTLCache(maxsize=_RAW_CACHE_BYTES, ttl=_RAW_CACHE_TTL_S, getsizeof=_lines_size)
_raw_lock = threading.Lock()


def _remember(key: tuple[str, str], lines: Lines | None) -> None:
    with _raw_lock, contextlib.suppress(ValueError):  # ValueError: larger than the whole cache
        _raw_cache[key] = lines


# A client's connections belong to the event loop that opened them, so each loop gets its own
# (the app has one; tests and a job running its own loop in a thread get theirs).
_clients: weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, httpx.AsyncClient] = weakref.WeakKeyDictionary()
_clients_lock = threading.Lock()


def _shared_client() -> httpx.AsyncClient:
    loop = asyncio.get_running_loop()
    with _clients_lock:
        client = _clients.get(loop)
        if client is None or client.is_closed:
            client = _clients[loop] = httpx.AsyncClient(
                timeout=httpx.Timeout(RAW_TIMEOUT_S),
                follow_redirects=False,  # followed by hand, and only within the raw host
                limits=httpx.Limits(max_connections=16, max_keepalive_connections=8),
            )
    return client


async def close_client() -> None:
    """Close the running loop's shared client. Call once on app shutdown (main.py's lifespan)."""
    with _clients_lock:
        client = _clients.pop(asyncio.get_running_loop(), None)
    if client is not None:
        await client.aclose()
