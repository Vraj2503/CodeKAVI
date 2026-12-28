"""
parse_limit.py — a time limit for tree-sitter, so one crafted file can't freeze the server.

tree-sitter holds Python's global lock while it works: until it returns, nothing else in this
process runs, other users' requests included. Its worst case grows with the square of the file
size, and a 60 KB file of quote characters took 48 seconds.

shortcut: parsing still shares the server's process, so a crafted repo can make it sluggish for up
to about a minute; parse in a separate process if that gets abused.
"""

import logging
import threading
import time
from collections.abc import Iterator
from contextlib import contextmanager

from tree_sitter import Language, Node, Parser, Query

logger = logging.getLogger(__name__)

# Time for one parse, or one query over its tree. The slowest of 583 real files (40-512 KB)
# needed 15% of this on a laptop, so a slower server still reads them all.
_BASE_S = 0.5
_PER_BYTE_S = 2e-6

#: Files over the limit before a step stops reading the rest of that repo. 2,000 of them, the most
#: a repo may have, would otherwise add up to more than an hour.
MAX_SLOW_FILES = 5

_this_thread = threading.local()


@contextmanager
def one_repo() -> Iterator[None]:
    """Decorates each function that reads a whole repo, so slow files are counted per repo."""
    outer = getattr(_this_thread, "slow_files", None)
    _this_thread.slow_files = 0
    try:
        yield
    finally:
        _this_thread.slow_files = outer


def _parser_and_query(language: Language, query_source: str) -> tuple[Parser, Query]:
    """This thread's pair for a grammar, built once. Both hold state while they work, so threads can't share them."""
    pairs = _this_thread.__dict__.setdefault("pairs", {})
    key = (language, query_source)
    if key not in pairs:
        pairs[key] = (Parser(language), language.query(query_source))
    return pairs[key]


def read_tree(language: Language, query_source: str, source: bytes) -> tuple[Node, dict[str, list[Node]]] | None:
    """The file's root node and the query's captures by name, or None when it takes too long to read."""
    slow_files = getattr(_this_thread, "slow_files", None)  # None: one file, read outside a whole-repo step
    if slow_files is not None and slow_files >= MAX_SLOW_FILES:
        return None

    parser, query = _parser_and_query(language, query_source)
    limit_s = _BASE_S + _PER_BYTE_S * len(source)
    parser.timeout_micros = query_micros = int(limit_s * 1_000_000)
    query.set_timeout_micros(query_micros)
    try:
        root = parser.parse(source).root_node
        started = time.perf_counter()
        captures = query.captures(root)
        if time.perf_counter() - started < limit_s:  # a query over its limit stops early, without an error
            return root, captures
    except ValueError:
        parser.reset()  # otherwise this parser resumes the abandoned file inside the next one

    logger.warning("Skipped a file of %d bytes: tree-sitter needed more than %.1f s for it", len(source), limit_s)
    if slow_files is not None:
        _this_thread.slow_files = slow_files + 1
    return None
