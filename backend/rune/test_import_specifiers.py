"""T14/T15: an import edge carries the names it imports, so a view can say what crosses it."""

import pytest

from rune.analyzer import analyze_dependencies
from rune.fingerprint import fingerprint_repo
from rune.graph_assembler import _aggregate_edges
from rune.traverser import traverse_repo


def _graph(root, files: dict[str, str], *, fingerprinted: bool = False):
    for rel, text in files.items():
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
    found = traverse_repo(str(root)).files
    if fingerprinted:
        fingerprint_repo(str(root), found)
    return analyze_dependencies(str(root), found)


def _edge(graph, source, target) -> dict:
    return next(e for e in graph.edges if (e["source"], e["target"]) == (source, target))


def test_a_python_from_import_names_what_it_takes(tmp_path):
    graph = _graph(
        tmp_path,
        {
            "app/__init__.py": "",
            "app/cloner.py": "def clone_repo(u):\n    return u\n\n\ndef parse_repo_url(u):\n    return u\n",
            "app/analyze.py": "from app.cloner import clone_repo, parse_repo_url as parse\nfrom app import cloner\n",
            "app/star.py": "from app.cloner import *\nimport app.cloner\n",
        },
    )

    assert _edge(graph, "app/analyze.py", "app/cloner.py")["specifiers"] == ["clone_repo", "parse_repo_url"]
    star_edges = [e for e in graph.edges if e["source"] == "app/star.py"]
    assert star_edges and all("specifiers" not in e for e in star_edges)  # `*` and plain imports name nothing


def test_a_python_from_import_of_a_module_links_the_module_file(tmp_path):
    # `from app import crud` then `crud.create_user()`: the call needs the edge to app/crud.py.
    graph = _graph(
        tmp_path,
        {
            "backend/app/__init__.py": "VERSION = 1\n",
            "backend/app/crud.py": "def create_user():\n    return 1\n",
            "backend/app/core/__init__.py": "settings = 1\n",
            "backend/app/core/security.py": "def hash_password(p):\n    return p\n",
            "backend/app/models.py": "class User:\n    pass\n",
            "backend/app/api/helpers.py": "X = 1\n",
            "backend/app/api/users.py": (
                "from app import crud\n"
                "from app.core import security, settings\n"
                "from app.models import User\n"
                "from . import helpers\n"
            ),
        },
    )
    source = "backend/app/api/users.py"
    targets = {e["target"] for e in graph.edges if e["source"] == source}

    assert targets == {
        "backend/app/crud.py",
        "backend/app/core/security.py",
        "backend/app/core/__init__.py",
        "backend/app/models.py",
        "backend/app/api/helpers.py",
    }
    # The package still takes the names it defines; a package whose names are all modules isn't linked.
    assert _edge(graph, source, "backend/app/core/__init__.py")["specifiers"] == ["settings"]
    assert "specifiers" not in _edge(graph, source, "backend/app/crud.py")


# An analysis fingerprints the repo first and hands those imports on; a re-analysis from the clone doesn't.
@pytest.mark.parametrize("fingerprinted", [True, False])
def test_a_js_import_names_its_default_named_and_namespace_bindings(tmp_path, fingerprinted):
    graph = _graph(
        tmp_path,
        {
            "web/api.ts": "export const fetchRepo = 1;\nexport default function client() {}\n",
            "web/util.ts": "export const cn = 1;\n",
            "web/page.tsx": (
                'import client, { fetchRepo as load } from "./api";\n'
                'import * as util from "./util";\n'
                'import "./styles.css";\n'
            ),
            "web/styles.css": "body {}\n",
        },
        fingerprinted=fingerprinted,
    )

    assert _edge(graph, "web/page.tsx", "web/api.ts")["specifiers"] == ["client", "fetchRepo"]
    assert _edge(graph, "web/page.tsx", "web/util.ts")["specifiers"] == ["*"]


def test_the_graph_merges_the_names_on_a_file_edge():
    edges, _ = _aggregate_edges(
        [
            {"source": "a.py", "target": "b.py", "specifiers": ["run", "stop"]},
            {"source": "a.py", "target": "b.py", "specifiers": ["run", "Config"]},
            {"source": "a.py", "target": "c.py"},
        ],
        {},
        {},
    )
    by_pair = {(e["source"], e["target"]): e for e in edges if e["level"] == "file"}

    assert by_pair[("a.py", "b.py")]["specifiers"] == ["run", "stop", "Config"]
    assert "specifiers" not in by_pair[("a.py", "c.py")]
