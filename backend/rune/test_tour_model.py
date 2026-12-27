"""The deterministic tour model (rune/tour/model.py) on a small synthetic repo."""

from __future__ import annotations

import pytest

from rune.tour.model import LARGE_FILE_LINES, MAX_STAGES, build_model, model_key, parse_signature

ROUTES = "backend/app/routes/items.py"
MAIN = "backend/app/main.py"
UTILS = "backend/app/utils.py"
MODELS = "backend/app/db/models.py"
BILLING = "backend/app/services/billing.py"
CYCLE_A = "backend/app/services/a.py"
CYCLE_B = "backend/app/services/b.py"
LEGACY = "backend/app/legacy.py"
PAGE = "frontend/app/page.tsx"
BUTTON = "frontend/components/Button.tsx"
API_TS = "frontend/lib/api.ts"
TEST = "tests/test_items.py"
DOC = "docs/guide.md"
SCRIPT = "scripts/run.py"
SVCS = [f"backend/app/services/svc_{i}.py" for i in range(11)]
DOCKERFILE = "backend/Dockerfile"
PACKAGE = "frontend/package.json"
NEXT_CONFIG = "frontend/next.config.ts"
BUILD_FILES = [DOCKERFILE, PACKAGE, NEXT_CONFIG]


def _profile(
    path: str, role: str = "core_module", importance: float = 1.0, loc: int = 40, lines: int | None = None
) -> dict:
    extra = {} if lines is None else {"lines": lines}  # profiles from before pipeline 8 have loc only
    return {
        **extra,
        "path": path,
        "role": role,
        "importance_score": importance,
        "in_degree": 0,
        "size": loc * 30,
        "loc": loc,
        "language": "Python" if path.endswith(".py") else "TypeScript",
    }


def _edge(source: str, target: str, *names: str, line: int = 1) -> dict:
    return {"source": source, "target": target, "specifiers": list(names), "line": line, "raw": "", "type": "import"}


def _record(**extra) -> dict:
    paths = [ROUTES, MAIN, UTILS, MODELS, BILLING, CYCLE_A, CYCLE_B, LEGACY, PAGE, BUTTON, API_TS, TEST, DOC, SCRIPT]
    paths += SVCS + BUILD_FILES
    roles = {
        MAIN: "entry_point",
        ROUTES: "router",
        MODELS: "data",
        TEST: "test",
        DOC: "documentation",
        DOCKERFILE: "build",
        PACKAGE: "config",
        NEXT_CONFIG: "config",
    }
    lines = {UTILS: 120, BILLING: LARGE_FILE_LINES + 10}
    profiles = [
        _profile(p, roles.get(p, "core_module"), 5.0 if p in (ROUTES, UTILS) else 1.0, lines=lines.get(p))
        for p in paths
    ]
    edges = [
        _edge(MAIN, ROUTES, "router"),
        _edge(ROUTES, BILLING, "charge", line=3),
        _edge(ROUTES, MODELS, "Item", line=4),
        _edge(BILLING, MODELS, "Item"),
        _edge(CYCLE_A, CYCLE_B, "b_fn", line=2),
        _edge(CYCLE_B, CYCLE_A, "a_fn", line=5),
        _edge(PAGE, BUTTON, "Button"),
        _edge(PAGE, API_TS, "fetchItems"),
        _edge(BUTTON, API_TS, "cn"),
        _edge(TEST, ROUTES, "router"),
    ]
    edges += [_edge(s, UTILS, "helper", line=7) for s in SVCS]
    edges += [_edge(ROUTES, s, "run") for s in SVCS[:3]]
    in_deg: dict[str, int] = {}
    for e in edges:
        in_deg[e["target"]] = in_deg.get(e["target"], 0) + 1
    for p in profiles:
        p["in_degree"] = in_deg.get(p["path"], 0)
    adjacency: dict[str, list[str]] = {}
    for e in edges:
        adjacency.setdefault(e["source"], []).append(e["target"])
    record = {
        "owner": "octo",
        "repo_name": "shop",
        "repo_signature": "octo/shop@abc1234",
        "file_profiles": profiles,
        "dep_data": {
            "edges": edges,
            "adjacency": adjacency,
            "reverse_adjacency": {},
            "file_imports": {
                BILLING: [{"module": "groq", "raw": "import groq"}],
                MODELS: [{"module": "supabase", "raw": "from supabase import create_client"}],
            },
            "entry_points": [{"file": MAIN}],
        },
        "last_change_map": None,
    }
    record.update(extra)
    return record


