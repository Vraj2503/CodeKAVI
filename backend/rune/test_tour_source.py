"""The Tour's line reader: the clone, then GitHub raw at the commit sha, then None. No network here."""

import os

import httpx
import pytest

from rune.tour import source
from rune.tour.source import MAX_FILE_BYTES, clean_path, close_client, read_lines, repo_coordinates

SHA = "0123456789abcdef0123456789abcdef01234567"
REPO = "aaaaaaaaaaaa"
RECORD = {"repo_signature": f"octo/demo@{SHA}", "owner": "octo", "repo_name": "demo"}
RAW = f"https://raw.githubusercontent.com/octo/demo/{SHA}"


class FakeCache:
    def __init__(self, clone=None):
        self.clone = clone

    def get_session_path(self, repo_id):
        assert repo_id == REPO
        return self.clone


class Raw:
    """A MockTransport handler: serves `files` by URL path below RAW, records every URL asked for."""

    def __init__(self, files=None, status=200, error=None, headers=None):
        self.files = files or {}
        self.status = status
        self.error = error
        self.headers = headers or {}
        self.urls: list[str] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.urls.append(str(request.url))
        if self.error is not None:
            raise self.error
        if self.status != 200:
            return httpx.Response(self.status, headers=self.headers)
        body = self.files.get(str(request.url).removeprefix(RAW + "/"))
        if body is None:
            return httpx.Response(404, text="404: Not Found")
        return httpx.Response(200, content=body, headers=self.headers)

    def client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(transport=httpx.MockTransport(self), follow_redirects=False)


@pytest.fixture(autouse=True)
def _empty_raw_cache():
    source._raw_cache.clear()
    yield
    source._raw_cache.clear()


def _clone(tmp_path, files: dict[str, bytes]) -> str:
    root = tmp_path / f"demo_{REPO}"
    for rel, body in files.items():
        (root / rel).parent.mkdir(parents=True, exist_ok=True)
        (root / rel).write_bytes(body)
    root.mkdir(exist_ok=True)
    return str(root)


# ── Paths ──


@pytest.mark.parametrize(
    "bad",
    [
        "../secrets.txt",
        "src/../../secrets.txt",
        "src/../app.py",
        "/etc/passwd",
        "C:/Windows/win.ini",
        "backend\\.env",
        "",
        ".",
        "a\x00b.py",
        "a\nb.py",
        "x" * 2000,
        None,
        42,
    ],
)
def test_a_path_that_could_leave_the_repo_is_refused(bad):
    assert clean_path(bad) is None


def test_a_benign_path_is_normalized():
    assert clean_path("./src//app/./main.py") == "src/app/main.py"
    assert clean_path("src/app/") == "src/app"
    assert clean_path("backend/rune/auth.py") == "backend/rune/auth.py"


@pytest.mark.asyncio
async def test_a_refused_path_reads_nothing_anywhere(tmp_path):
    clone = _clone(tmp_path, {"app.py": b"print(1)\n"})
    (tmp_path / "secrets.txt").write_text("hunter2", encoding="utf-8")
    raw = Raw({"../secrets.txt": b"hunter2"})

    for bad in ["../secrets.txt", f"{tmp_path}/secrets.txt", "..\\secrets.txt"]:
        assert await read_lines(RECORD, REPO, bad, cache=FakeCache(clone), client=raw.client()) is None
    assert raw.urls == []


# ── The clone ──


@pytest.mark.asyncio
async def test_the_clone_is_read_first_with_the_pipelines_line_numbers(tmp_path):
    clone = _clone(tmp_path, {"src/app.py": b"\xef\xbb\xbfone\r\ntwo\rthree\n\x0cfour \xff\n"})
    raw = Raw()

    lines = await read_lines(RECORD, REPO, "./src/app.py", cache=FakeCache(clone), client=raw.client())

    # BOM dropped; \r\n and \r end lines, a form feed doesn't; a bad byte is replaced, not fatal.
    assert lines == ["one", "two", "three", "\x0cfour \ufffd"]
    assert raw.urls == []


