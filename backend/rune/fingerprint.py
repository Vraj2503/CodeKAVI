import ast
import contextlib
import hashlib
import json
import os
import sys
from dataclasses import asdict, dataclass, field
from typing import Any

# A platform check rather than try/except ImportError: mypy follows sys.platform,
# so `mypy .` passes on Windows (where fcntl has no flock) as well as on Linux CI.
if sys.platform != "win32":
    import fcntl
else:  # pragma: no cover - fcntl is POSIX-only
    fcntl = None

import tree_sitter_javascript as tsjs
import tree_sitter_typescript as tsts
from tree_sitter import Language

from rune.analyzer import _js_import
from rune.config import EXTENSION_LANGUAGE_MAP, FILENAME_LANGUAGE_MAP
from rune.parse_limit import one_repo, read_tree
from rune.pipeline_models import FileEntry

# ─────────────────────────────────────────────
# Tree-sitter languages & structural queries (immutable, thread-safe)
# ─────────────────────────────────────────────

_JS_LANGUAGE = Language(tsjs.language())
_TS_LANGUAGE = Language(tsts.language_typescript())

# Pure structural query: function declarations, class declarations, method
# definitions, import / export specifiers, and exported names. Picking up
# *just* these means we capture the shape of the file without caring about
# implementation details or comments.
_STRUCTURE_QUERY_STR = """
    (import_statement source: (string (string_fragment) @import_path))
    (export_statement source: (string (string_fragment) @export_from_path))
    (export_statement
        (export_clause (export_specifier name: (identifier) @export_name)))
    (call_expression
        function: (identifier) @fname
        arguments: (arguments (string (string_fragment) @import_path))
        (#eq? @fname "require"))
    (call_expression
        function: (import)
        arguments: (arguments (string (string_fragment) @import_path)))
    (function_declaration name: (identifier) @fn_name)
    (class_declaration name: (identifier) @class_name)
    (method_definition name: (property_identifier) @method_name)
    (lexical_declaration
        (variable_declarator name: (identifier) @var_name))
"""
# TypeScript's class name is a `type_identifier`, not a bare `identifier`,
# so we use a separate query for that grammar. Everything else matches JS.
_STRUCTURE_QUERY_STR_TS = """
    (import_statement source: (string (string_fragment) @import_path))
    (export_statement source: (string (string_fragment) @export_from_path))
    (export_statement
        (export_clause (export_specifier name: (identifier) @export_name)))
    (call_expression
        function: (identifier) @fname
        arguments: (arguments (string (string_fragment) @import_path))
        (#eq? @fname "require"))
    (call_expression
        function: (import)
        arguments: (arguments (string (string_fragment) @import_path)))
    (function_declaration name: (identifier) @fn_name)
    (class_declaration name: (type_identifier) @class_name)
    (method_definition name: (property_identifier) @method_name)
    (lexical_declaration
        (variable_declarator name: (identifier) @var_name))
"""

# One file per analysis: what the next analysis of the repo compares with.
_FINGERPRINT_DIR = os.path.join(os.path.dirname(os.path.dirname(__file__)), ".rune-fingerprints")

# Predefined language identifier for "single file is JS by default".
_LANG_BY_EXT = {
    ".ts": "ts",
    ".tsx": "ts",
    ".js": "js",
    ".jsx": "js",
    ".mjs": "js",
    ".cjs": "js",
}


@dataclass
class FunctionFingerprint:
    name: str
    params: list[str]
    exported: bool
    line_count: int


@dataclass
class ClassFingerprint:
    name: str
    methods: list[str]
    exported: bool
    line_count: int


@dataclass
class ImportFingerprint:
    source: str
    specifiers: list[str]


@dataclass
class FileFingerprint:
    path: str
    content_hash: str
    imports_hash: str = ""
    exports_hash: str = ""
    structure_hash: str = ""
    parse_error: bool = False
    functions: list[FunctionFingerprint] = field(default_factory=list)
    classes: list[ClassFingerprint] = field(default_factory=list)
    imports: list[ImportFingerprint] = field(default_factory=list)


def compute_file_hash(abs_path: str, content: str | None = None) -> str:
    """
    Compute a fast hash of a file by reading the first 8KB and last 2KB.
    If content is provided, hash the whole content string directly.
    """
    if content is not None:
        return hashlib.md5(content.encode("utf-8", errors="ignore")).hexdigest()
    try:
        with open(abs_path, "rb") as f:
            head = f.read(8192)
            f.seek(0, 2)
            size = f.tell()
            if size > 10240:
                f.seek(-2048, 2)
                tail = f.read(2048)
            else:
                tail = b""
        return hashlib.md5(head + tail).hexdigest()
    except OSError:
        return ""


