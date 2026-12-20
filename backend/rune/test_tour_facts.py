"""T18: graph files say what a file does, not only how many files touch it."""

from rune.graph_assembler import assemble_graph

MAIN, CLONER, CHAT = "app/main.py", "app/cloner.py", "app/routes/chat.py"


def _record() -> dict:
    def profile(path, role, importance, depends_on=(), used_by=()):
        return {
            "path": path,
            "role": role,
            "role_label": role.title(),
            "importance_score": importance,
            "depends_on": list(depends_on),
            "used_by": list(used_by),
            "in_degree": len(used_by),
            "out_degree": len(depends_on),
            "size": 900,
            "language": "Python",
        }

    return {
        "file_profiles": [
            profile(MAIN, "entry_point", 90, depends_on=[CLONER, CHAT]),
            profile(CHAT, "router", 80, depends_on=[CLONER], used_by=[MAIN]),
            profile(CLONER, "core_module", 70, used_by=[MAIN, CHAT]),
        ],
        "dep_data": {
            "edges": [
                {"source": MAIN, "target": CLONER},
                {"source": MAIN, "target": CHAT},
                {"source": CHAT, "target": CLONER},
            ],
            "adjacency": {MAIN: [CLONER, CHAT], CHAT: [CLONER], CLONER: []},
            "reverse_adjacency": {CLONER: [MAIN, CHAT], CHAT: [MAIN], MAIN: []},
        },
    }


def _symbol(name, complexity, line):
    return {"name": name, "kind": "function", "line": line, "end_line": line + 4, "complexity": complexity}


FACTS = {
    CHAT: {
        "purpose": "RAG chat over an analyzed repo.",
        "purpose_source": "doc",
        "symbols": [_symbol("chat_repo", 9, 20)],
        "routes": ["POST /chat/{repo_id}", "DELETE /session/{sid}"],
    },
}


def test_graph_files_carry_the_facts_they_were_given():
    graph = assemble_graph(_record(), {CHAT: FACTS[CHAT]})
    files = {f["id"]: f for f in graph["files"]}

    assert files[CHAT]["purpose"] == "RAG chat over an analyzed repo."
    assert files[CHAT]["key_symbols"] == ["chat_repo"]
    assert files[CHAT]["routes"] == ["POST /chat/{repo_id}", "DELETE /session/{sid}"]
    assert "purpose" not in files[CLONER]  # not asked for: no facts, no keys
