"""The tour's prose pass (rune/tour/text.py): parsing, citation checks and provider fallback."""

from __future__ import annotations

import asyncio
import json

import pytest

from rune.exceptions import RateLimitError
from rune.test_tour_model import BILLING, MODELS, ROUTES, SVCS, UTILS, _facts, _record
from rune.tour import text as text_mod
from rune.tour.model import build_model
from rune.tour.text import (
    TextError,
    complete_json,
    design_questions,
    parse_grouping,
    parse_stop,
    pending,
    usable,
    write_text,
)

EXCERPT = {"file": ROUTES, "start": 10, "end": 19, "lines": [f"line {n}" for n in range(10, 20)]}


class FakeProvider:
    """Answers generate_with_usage from a queue of strings or exceptions."""

    def __init__(self, name: str, answers: list):
        self.name = name
        self.model_name = f"{name}-model"
        self.answers = list(answers)
        self.calls: list[tuple[str, str]] = []
        self.options: list[dict] = []

    async def generate_with_usage(self, system, user, **kw):
        self.calls.append((system, user))
        self.options.append(kw)
        answer = self.answers.pop(0) if self.answers else "{}"
        if isinstance(answer, Exception):
            raise answer
        return answer, {"total_tokens": 100}


def _providers(monkeypatch, groq: FakeProvider, gemini: FakeProvider) -> None:
    monkeypatch.setattr(text_mod, "get_provider", lambda name: groq if name == "groq" else gemini)


def test_grouping_keeps_known_files_once_and_needs_three_stages():
    allowed = [ROUTES, BILLING, MODELS, UTILS, *SVCS]
    data = {
        "stages": [
            {"id": "API", "label": "API", "kind": "entry", "files": [ROUTES, "nope.py"]},
            {"id": "billing", "label": "Billing", "kind": "process", "files": [BILLING, ROUTES, *SVCS]},
            {"id": "data", "label": "Data", "kind": "store", "files": [MODELS]},
            {"id": "empty", "label": "Empty", "kind": "process", "files": ["nope.py"]},
        ]
    }
    grouping = parse_grouping(data, allowed)
    assert grouping is not None
    assert list(grouping) == ["api", "billing", "data"]
    assert grouping["api"]["files"] == [ROUTES]
    assert ROUTES not in grouping["billing"]["files"]
    assert parse_grouping({"stages": data["stages"][:2]}, allowed) is None


def test_stop_drops_citations_outside_the_excerpts_and_strips_markup():
    data = {
        "label": "Items <b>API</b>",
        "lede": "Serves `items`.",
        "how": [
            {"text": "Lists them.", "cite": {"file": ROUTES, "line": 12, "end": 30}},
            {"text": "Elsewhere.", "cite": {"file": "other.py", "line": 12}},
            {"text": "Too far.", "cite": {"file": ROUTES, "line": 40}},
        ],
        "code": {"file": ROUTES, "start": 11, "end": 60, "hl": [12, 99, "x"]},
        "why": "Because.",
        "why_cite": {"file": ROUTES, "line": 19},
        "why_q": "Why list?",
        "question": {"text": "What if?", "hint": "Look at line 12."},
        "recall": [{"text": "A fact.", "cite": {"file": ROUTES, "line": 9}}],
    }
    stop = parse_stop(data, [EXCERPT])
    assert stop["label"] == "Items API"
    assert stop["how"][0]["cite"] == {"file": ROUTES, "line": 12, "end": 19}
    assert stop["how"][1]["cite"] is None and stop["how"][2]["cite"] is None
    assert stop["code"]["start"] == 11 and stop["code"]["lines"] == [f"line {n}" for n in range(11, 20)]
    assert stop["code"]["hl"] == [12] and stop["code"]["lang"] == "py"
    assert stop["whyCite"] == {"file": ROUTES, "line": 19}
    assert stop["recall"][0]["cite"] is None
    assert stop["question"] == {"text": "What if?", "hint": "Look at line 12."}


def test_a_reply_of_the_wrong_shape_parses_to_what_fits():
    data = {"how": {"a": 1}, "recall": 7, "code": {"file": ROUTES, "start": 11, "hl": 12}, "question": "x"}
    stop = parse_stop(data, [EXCERPT])
    assert stop["how"] == [] and stop["recall"] == [] and stop["question"] is None
    assert stop["code"]["start"] == 11 and stop["code"]["hl"] == []
    assert parse_grouping({"stages": {"api": {"files": [ROUTES]}}}, [ROUTES]) is None
    assert parse_grouping({"stages": [{"id": "api", "files": 3}]}, [ROUTES]) is None


def test_clip_keeps_generics_and_drops_tags():
    text = "Returns `List<T>` and `Promise<void>` from <code>load</code>, <b>fast</b>."
    assert text_mod._clip(text, 200) == "Returns `List<T>` and `Promise<void>` from load, fast."


def test_stop_without_excerpts_has_no_code():
    stop = parse_stop({"lede": "x", "code": {"file": ROUTES, "start": 1}}, [])
    assert stop["code"] is None and stop["how"] == []