def _hash_sorted(values: list[str]) -> str:
    """Return an MD5 over a deterministically sorted, lower-cased list."""
    if not values:
        return ""
    normalized = sorted({v.strip().lower() for v in values if v and v.strip()})
    return hashlib.md5("|".join(normalized).encode("utf-8")).hexdigest()


def _hash_python_signature(sig: list[Any]) -> str:
    """Hash a Python structural signature list (already canonical)."""
    if not sig:
        return ""
    canonical = sorted(sig)
    return hashlib.md5(json.dumps(canonical, sort_keys=True).encode("utf-8")).hexdigest()


def compute_structure_signature(rel_path: str, abs_path: str, source: str | None = None) -> dict:
    """
    Compute structure-hash components for a file:

      - imports_hash: MD5 of sorted, normalised import paths
      - exports_hash: MD5 of sorted export names (and re-export sources)
      - structure_hash: MD5 of sorted function / class / method / variable names
        with their arity / signature on Python, and a flat name-list on JS/TS.

    Returns an empty-string dict if the file can't be parsed; callers should
    treat that as "no signature" rather than as a structural mismatch.

    Python files use ast.parse(); JS/TS files use tree-sitter.
    """
    ext = os.path.splitext(rel_path)[1].lower()
    language_name = FILENAME_LANGUAGE_MAP.get(os.path.basename(rel_path)) or EXTENSION_LANGUAGE_MAP.get(ext, "Unknown")

    # Read the source when a cache is available (we don't re-read twice)
    if source is None:
        try:
            with open(abs_path, encoding="utf-8", errors="ignore") as f:
                source = f.read()
        except OSError:
            return {"imports_hash": "", "exports_hash": "", "structure_hash": "", "parse_error": True}

    if language_name in {"Python", "Jupyter Notebook"}:
        return _python_structure_signature(source)

    js_ts_lang = _LANG_BY_EXT.get(ext)
    if js_ts_lang is not None:
        return _js_ts_structure_signature(source, js_ts_lang)

    # Other languages have no signature support yet.
    return {"imports_hash": "", "exports_hash": "", "structure_hash": "", "parse_error": True}


def _python_structure_signature(source: str) -> dict:
    """Use the AST to extract Python structure — function/class/method names."""
    try:
        tree = ast.parse(source)
    except (SyntaxError, RecursionError, MemoryError):  # the last two: thousands of chained calls or terms
        return {"imports_hash": "", "exports_hash": "", "structure_hash": "", "parse_error": True}

    imports: list[str] = []
    exports: list[str] = []
    declarations: list[str] = []

    enriched_imports: list[ImportFingerprint] = []
    enriched_functions: list[FunctionFingerprint] = []
    enriched_classes: list[ClassFingerprint] = []

    # Track top-level `__all__` if present (the conventional export list).
    body = getattr(tree, "body", [])

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                imports.append(alias.name)
                enriched_imports.append(ImportFingerprint(source=alias.name, specifiers=[]))
        elif isinstance(node, ast.ImportFrom):
            if node.module:
                imports.append(node.module)
                enriched_imports.append(ImportFingerprint(source=node.module, specifiers=[a.name for a in node.names]))
        elif isinstance(node, ast.FunctionDef):
            args = [a.arg for a in node.args.args if a.arg]
            declarations.append(f"def:{node.name}({','.join(args)})")
            enriched_functions.append(
                FunctionFingerprint(
                    name=node.name,
                    params=args,
                    exported=False,
                    line_count=node.end_lineno - node.lineno
                    if hasattr(node, "end_lineno") and hasattr(node, "lineno") and node.end_lineno and node.lineno
                    else 1,
                )
            )
        elif isinstance(node, ast.AsyncFunctionDef):
            args = [a.arg for a in node.args.args if a.arg]
            declarations.append(f"adef:{node.name}({','.join(args)})")
            enriched_functions.append(
                FunctionFingerprint(
                    name=node.name,
                    params=args,
                    exported=False,
                    line_count=node.end_lineno - node.lineno
                    if hasattr(node, "end_lineno") and hasattr(node, "lineno") and node.end_lineno and node.lineno
                    else 1,
                )
            )
        elif isinstance(node, ast.ClassDef):
            declarations.append(f"class:{node.name}")
            methods = []
            for stmt in node.body:
                if isinstance(stmt, ast.FunctionDef | ast.AsyncFunctionDef):
                    args = [a.arg for a in stmt.args.args if a.arg]
                    declarations.append(f"method:{node.name}.{stmt.name}({','.join(args)})")
                    methods.append(stmt.name)
            enriched_classes.append(
                ClassFingerprint(
                    name=node.name,
                    methods=methods,
                    exported=False,
                    line_count=node.end_lineno - node.lineno
                    if hasattr(node, "end_lineno") and hasattr(node, "lineno") and node.end_lineno and node.lineno
                    else 1,
                )
            )

    if not isinstance(body, list):
        body = []

    for node in body:
        if isinstance(node, ast.Assign):
            for target in node.targets:
                if (
                    isinstance(target, ast.Name)
                    and target.id == "__all__"
                    and isinstance(node.value, ast.List | ast.Tuple)
                ):
                    for elt in node.value.elts:
                        if isinstance(elt, ast.Constant) and isinstance(elt.value, str):
                            exports.append(elt.value)

    return {
        "imports_hash": _hash_python_signature(imports),
        "exports_hash": _hash_sorted(exports),
        "structure_hash": _hash_python_signature(declarations),
        "parse_error": False,
        "functions": enriched_functions,
        "classes": enriched_classes,
        "imports": enriched_imports,
    }