def _facts() -> dict:
    def sym(name, line, cx=3):
        return {"name": name, "kind": "function", "line": line, "end_line": line + 9, "complexity": cx}

    facts = {
        ROUTES: {
            "purpose": "Item endpoints.",
            "routes": ["GET /items", "POST /items"],
            "symbols": [sym("list_items", 10, 7)],
        },
        MAIN: {"purpose": "App entry.", "symbols": [sym("create_app", 5)]},
        UTILS: {"purpose": "Shared helpers.", "symbols": [sym("helper", 3)]},
        BILLING: {"purpose": "Charges customers.", "symbols": [sym("charge", 20, 9)]},
        MODELS: {"purpose": "Database models.", "symbols": [sym("Item", 1)]},
    }
    return facts


@pytest.fixture
def model() -> dict:
    return build_model(_record(), "repo1", _facts())


def _stage_nodes(model: dict) -> list[dict]:
    return [n for n in model["system"]["nodes"] if n["id"] in model["stages"]]


def test_stages_fit_the_map_and_hide_tests_and_docs(model):
    assert 0 < len(_stage_nodes(model)) <= MAX_STAGES
    listed = {f["path"] for d in model["stages"].values() for f in d["files"]}
    assert TEST not in listed and DOC not in listed
    assert ROUTES in listed and PAGE in listed


def test_an_orm_import_draws_a_database():
    record = _record()
    record["dep_data"]["file_imports"][MODELS] = [{"module": "sqlmodel", "raw": "from sqlmodel import Field"}]
    model = build_model(record, "repo1", _facts())
    db = next(n for n in model["system"]["nodes"] if n.get("label") == "SQL database")
    assert db["type"] == "db"
    assert any(e["target"] == db["id"] and e["type"] == "db" for e in model["system"]["edges"])


def test_build_and_config_files_stay_out_of_the_stages(model):
    assert not set(BUILD_FILES) & set(model["stageOf"])
    counts = {o["label"]: o["count"] for o in model["orphans"]}
    assert counts["config & build"] == len(BUILD_FILES)


def test_folder_stages_take_their_kind_from_their_files_roles(model):
    data_stage = model["stageOf"][MODELS]
    node = next(n for n in model["system"]["nodes"] if n["id"] == data_stage)
    assert node["type"] == "db"
    assert next(s for s in model["stops"] if s["id"] == data_stage)["chapter"] == "data"


def test_stage_files_carry_editor_lines_and_fall_back_to_loc(model):
    files = {f["path"]: f for d in model["stages"].values() for f in d["files"]}
    assert files[BILLING]["lines"] == LARGE_FILE_LINES + 10
    assert files[LEGACY]["lines"] == 40  # no lines on the profile: its loc


def test_route_stage_is_an_entry_called_by_the_client(model):
    stage_of = model["stageOf"]
    sid = stage_of[ROUTES]
    node = next(n for n in model["system"]["nodes"] if n["id"] == sid)
    assert node["cat"] == 0 and node["tag"] == "2 routes"
    assert {"source": "client", "target": sid, "label": "HTTP requests", "type": "http"} in model["system"]["edges"]
    page_stage = stage_of[PAGE]
    assert any(e["source"] == "client" and e["target"] == page_stage for e in model["system"]["edges"])


def test_every_internal_link_is_backed_by_imports(model):
    stage_of = model["stageOf"]
    pairs = {(stage_of.get(e["source"]), stage_of.get(e["target"])) for e in _record()["dep_data"]["edges"]}
    for e in model["system"]["edges"]:
        if e["type"] == "internal":
            assert (e["source"], e["target"]) in pairs
            if e.get("back"):
                assert (e["target"], e["source"]) in pairs


