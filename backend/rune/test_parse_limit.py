"""One crafted 60 KB file used to hold tree-sitter, and with it every request on the server, for 48 seconds."""

import time

import pytest

from rune import parse_limit
from rune.analyzer import _JS_TS_QUERY_STR, JS_LANGUAGE
from rune.parse_limit import MAX_SLOW_FILES, one_repo, read_tree

CRAFTED = b'"' * 60_000
ORDINARY = b'import x from "./a";'


@pytest.fixture(autouse=True)
def short_limit(monkeypatch):
    monkeypatch.setattr(parse_limit, "_BASE_S", 0.05)
    monkeypatch.setattr(parse_limit, "_PER_BYTE_S", 0)


def _imported(source: bytes) -> list[bytes | None] | None:
    """The paths the file imports, or None when it was given up."""
    read = read_tree(JS_LANGUAGE, _JS_TS_QUERY_STR, source)
    return None if read is None else [node.text for node in read[1].get("path", [])]


def test_a_crafted_file_is_given_up_and_the_next_file_is_read_whole():
    started = time.perf_counter()

    assert _imported(CRAFTED) is None

    assert time.perf_counter() - started < 5
    assert _imported(ORDINARY) == [b"./a"]


def test_a_repo_of_crafted_files_is_given_up_after_a_few_and_the_next_repo_is_not():
    @one_repo()
    def read_repo(*files: bytes) -> list[list[bytes | None] | None]:
        return [_imported(source) for source in files]

    assert read_repo(*[CRAFTED] * MAX_SLOW_FILES, ORDINARY)[-1] is None
    assert read_repo(CRAFTED, ORDINARY) == [None, [b"./a"]]