def _js_ts_structure_signature(source: str, lang: str) -> dict:
    """Use tree-sitter to capture import paths, export names, and declaration names."""
    language, query = (_TS_LANGUAGE, _STRUCTURE_QUERY_STR_TS) if lang == "ts" else (_JS_LANGUAGE, _STRUCTURE_QUERY_STR)
    read = read_tree(language, query, source.encode("utf-8", errors="ignore"))
    if read is None:
        return {"imports_hash": "", "exports_hash": "", "structure_hash": "", "parse_error": True}

    imports: list[str] = []
    exports: list[str] = []
    declarations: list[str] = []
    raw_imports: list[dict] = []

    enriched_imports: list[ImportFingerprint] = []
    enriched_functions: list[FunctionFingerprint] = []
    enriched_classes: list[ClassFingerprint] = []

    # We will build a simple map of classes to their methods to assemble ClassFingerprint
    class_methods: dict[str, list[str]] = {}
    current_class = None

    for name, node in ((name, node) for name, nodes in read[1].items() for node in nodes):
        text = (node.text or b"").decode("utf-8", errors="ignore")
        if name == "import_path" or name == "export_from_path":
            imports.append(text)
            raw_imports.append(_js_import(node))
            enriched_imports.append(ImportFingerprint(source=text, specifiers=[]))
        elif name == "export_name":
            exports.append(text)
        elif name == "fn_name":
            declarations.append(f"fn_name:{text}")
            enriched_functions.append(
                FunctionFingerprint(
                    name=text,
                    params=[],
                    exported=False,
                    line_count=node.end_point[0] - node.start_point[0] if hasattr(node, "end_point") else 1,
                )
            )
        elif name == "class_name":
            declarations.append(f"class_name:{text}")
            current_class = text
            class_methods[current_class] = []
            enriched_classes.append(
                ClassFingerprint(
                    name=text,
                    methods=[],
                    exported=False,
                    line_count=node.end_point[0] - node.start_point[0] if hasattr(node, "end_point") else 1,
                )
            )
        elif name == "method_name":
            declarations.append(f"method_name:{text}")
            if current_class and current_class in class_methods:
                class_methods[current_class].append(text)
                for cls in enriched_classes:
                    if cls.name == current_class:
                        cls.methods.append(text)
        elif name == "var_name":
            declarations.append(f"var_name:{text}")

    return {
        "imports_hash": _hash_sorted(imports),
        "exports_hash": _hash_sorted(exports),
        "structure_hash": _hash_sorted(declarations),
        "parse_error": False,
        "raw_imports": raw_imports,
        "functions": enriched_functions,
        "classes": enriched_classes,
        "imports": enriched_imports,
    }


