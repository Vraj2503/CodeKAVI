"""Guards the tree-sitter capture-shape handling in _js_ts_structure_signature.

0.23+ bindings return {capture_name: [nodes]}; unpacking that as (node, name)
silently blew up on `str.text`, leaving every JS/TS fingerprint empty.
"""

from rune.fingerprint import FileFingerprint, _js_ts_structure_signature, change_map

SOURCE = """
import x from "./a";
export function foo() {}
export class Bar {}
"""


def test_js_ts_structure_signature_reads_captures():
    result = _js_ts_structure_signature(SOURCE, "ts")

    assert result["parse_error"] is False
    assert [i.source for i in result["imports"]] == ["./a"]
    assert [f.name for f in result["functions"]] == ["foo"]
    assert [c.name for c in result["classes"]] == ["Bar"]


def _fp(path: str, content: str, shape: str = "s", *, parse_error: bool = False) -> FileFingerprint:
    hashes = ("", "", "") if parse_error else (f"i-{shape}", f"e-{shape}", f"s-{shape}")
    return FileFingerprint(path, content, *hashes, parse_error=parse_error)


def test_change_map_compares_two_analyses():
    before = {
        "same.py": _fp("same.py", "c1"),
        "body.py": _fp("body.py", "c1"),
        "shape.py": _fp("shape.py", "c1"),
        "style.css": _fp("style.css", "c1", parse_error=True),
        "gone.py": _fp("gone.py", "c1"),
    }
    after = {
        "same.py": _fp("same.py", "c1"),
        "body.py": _fp("body.py", "c2"),  # new bytes, same imports, exports and structure
        "shape.py": _fp("shape.py", "c2", shape="t"),
        "style.css": _fp("style.css", "c2", parse_error=True),  # neither side parses: no structure
        "new.py": _fp("new.py", "c1"),
    }
    assert change_map(before, after) == {
        "same.py": "NONE",
        "body.py": "COSMETIC",
        "shape.py": "STRUCTURAL",
        "style.css": "COSMETIC",
        "new.py": "ADDED",
        "gone.py": "DELETED",
    }