@pytest.mark.asyncio
async def test_an_empty_file_has_no_lines(tmp_path):
    clone = _clone(tmp_path, {"empty.py": b""})
    assert await read_lines(RECORD, REPO, "empty.py", cache=FakeCache(clone), client=Raw().client()) == []


@pytest.mark.asyncio
async def test_a_symlink_out_of_the_clone_is_neither_read_nor_fetched(tmp_path):
    clone = _clone(tmp_path, {"app.py": b"x = 1\n"})
    outside = tmp_path / "outside.txt"
    outside.write_text("secret\n", encoding="utf-8")
    try:
        os.symlink(outside, os.path.join(clone, "link.py"))
    except (OSError, NotImplementedError):
        pytest.skip("this system can't create symlinks")
    raw = Raw({"link.py": b"../outside.txt"})

    assert await read_lines(RECORD, REPO, "link.py", cache=FakeCache(clone), client=raw.client()) is None
    assert raw.urls == []


@pytest.mark.asyncio
async def test_a_clone_file_over_512_kb_is_none_and_not_fetched(tmp_path):
    clone = _clone(tmp_path, {"big.py": b"x = 1\n" * (MAX_FILE_BYTES // 6 + 10)})
    raw = Raw({"big.py": b"x = 1\n"})

    assert await read_lines(RECORD, REPO, "big.py", cache=FakeCache(clone), client=raw.client()) is None
    assert raw.urls == []


@pytest.mark.asyncio
async def test_a_binary_file_is_none(tmp_path):
    clone = _clone(tmp_path, {"logo.png": b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"})
    assert await read_lines(RECORD, REPO, "logo.png", cache=FakeCache(clone), client=Raw().client()) is None


# ── GitHub raw ──


@pytest.mark.asyncio
async def test_a_file_the_clone_lacks_is_fetched_from_github_at_the_commit(tmp_path):
    clone = _clone(tmp_path, {"app.py": b"x = 1\n"})
    raw = Raw({"src/b.py": b"def b():\n    return 2\n"})

    lines = await read_lines(RECORD, REPO, "src/b.py", cache=FakeCache(clone), client=raw.client())

    assert lines == ["def b():", "    return 2"]
    assert raw.urls == [f"{RAW}/src/b.py"]


@pytest.mark.asyncio
async def test_without_a_clone_github_answers_once_and_is_cached():
    raw = Raw({"src/a.py": b"a = 1\nb = 2\n"})
    client = raw.client()

    first = await read_lines(RECORD, REPO, "src/a.py", cache=FakeCache(None), client=client)
    assert first is not None
    first.append("changed by the caller")
    second = await read_lines(RECORD, REPO, "src/a.py", cache=None, client=client)

    assert second == ["a = 1", "b = 2"]
    assert raw.urls == [f"{RAW}/src/a.py"]


@pytest.mark.asyncio
async def test_a_404_is_none_and_cached():
    raw = Raw()
    client = raw.client()

    assert await read_lines(RECORD, REPO, "gone.py", cache=None, client=client) is None
    assert await read_lines(RECORD, REPO, "gone.py", cache=None, client=client) is None
    assert len(raw.urls) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "raw",
    [Raw(error=httpx.ConnectTimeout("timed out")), Raw(error=httpx.ConnectError("refused")), Raw(status=503)],
    ids=["timeout", "connection error", "server error"],
)
async def test_a_failure_that_may_pass_is_none_and_not_cached(raw):
    client = raw.client()

    assert await read_lines(RECORD, REPO, "src/a.py", cache=None, client=client) is None
    assert await read_lines(RECORD, REPO, "src/a.py", cache=None, client=client) is None
    assert len(raw.urls) == 2  # asked again


@pytest.mark.asyncio
async def test_a_raw_file_over_512_kb_is_none():
    declared = Raw({"big.py": b"x" * (MAX_FILE_BYTES + 1)})
    assert await read_lines(RECORD, REPO, "big.py", cache=None, client=declared.client()) is None

    async def chunks():  # no Content-Length: the cap is checked while reading
        for _ in range(70):
            yield b"y" * 8192

    def handler(request):
        return httpx.Response(200, content=chunks())

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    assert await read_lines(RECORD, REPO, "streamed.py", cache=None, client=client) is None


@pytest.mark.asyncio
async def test_a_path_is_quoted_into_the_url():
    raw = Raw({"docs/a%20b%23c.md": b"# Title\n"})

    assert await read_lines(RECORD, REPO, "docs/a b#c.md", cache=None, client=raw.client()) == ["# Title"]
    assert raw.urls == [f"{RAW}/docs/a%20b%23c.md"]


@pytest.mark.asyncio
async def test_redirects_are_followed_only_within_the_raw_host():
    def handler(request):
        url = str(request.url)
        if url.endswith("/old.py"):
            return httpx.Response(301, headers={"location": f"{RAW}/new.py"})
        if url.endswith("/new.py"):
            return httpx.Response(200, content=b"moved = True\n")
        return httpx.Response(302, headers={"location": "https://evil.example.com/steal"})

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    assert await read_lines(RECORD, REPO, "old.py", cache=None, client=client) == ["moved = True"]
    assert await read_lines(RECORD, REPO, "away.py", cache=None, client=client) is None


@pytest.mark.asyncio
async def test_a_record_without_a_real_sha_never_reaches_github():
    raw = Raw({"a.py": b"a\n"})
    for record in [
        {"repo_signature": "octo/demo@unknown-1700000000", "owner": "octo", "repo_name": "demo"},
        {"owner": "octo", "repo_name": "demo"},
        {},
    ]:
        assert await read_lines(record, REPO, "a.py", cache=None, client=raw.client()) is None
    assert await read_lines(None, REPO, "a.py", cache=None, client=raw.client()) is None
    assert raw.urls == []


@pytest.mark.asyncio
async def test_the_reader_never_raises():
    class BrokenCache:
        def get_session_path(self, repo_id):
            raise RuntimeError("cache exploded")

    raw = Raw(error=RuntimeError("transport exploded"))
    assert await read_lines(RECORD, REPO, "a.py", cache=BrokenCache(), client=raw.client()) is None
    assert await read_lines(RECORD, REPO, "a.py", cache=None, client=raw.client()) is None


# ── Where a repo lives ──


def test_owner_repo_and_sha_come_from_the_signature():
    assert repo_coordinates(RECORD) == ("octo", "demo", SHA)
    assert repo_coordinates({"repo_signature": f"some-org/my.repo_v2@{SHA[:12]}"}) == (
        "some-org",
        "my.repo_v2",
        SHA[:12],
    )


def test_owner_and_repo_fall_back_to_the_records_fields():
    record = {"repo_signature": f"@{SHA}", "owner": "octo", "repo_name": "demo"}
    assert repo_coordinates(record) == ("octo", "demo", SHA)


@pytest.mark.parametrize(
    "record",
    [
        {"repo_signature": f"group/sub/project@{SHA}", "owner": "group/sub", "repo_name": "project"},  # GitLab
        {**RECORD, "github_url": "https://gitlab.com/octo/demo"},
        {**RECORD, "github_url": "https://bitbucket.org/octo/demo"},
        {"repo_signature": f"../demo@{SHA}", "owner": "..", "repo_name": "demo"},
        {"repo_signature": f"octo/demo@{SHA}?x=1", "owner": "octo", "repo_name": "demo"},
    ],
)
def test_a_repo_github_doesnt_serve_has_no_coordinates(record):
    assert repo_coordinates(record) is None


def test_a_github_url_on_github_keeps_its_coordinates():
    assert repo_coordinates({**RECORD, "github_url": "https://github.com/octo/demo"}) == ("octo", "demo", SHA)


# ── The shared client ──


@pytest.mark.asyncio
async def test_each_event_loop_shares_one_client_until_shutdown():
    first = source._shared_client()
    assert source._shared_client() is first

    await close_client()

    assert first.is_closed
    second = source._shared_client()
    assert second is not first
    await close_client()