def test_services_come_from_sdk_imports(model):
    services = {n["label"]: n for n in model["system"]["nodes"] if n["id"].startswith("svc-")}
    assert "Groq" in services and "Supabase" in services
    assert services["Supabase"]["type"] == "db"
    stage_of = model["stageOf"]
    edges = {(e["source"], e["target"]) for e in model["system"]["edges"]}
    assert (stage_of[BILLING], services["Groq"]["id"]) in edges
    assert (stage_of[MODELS], services["Supabase"]["id"]) in edges


def test_stops_follow_the_chapters_and_end_on_the_recap(model):
    stops = model["stops"]
    assert stops[-1]["id"] == "recap"
    assert stops[0]["chapter"] == "in" and "client" in stops[0]["reveals"]
    order = [c["id"] for c in model["chapters"]]
    assert order[-1] == "recap"
    ranks = [order.index(s["chapter"]) for s in stops]
    assert ranks == sorted(ranks)
    revealed = [r for s in stops for r in s["reveals"]]
    assert len(revealed) == len(set(revealed))


def test_deck_asks_what_the_analysis_measured(model):
    by_group: dict[str, list[dict]] = {}
    for q in model["deck"]:
        by_group.setdefault(q["group"], []).append(q)
    assert any("utils.py" in q["text"] for q in by_group["hub"])
    assert any("billing.py" in q["text"] and f"{LARGE_FILE_LINES + 10:,}" in q["text"] for q in by_group["large"])
    assert by_group["cycle"][0]["cites"] and all(c["file"] in (CYCLE_A, CYCLE_B) for c in by_group["cycle"][0]["cites"])
    assert by_group["cycle"][0]["text"].count("→") == 2  # a → b → a, closed once
    assert len(by_group["cycle"][0]["cites"]) == 2
    assert by_group["entry"][0]["text"].startswith("A request to `GET /items`")
    for q in model["deck"]:
        assert len(q["cites"]) <= 4
        assert all(c["line"] >= 1 for c in q["cites"])


def test_orphans_are_sorted_into_reasons(model):
    counts = {o["label"]: o["count"] for o in model["orphans"]}
    assert counts["tests"] == 1 and counts["docs"] == 1 and counts["scripts"] == 1
    assert LEGACY in next(o for o in model["orphans"] if o["label"] == "unexplained")["examples"]


def test_recall_order_puts_the_heaviest_stage_first(model):
    stops = [s["id"] for s in model["stops"] if s["id"] != "recap"]
    assert sorted(model["recallOrder"]) == sorted(stops)
    assert model["recallOrder"][0] == model["stageOf"][BILLING]  # 14 service files outweigh the rest


def test_without_routes_or_a_frontend_there_is_no_client():
    a, b = "lib/core.py", "lib/helpers.py"
    record = {
        "file_profiles": [_profile(a), _profile(b)],
        "dep_data": {"edges": [_edge(a, b, "helper")], "adjacency": {a: [b]}},
    }
    model = build_model(record, "x", {})
    assert "client" not in {n["id"] for n in model["system"]["nodes"]}
    assert all("client" not in s["reveals"] for s in model["stops"])


def test_entry_questions_cite_handlers_from_call_traces():
    calls = {
        "files": [{"p": ROUTES}],
        "syms": [{"f": 0, "n": "create_item", "l": 30, "e": 44}],
        "routes": [{"r": "POST /items", "h": 0, "total": 12}],
    }
    model = build_model(_record(), "repo1", _facts(), calls)
    entry = next(q for q in model["deck"] if q["group"] == "entry")
    assert entry["text"].startswith("A request to `POST /items`")
    assert entry["cites"] == [{"file": ROUTES, "line": 30, "end": 44}]
    assert "call street" in entry["hint"]