def test_complete_json_falls_back_to_gemini_on_a_rate_limit(monkeypatch):
    groq = FakeProvider("groq", [RateLimitError("slow down")])
    gemini = FakeProvider("gemini", ['{"ok": 1}'])
    _providers(monkeypatch, groq, gemini)
    data, meta = asyncio.run(complete_json("s", "u", max_tokens=10, user_id="u1"))
    assert data == {"ok": 1} and meta["provider"] == "gemini" and meta["tokens"] == 100
    # One try, no backoff sleeps: Gemini takes over at once.
    assert groq.options[0]["retry_rate_limit"] is False and groq.options[0]["reasoning_effort"] == "low"


def test_complete_json_retries_invalid_json_then_falls_back(monkeypatch):
    groq = FakeProvider("groq", ["not json", "still not"])
    gemini = FakeProvider("gemini", ['```json\n{"ok": 2}\n```'])
    _providers(monkeypatch, groq, gemini)
    data, meta = asyncio.run(complete_json("s", "u", max_tokens=10, user_id=None))
    assert data == {"ok": 2} and len(groq.calls) == 2 and meta["provider"] == "gemini"


def test_complete_json_raises_when_nobody_answers(monkeypatch):
    _providers(monkeypatch, FakeProvider("groq", [RateLimitError("x")]), FakeProvider("gemini", [RateLimitError("y")]))
    with pytest.raises(TextError):
        asyncio.run(complete_json("s", "u", max_tokens=10, user_id=None))


def _stop_answer(file: str, line: int) -> str:
    return json.dumps(
        {
            "label": "Stage",
            "lede": "Does things.",
            "how": [{"text": "Step one.", "cite": {"file": file, "line": line}}],
            "code": {"file": file, "start": line, "end": line + 3, "hl": [line]},
            "why": "A choice.",
            "why_cite": {"file": file, "line": line},
            "why_q": "Why this choice?",
            "question": {"text": "Design?", "hint": "Here."},
            "recall": [{"text": "Fact.", "cite": {"file": file, "line": line}}],
        }
    )


def test_write_text_groups_then_writes_every_stop(monkeypatch):
    record, facts = _record(), _facts()
    grouping = {
        "stages": [
            {"id": "api", "label": "API", "kind": "entry", "files": [ROUTES]},
            {"id": "billing", "label": "Billing", "kind": "process", "files": [BILLING, UTILS, *SVCS]},
            {"id": "data", "label": "Data", "kind": "store", "files": [MODELS]},
        ],
        "intro": "A shop.",
        "examples": ["How are items listed?"],
    }
    answers = [json.dumps(grouping)] + [_stop_answer(ROUTES, 10)] * 20
    _providers(monkeypatch, FakeProvider("groq", answers), FakeProvider("gemini", []))

    async def read(path: str):
        return [f"{path} line {n}" for n in range(1, 200)]

    def model_for(g):
        return build_model(record, "repo1", facts, None, g)

    importance = {p["path"]: p["importance_score"] for p in record["file_profiles"]}
    text = asyncio.run(write_text(model_for, facts, importance, read, user_id="u1"))
    assert usable(text) and text["intro"] == "A shop." and text["examples"] == ["How are items listed?"]
    assert set(text["grouping"]) >= {"api", "billing", "data"}
    model = model_for(text["grouping"])
    written = [s["id"] for s in model["stops"] if s["id"] != "recap"]
    assert set(text["stops"]) == set(written)
    api = text["stops"]["api"]
    assert api["code"]["file"] == ROUTES and api["how"][0]["cite"]["file"] == ROUTES
    # stages whose excerpts don't include routes/items.py lose those citations
    assert text["stops"]["data"]["whyCite"] is None
    deck = design_questions(model, text)
    assert {q["id"] for q in deck} == {f"design:{sid}" for sid in written}


def test_one_stop_failing_costs_that_stop_not_the_tour(monkeypatch):
    record, facts = _record(), _facts()
    grouping = {
        "stages": [
            {"id": "api", "label": "API", "kind": "entry", "files": [ROUTES]},
            {"id": "billing", "label": "Billing", "kind": "process", "files": [BILLING, UTILS, *SVCS]},
            {"id": "data", "label": "Data", "kind": "store", "files": [MODELS]},
        ],
    }
    answers = [json.dumps(grouping)] + [_stop_answer(ROUTES, 10)] * 20
    _providers(monkeypatch, FakeProvider("groq", answers), FakeProvider("gemini", []))

    async def read(path: str):
        if path == MODELS:
            raise OSError("the clone is gone")
        return [f"{path} line {n}" for n in range(1, 200)]

    def model_for(g):
        return build_model(record, "repo1", facts, None, g)

    importance = {p["path"]: p["importance_score"] for p in record["file_profiles"]}
    text = asyncio.run(write_text(model_for, facts, importance, read, user_id="u1"))
    assert usable(text)
    assert "data" not in text["stops"] and {"api", "billing"} <= set(text["stops"])


def test_pending_goes_stale():
    import time

    assert pending({"status": "pending", "at": time.time()})
    assert not pending({"status": "pending", "at": time.time() - 3600})
    assert not usable({"status": "ready", "v": -1})