def load_fingerprints(repo_id: str) -> dict[str, FileFingerprint]:
    """Load cached fingerprints from disk."""
    cache_path = os.path.join(_FINGERPRINT_DIR, f"{repo_id}.json")
    if not os.path.exists(cache_path):
        return {}

    try:
        with open(cache_path, encoding="utf-8") as f:
            data = json.load(f)
            result: dict[str, FileFingerprint] = {}
            for k, v in data.items():
                v.pop("change_type", None)  # files saved before 2026-12-26 have it
                if "functions" in v:
                    v["functions"] = [FunctionFingerprint(**f) if isinstance(f, dict) else f for f in v["functions"]]
                if "classes" in v:
                    v["classes"] = [ClassFingerprint(**c) if isinstance(c, dict) else c for c in v["classes"]]
                if "imports" in v:
                    v["imports"] = [ImportFingerprint(**i) if isinstance(i, dict) else i for i in v["imports"]]
                result[k] = FileFingerprint(**v)
            return result
    except (json.JSONDecodeError, OSError, TypeError):
        # Backwards-compat: an older fingerprint cache may lack the
        # newer *_hash fields. Re-hydrate only known fields to stay
        # forward-compatible.
        return {}


def _atomic_write_json(path: str, data: Any) -> None:
    """
    Write JSON to `path` without ever exposing a partially-written or
    torn file to concurrent readers.

    Writes to a `.tmp` sibling first, flocking it for the duration of the
    write so concurrent writers serialize instead of interleaving, then
    atomically replaces the destination via os.replace().
    """
    tmp_path = f"{path}.tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        if fcntl is not None:
            fcntl.flock(f.fileno(), fcntl.LOCK_EX)
        try:
            json.dump(data, f)
            f.flush()
            os.fsync(f.fileno())
        finally:
            if fcntl is not None:
                fcntl.flock(f.fileno(), fcntl.LOCK_UN)
    os.replace(tmp_path, path)


def save_fingerprints(repo_id: str, fingerprints: dict[str, FileFingerprint]) -> None:
    """Save fingerprints to disk."""
    os.makedirs(_FINGERPRINT_DIR, exist_ok=True)
    cache_path = os.path.join(_FINGERPRINT_DIR, f"{repo_id}.json")
    with contextlib.suppress(OSError):
        _atomic_write_json(cache_path, {k: asdict(v) for k, v in fingerprints.items()})


def delete_fingerprints(repo_id: str) -> None:
    """Remove an analysis's fingerprints, with the analysis."""
    for extension in (".json", ".commit"):  # analyses before 2026-12-26 also wrote a .commit
        with contextlib.suppress(OSError):
            os.remove(os.path.join(_FINGERPRINT_DIR, repo_id + extension))


def change_map(previous: dict[str, FileFingerprint], current: dict[str, FileFingerprint]) -> dict[str, str]:
    """What changed between two analyses' fingerprints: path -> NONE, COSMETIC, STRUCTURAL, ADDED or DELETED.

    Identical bytes are NONE; a new body with the same imports, exports and structure is COSMETIC,
    as is any edit to a file neither side could parse; the rest is STRUCTURAL. A file that's new
    since ``previous`` is ADDED.
    """
    out: dict[str, str] = {}
    for path, fp in current.items():
        prev = previous.get(path)
        if prev is None:
            out[path] = "ADDED"
        elif prev.content_hash == fp.content_hash:
            out[path] = "NONE"
        else:
            unparsed = fp.parse_error and (prev.parse_error or not (prev.imports_hash or prev.structure_hash))
            same_shape = bool(prev.imports_hash and prev.structure_hash) and (
                (prev.imports_hash, prev.exports_hash, prev.structure_hash)
                == (fp.imports_hash, fp.exports_hash, fp.structure_hash)
            )
            out[path] = "COSMETIC" if unparsed or same_shape else "STRUCTURAL"
    out.update({path: "DELETED" for path in previous.keys() - current.keys()})
    return out


@one_repo()
def fingerprint_repo(
    repo_root: str,
    files: list[FileEntry],
    content_cache: dict[str, str] | None = None,
    earlier: dict[str, FileFingerprint] | None = None,
) -> dict[str, FileFingerprint]:
    """
    Every file's fingerprint, by path. Also leaves each JS/TS file's imports on its
    FileEntry, so the analyzer doesn't parse the file a second time.

    ``earlier``: the previous analysis's fingerprints. A file with the same bytes keeps
    the one it had.
    """
    out: dict[str, FileFingerprint] = {}
    for f_info in files:
        abs_path = os.path.join(repo_root, f_info.path)
        content = content_cache.get(f_info.path) if content_cache else None
        content_hash = compute_file_hash(abs_path, content=content)

        prev = earlier.get(f_info.path) if earlier else None
        if prev is not None and prev.content_hash == content_hash:
            out[f_info.path] = prev
            continue

        sig = compute_structure_signature(f_info.path, abs_path, source=content)
        f_info.raw_imports = sig.pop("raw_imports", None)
        out[f_info.path] = FileFingerprint(path=f_info.path, content_hash=content_hash, **sig)
    return out