def test_changes_group_by_stage_and_place_deleted_files_by_folder():
    change_map = {ROUTES: "STRUCTURAL", "backend/app/routes/old.py": "DELETED", UTILS: "NONE", PAGE: "COSMETIC"}
    model = build_model(_record(last_change_map=change_map), "repo1", _facts())
    changes = model["changes"]
    assert changes["total"] == 3 and changes["deleted"] == 1
    route_step = next(s for s in changes["steps"] if s["stage"] == model["stageOf"][ROUTES])
    assert {f["path"] for f in route_step["files"]} == {ROUTES, "backend/app/routes/old.py"}
    assert build_model(_record(), "repo1", _facts())["changes"] is None


def test_a_new_file_is_listed_as_added():
    model = build_model(_record(last_change_map={BILLING: "ADDED", UTILS: "NONE"}), "repo1", _facts())
    assert model["changes"]["total"] == 1 and model["changes"]["deleted"] == 0
    assert [f for s in model["changes"]["steps"] for f in s["files"]] == [{"path": BILLING, "change": "added"}]


def test_a_stage_called_other_is_listed_once_in_the_changes():
    grouping = {"api": {"label": "API", "kind": "entry", "files": [ROUTES, MAIN]}}
    record = _record(last_change_map={LEGACY: "STRUCTURAL", "gone/old.py": "DELETED"})
    model = build_model(record, "repo1", _facts(), grouping=grouping)
    assert model["stageOf"][LEGACY] == "other"  # nothing imports it, so the grouping can't place it
    steps = [s["stage"] for s in model["changes"]["steps"]]
    assert steps.count("other") == 1
    other = next(s for s in model["changes"]["steps"] if s["stage"] == "other")
    assert {f["path"] for f in other["files"]} == {LEGACY, "gone/old.py"}


def test_a_grouping_replaces_the_folder_map_and_places_what_it_left_out():
    grouping = {
        "api": {"label": "API", "kind": "entry", "files": [ROUTES, MAIN, "not/a/file.py"]},
        "billing": {"label": "Billing", "kind": "process", "files": [BILLING, *SVCS]},
        "data": {"label": "Data", "kind": "store", "files": [MODELS]},
    }
    model = build_model(_record(), "repo1", _facts(), grouping=grouping)
    stage_of = model["stageOf"]
    assert stage_of[ROUTES] == "api" and stage_of[MODELS] == "data"
    assert stage_of[UTILS] == "billing"  # imported by the svc_* files, all in billing
    labels = {n["id"]: n["label"] for n in model["system"]["nodes"]}
    assert labels["api"] == "API" and labels["data"] == "Data"
    assert next(n for n in model["system"]["nodes"] if n["id"] == "data")["type"] == "db"
    assert "not/a/file.py" not in stage_of


def test_model_key_tracks_the_stage_files(model):
    other = build_model(_record(), "repo1", _facts(), grouping={"a": {"label": "A", "files": [ROUTES, MAIN, UTILS]}})
    assert model_key(model) == model["key"] and other["key"] != model["key"]


def test_signature_gives_owner_repo_and_sha():
    assert parse_signature({"repo_signature": "octo/shop@abc"}) == ("octo", "shop", "abc")
    assert parse_signature({"owner": "o", "repo_name": "r"}) == ("o", "r", None)


def test_empty_analysis_still_builds():
    model = build_model({"file_profiles": [], "dep_data": {}}, "x", {})
    assert model["stops"] == [{"id": "recap", "chapter": "recap", "kind": "Recap", "label": "Recap", "reveals": []}]
    assert model["deck"] == [] and model["changes"] is None


@pytest.mark.parametrize(
    ("github_url", "links_to"),
    [
        (None, "https://github.com/octo/shop"),  # analyzed before addresses were kept
        ("https://github.com/octo/shop", "https://github.com/octo/shop"),
        ("https://gitlab.com/octo/shop", None),  # github.com/octo/shop is a stranger's repository
    ],
)
def test_only_a_github_repository_links_to_github(github_url, links_to):
    record = _record(owner="octo", repo_name="shop", repo_signature="octo/shop@abc", github_url=github_url)

    assert build_model(record, "repo1", _facts())["repo"]["github"] == links_to
