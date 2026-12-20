"""Regression checks for the call artifact and its analysis entry point."""

from pathlib import Path

import pytest

from rune.analyzer import analyze_dependencies
from rune.cache import AnalysisCache
from rune.classifier import classify_files
from rune.fingerprint import ChangeClassification
from rune.routes.analyze import _run_pipeline
from rune.tour.calls import build_calls
from rune.traverser import traverse_repo


@pytest.mark.asyncio
async def test_analysis_saves_a_call_street_with_source_lines(tmp_path, monkeypatch):
    source = (
        "from fastapi import FastAPI\n"
        "from helper import read\n\n"
        "app = FastAPI()\n\n"
        '@app.get("/items")\n'
        "def items():\n"
        "    return read()\n"
    )
    (tmp_path / "app.py").write_text(source, encoding="utf-8")
    (tmp_path / "helper.py").write_text("def read():\n    return ['item']\n", encoding="utf-8")
    repo = traverse_repo(str(tmp_path))
    cache = AnalysisCache()
    cache._redis_available = cache._supabase_available = False
    monkeypatch.setattr("rune.fingerprint.save_fingerprints", lambda *_: None)
    clone = {"clone_path": str(tmp_path), "commit_sha": "abc123"}
    async for _ in _run_pipeline("repo", clone, repo, {}, {}, ChangeClassification.FULL_UPDATE, cache, "user"):
        pass

    calls = cache.tour.get("repo", "calls")
    assert calls and calls["v"] == 1 and calls["sha"] == "abc123"
    files = {file["p"]: file for file in calls["files"]}
    assert files["app.py"]["n"] == 9
    route = calls["routes"][0]
    assert route["r"] == "GET /items"
    child = route["tree"]["k"][0]
    assert child["l"] == [8]
    assert calls["syms"][child["s"]]["n"] == "read"


def test_callers_of_ensure_repo_loaded_reach_the_expected_endpoints():
    # Keep the acceptance check on the app's source, irrespective of local clones.
    root = Path(__file__).resolve().parents[1]
    repo = traverse_repo(str(root / "rune"))
    files = [file.model_copy(update={"path": f"rune/{file.path}"}) for file in repo.files]
    deps = analyze_dependencies(str(root), files)
    symbols: dict[str, list[dict]] = {}
    lines: dict[str, int] = {}
    profiles = classify_files(str(root), files, deps, symbols_out=symbols, lines_out=lines)
    calls = build_calls(symbols, deps.adjacency, lines, sha=None, tests={p.path for p in profiles if p.role == "test"})
    symbol = next(
        i
        for i, s in enumerate(calls["syms"])
        if s["n"] == "ensure_repo_loaded" and calls["files"][s["f"]]["p"] == "rune/session.py"
    )

    parents: dict[int, list[int]] = {}
    for caller, callee, *_ in calls["calls"]:
        parents.setdefault(callee, []).append(caller)
    reached: set[int] = set()
    todo = [symbol]
    while todo:
        here = todo.pop()
        if here not in reached:
            reached.add(here)
            todo.extend(parents.get(here, []))

    # The prototype's 24, minus the five retired routes, plus seven Tour routes.
    assert {r["r"] for r in calls["routes"] if r["h"] in reached} == {
        "GET /graph/semantic/{repo_id}",
        "GET /graph/{repo_id}",
        "GET /restore/{repo_id}",
        "GET /tour/{repo_id}",
        "GET /tour/{repo_id}/calls",
        "GET /tour/{repo_id}/recall",
        "GET /visualize/architecture/{repo_id}",
        "GET /visualize/complexity/{repo_id}",
        "GET /visualize/dependencies/{repo_id}",
        "GET /visualize/knowledge/{repo_id}",
        "GET /visualize/nn/{repo_id}",
        "GET /visualize/radar/{repo_id}",
        "POST /analyze",
        "POST /analyze/stream",
        "POST /chat/{repo_id}",
        "POST /explain/file/{repo_id}",
        "POST /explain/visualization/{viz_type}",
        "POST /explain/{repo_id}",
        "POST /explain/{repo_id}/stream",
        "POST /tour/{repo_id}/ask",
        "POST /tour/{repo_id}/grade",
        "POST /tour/{repo_id}/text",
        "POST /visualize/architecture/{repo_id}",
        "POST /visualize/knowledge/{repo_id}",
        "POST /visualize/mindmap/{repo_id}",
        "PUT /tour/{repo_id}/recall",
    }


def test_street_classifies_calls_before_inside_and_after_a_request(tmp_path):
    app = """from fastapi import APIRouter, Depends
from functools import partial
from threading import Thread
from helpers import Item, auth, bind, notify, persist, recover, remote

router = APIRouter()

def local():
    return 1

def through():
    return remote()

def stream_events():
    return remote()

@router.get("/sample", dependencies=[Depends(auth)])
def sample():
    local()
    Item()
    through()
    with_keepalive(stream_events)
    Thread(target=notify)
    partial(bind)
    tasks.add_task(persist)
    client.method_only()
    logger.info("sample")
    with_keepalive(foreign)
    try:
        remote()
        remote()
    except ValueError:
        recover()
    return remote()
"""
    helpers = """from library import finalize

class Item:
    def method_only(self):
        return None

def auth():
    return True

def notify():
    return None

def bind():
    return None

def persist():
    return None

def recover():
    return None

def remote():
    return finalize()
"""
    for path, source in {
        "app.py": app,
        "helpers.py": helpers,
        "library.py": "def finalize():\n    return 1\n",
        "foreign.py": "def foreign():\n    return 1\n",
        "test_app.py": "from helpers import remote\n\ndef test_sample():\n    remote()\n",
    }.items():
        (tmp_path / path).write_text(source, encoding="utf-8")
    files = traverse_repo(str(tmp_path)).files
    deps = analyze_dependencies(str(tmp_path), files)
    symbols: dict[str, list[dict]] = {}
    lines: dict[str, int] = {}
    classify_files(str(tmp_path), files, deps, symbols_out=symbols, lines_out=lines)
    calls = build_calls(symbols, deps.adjacency, lines, sha=None)
    route = calls["routes"][0]
    root = route["tree"]
    names = {i: symbol["n"] for i, symbol in enumerate(calls["syms"])}
    positions = app.splitlines()

    assert [names[entry["s"]] for entry in route["before"]] == ["auth"]
    assert [names[entry["s"]] for entry in root["i"]] == ["local"]
    assert [names[entry["s"]] for entry in root["m"]] == ["Item"]
    assert [names[entry["s"]] for entry in route["after"]] == ["persist"]
    assert calls["gaps"][str(root["s"])] == ["method_only"]
    assert not any(file["p"] == "test_app.py" for file in calls["files"])
    assert "foreign" not in names.values()

    # Same-file functions that reach another file stay visible in the street.
    children = {names[entry["s"]]: entry for entry in root["k"]}
    assert names[children["through"]["k"][0]["s"]] == "remote"
    assert children["stream_events"]["v"] == "with_keepalive"
    assert children["remote"]["rep"]
    assert children["remote"]["l"] == [
        i for i, source in enumerate(positions, 1) if source == "        remote()" or i == len(positions)
    ]
    assert children["recover"]["t"] == "error"
    assert children["notify"]["t"] == "thread"
    assert children["bind"]["t"] == "later"
