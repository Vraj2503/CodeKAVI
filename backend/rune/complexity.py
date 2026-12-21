"""
complexity.py — Cyclomatic complexity from tree-sitter parse trees.

The complexity treemap is named after this number, so it has to be a real
measurement rather than a stand-in for file size. Byte size answers "how much
did someone type"; cyclomatic complexity answers "how many ways can control
flow through this", which is the thing that actually predicts where bugs and
review time land.

Method: McCabe. Count the decision points in a file and add one, so a
straight-line file scores 1. Decision points are counted per *language grammar*
rather than by regex, because `if` inside a string literal or a comment is not
a branch and a regex cannot tell the difference.

Supported: Python, JavaScript/JSX, TypeScript, TSX. Every other language
returns None and the caller marks the file `size_fallback` — see
`file_complexity()`. A file that quietly reports 1 because we could not parse
it is indistinguishable from a genuinely simple file, and that is the exact
lie this module exists to avoid.

Cost: one parse per source file, during /analyze only. The result is stored on
the file profile and cached with the rest of the analysis, so visualization
requests never re-parse.
"""

import logging
import os
import re
import threading
from bisect import bisect_left
from typing import Any

import tree_sitter_javascript as tsjs
import tree_sitter_python as tspy
import tree_sitter_typescript as tsts
from tree_sitter import Language, Parser, Query

logger = logging.getLogger(__name__)


# ─────────────────────────────────────────────
# Grammars
# ─────────────────────────────────────────────

# Languages are immutable and safe to share across threads (same as analyzer.py).
_LANGUAGES: dict[str, Language] = {
    "python": Language(tspy.language()),
    "javascript": Language(tsjs.language()),
    "typescript": Language(tsts.language_typescript()),
    "tsx": Language(tsts.language_tsx()),
}

#: Extension → grammar key. `.jsx` uses the JavaScript grammar, which handles
#: JSX natively; `.tsx` needs the separate TSX grammar because the TypeScript
#: grammar reads `<T>` as a type assertion rather than an element.
_EXT_GRAMMAR: dict[str, str] = {
    ".py": "python",
    ".pyi": "python",
    ".js": "javascript",
    ".jsx": "javascript",
    ".mjs": "javascript",
    ".cjs": "javascript",
    ".ts": "typescript",
    ".mts": "typescript",
    ".cts": "typescript",
    ".tsx": "tsx",
}

SUPPORTED_COMPLEXITY_EXTENSIONS: frozenset[str] = frozenset(_EXT_GRAMMAR)


# ─────────────────────────────────────────────
# Decision points
# ─────────────────────────────────────────────

#: Python branch nodes.
#:
#: `boolean_operator` covers `and`/`or`; `a and b and c` nests into two of them,
#: which is the McCabe-correct count for three operands. `if_clause` is a
#: comprehension guard — a real branch, just written compactly.
#:
#: Deliberately NOT counted: `assert_statement`. It is a guard rather than
#: control flow, and JS has no equivalent, so counting it would make Python
#: files read systematically hotter than JS files on a chart that colors both
#: from one scale.
#:
#: `@f` captures function definitions — methods included, since a method is a
#: `function_definition` inside a class body. Counted from the same parse as the
#: branches so the file is read once.
#:
#: `@lam`, `@deco` and `@err` only place call sites (see "Call sites" below):
#: a lambda ends the walk up from a call, a decorator holds a handler's
#: `Depends`, an except clause makes a call an error path. They move no count.
_PY_QUERY = """
    (if_statement) @b
    (elif_clause) @b
    (for_statement) @b
    (while_statement) @b
    (except_clause) @b
    (conditional_expression) @b
    (boolean_operator) @b
    (case_clause) @b
    (if_clause) @b
    (function_definition) @f
    (class_definition) @cls
    (call function: [(identifier) @callee (attribute attribute: (identifier) @callee)])
    (lambda) @lam
    (decorator) @deco
    (except_clause) @err
    (except_group_clause) @err
"""

#: JS/TS branch nodes.
#:
#: `switch_case` matches `case` only, never `default` — a default arm adds no
#: branch. `&&`, `||` and `??` each short-circuit, so each is a decision point.
#:
#: `@f` covers every way JS spells a function, arrow callbacks included: an
#: arrow passed to `.map()` is a unit someone has to read, same as a named one.
_JS_QUERY = """
    (if_statement) @b
    (for_statement) @b
    (for_in_statement) @b
    (while_statement) @b
    (do_statement) @b
    (switch_case) @b
    (catch_clause) @b
    (ternary_expression) @b
    (binary_expression operator: ["&&" "||" "??"]) @b
    (function_declaration) @f
    (function_expression) @f
    (generator_function_declaration) @f
    (generator_function) @f
    (arrow_function) @f
    (method_definition) @f
    (class_declaration) @cls
    (call_expression function: [
        (identifier) @callee
        (member_expression property: (property_identifier) @callee)
    ])
    (catch_clause) @err
"""

_QUERY_SOURCE: dict[str, str] = {
    "python": _PY_QUERY,
    "javascript": _JS_QUERY,
    "typescript": _JS_QUERY,
    "tsx": _JS_QUERY,
}

#: Skip parsing above this. A half-megabyte file is either generated, vendored,
#: or minified; none of those are worth a maintenance-hotspot reading, and a
#: minified bundle would otherwise dominate the color scale on its own.
MAX_PARSE_BYTES = 512 * 1024

#: Cap on symbol records emitted per file, for the same reason as
#: MAX_PARSE_BYTES: one generated file should not dominate the symbol graph.
#: Complexity counts are unaffected — the cap only trims what we *name*.
MAX_SYMBOLS_PER_FILE = 300


# Tree-sitter 0.21 Parser and Query objects mutate internal state during
# parse()/captures() and are not thread-safe. Classification runs in a thread
# pool, so each thread builds its own pair once and reuses it for every file —
# the same arrangement analyzer.py uses.
_thread_local = threading.local()


def _get_parser_and_query(grammar: str) -> tuple[Parser, Query]:
    """Return this thread's (Parser, Query) for a grammar, building it once."""
    cache: dict[str, tuple[Parser, Query]] | None = getattr(_thread_local, "cx_parsers", None)
    if cache is None:
        cache = {}
        _thread_local.cx_parsers = cache

    pair = cache.get(grammar)
    if pair is None:
        language = _LANGUAGES[grammar]
        parser = Parser(language)
        pair = (parser, language.query(_QUERY_SOURCE[grammar]))
        cache[grammar] = pair
    return pair


# ─────────────────────────────────────────────
# Public API
# ─────────────────────────────────────────────


def count_lines_of_code(source: str) -> int:
    """
    Non-blank line count.

    Comments are not stripped: doing it correctly needs a per-language pass,
    and doing it approximately would make the number wrong in ways nobody could
    predict from the label. Non-blank lines is a claim the reader can verify by
    opening the file.
    """
    return sum(1 for line in source.splitlines() if line.strip())


def _text(node: Any) -> str:
    return node.text.decode("utf-8", errors="ignore")


def _dotted_tail(node: Any) -> Any:
    """`a.b.C` → the `C` node. Anything else → the node itself."""
    for field in ("attribute", "property", "name"):
        child = node.child_by_field_name(field)
        if child is not None:
            return child
    return node


#: Function/arrow expressions have no `name` field — the name lives on the
#: construct they are assigned to, one level up.
_NAME_FROM_PARENT: dict[str, str] = {
    "variable_declarator": "name",
    "pair": "key",
    "assignment_expression": "left",
    "public_field_definition": "name",
    "field_definition": "name",
}


def _symbol_name(node: Any) -> str | None:
    """Declared name of a function/class node, or None if it is anonymous."""
    named = node.child_by_field_name("name")
    if named is not None:
        return _text(named)

    parent = node.parent
    field = _NAME_FROM_PARENT.get(parent.type) if parent is not None else None
    if field is None:
        return None
    target = parent.child_by_field_name(field)
    return _text(_dotted_tail(target)) if target is not None else None


def _symbol_kind(node: Any, grammar: str) -> str:
    if node.type in ("class_definition", "class_declaration"):
        return "class"
    if node.type == "method_definition":
        return "method"
    if grammar == "python":
        # A Python method is a function_definition inside a class body.
        block = node.parent
        if block is not None and block.parent is not None and block.parent.type == "class_definition":
            return "method"
    return "function"


def _class_bases(node: Any, grammar: str) -> list[str]:
    """Base-class names for `class X(Base)` / `class X extends Base`."""
    if grammar == "python":
        supers = node.child_by_field_name("superclasses")
        if supers is None:
            return []
        # keyword_argument is `metaclass=`/`total=`, not a base.
        return [_text(_dotted_tail(c)) for c in supers.named_children if c.type != "keyword_argument"]

    heritage = next((c for c in node.named_children if c.type == "class_heritage"), None)
    if heritage is None or not heritage.named_children:
        return []
    target = heritage.named_children[0]
    if target.type.endswith("_clause"):  # TS wraps in extends_clause; JS does not
        target = target.child_by_field_name("value") or (target.named_children[0] if target.named_children else None)
    return [_text(_dotted_tail(target))] if target is not None else []


# ─────────────────────────────────────────────
# Per-symbol semantics
# ─────────────────────────────────────────────
#
# A name and a line number say where a symbol is, not what it does. The parse
# tree already holds the author's own answer — docstring, signature, decorators —
# and we were walking past it. Everything below reads the nodes we already have;
# no second parse, no extra query.

#: Nodes to walk up through when looking for a JSDoc comment. `const f = () => {}`
#: puts the comment above the `lexical_declaration`, three levels off the arrow.
_DOC_ASCEND: frozenset[str] = frozenset(
    {
        "variable_declarator",
        "lexical_declaration",
        "variable_declaration",
        "export_statement",
        "expression_statement",
        "assignment_expression",
    }
)

#: Longest doc/signature kept. Docs go into a graph payload and then into an LLM
#: prompt; a multi-paragraph docstring belongs in neither.
MAX_DOC_CHARS = 200
MAX_SIGNATURE_CHARS = 160

_QUOTE_OPEN = re.compile(r"""^[rRbBuUfF]{0,2}('''|\"\"\"|'|")""")
_QUOTE_CLOSE = re.compile(r"""('''|\"\"\"|'|")$""")
_COMMENT_MARK = re.compile(r"^\s*(\*+|//+|#+)\s?")


def _clean_doc(raw: str | None) -> str | None:
    """First sentence of a docstring/JSDoc, quotes and comment markers removed."""
    if not raw:
        return None
    text = _QUOTE_CLOSE.sub("", _QUOTE_OPEN.sub("", raw.strip()))
    text = re.sub(r"\*+/$", "", re.sub(r"^/\*+", "", text.strip()))
    # `@param`/`@returns` lines are structure, not a summary of what it does.
    lines = [_COMMENT_MARK.sub("", line).strip() for line in text.splitlines()]
    body = " ".join(line for line in lines if line and not line.startswith("@")).strip()
    if not body:
        return None
    first = re.split(r"(?<=[.!?])\s", body, maxsplit=1)[0]
    if len(first) <= MAX_DOC_CHARS:
        return first.strip() or None
    return first[:MAX_DOC_CHARS].strip() + "…"


def _doc(node: Any, grammar: str) -> str | None:
    """The symbol's own description: Python docstring, or the JSDoc above it."""
    if grammar == "python":
        body = node.child_by_field_name("body")
        if body is None or not body.named_children:
            return None
        first = body.named_children[0]
        if first.type == "expression_statement" and first.named_children:
            first = first.named_children[0]
        return _clean_doc(_text(first)) if first.type == "string" else None

    current = node
    while current is not None:
        previous = _skip_decorators(current.prev_sibling)
        if previous is not None and previous.type == "comment":
            return _clean_doc(_text(previous))
        parent = current.parent
        current = parent if parent is not None and parent.type in _DOC_ASCEND else None
    return None


#: Header lines that say nothing about what a file does, dropped one by one:
#: shebangs, encoding lines, lint and tooling pragmas.
_PRAGMA_LINE = re.compile(
    r"^\s*#!|-\*-\s*coding|eslint|prettier-ignore|@ts-|tslint|jshint|istanbul|biome-ignore|@flow\b|"
    r"\bnoqa\b|pylint|\bmypy:|type:\s*ignore|\bvim:",
    re.IGNORECASE,
)
#: A comment block that is a license, skipped whole: its other lines ("WITHOUT
#: WARRANTIES ...") would otherwise read as a description.
_LICENSE_BLOCK = re.compile(r"copyright|\blicen[cs]e|spdx-|all rights reserved|permission is hereby granted", re.I)


def _is_string_statement(node: Any) -> bool:
    """A Python docstring, or a JS directive such as "use client"."""
    return node.type == "expression_statement" and bool(node.named_children) and node.named_children[0].type == "string"


def _file_doc(root: Any, grammar: str) -> str | None:
    """What the file says it is for (T33), first sentence.

    A Python module docstring, else the first comment block above the first
    statement that isn't a license, lint or tooling header. JS directives
    ("use client") don't end the header. Consecutive line comments form one block.
    """
    blocks: list[list[str]] = []
    last_row = -2
    # By index: `named_children` would build a node for every top-level statement,
    # and the header ends at the first one.
    for index in range(root.named_child_count):
        child = root.named_child(index)
        if child.type == "comment":
            if child.start_point[0] > last_row + 1 or not blocks:
                blocks.append([])
            blocks[-1].append(_text(child))
            last_row = child.end_point[0]
            continue
        if _is_string_statement(child):
            if grammar == "python":
                return _clean_doc(_text(child.named_children[0]))
            continue  # "use client" / "use strict"
        break
    for block in blocks:
        lines = [line for comment in block for line in comment.splitlines() if not _PRAGMA_LINE.search(line)]
        text = "\n".join(lines)
        if text.strip() and not _LICENSE_BLOCK.search(text):
            cleaned = _clean_doc(text)
            if cleaned:
                return cleaned
    return None


def _skip_decorators(node: Any) -> Any:
    """Walk back past `@dec()` siblings — in JS/TS they sit between the doc and the symbol."""
    while node is not None and node.type == "decorator":
        node = node.prev_sibling
    return node


def _signature(node: Any) -> str | None:
    """`(a, b=1) -> int`, whitespace-normalized. None for classes and bare arrows."""
    params = node.child_by_field_name("parameters") or node.child_by_field_name("parameter")
    if params is None:
        return None
    signature = _text(params)
    returns = node.child_by_field_name("return_type")
    if returns is not None:
        # Python's field is the type itself; TS wraps it in `: T`.
        signature += f" -> {_text(returns).lstrip(': ').strip()}"
    signature = re.sub(r"\s+", " ", signature).strip()
    if len(signature) <= MAX_SIGNATURE_CHARS:
        return signature or None
    return signature[:MAX_SIGNATURE_CHARS] + "…"


def _decorators(node: Any, grammar: str) -> list[str]:
    """Decorator source texts, `@` included — a route decorator is a fact about behavior."""
    if grammar == "python":
        parent = node.parent
        if parent is None or parent.type != "decorated_definition":
            return []
        return [_text(c) for c in parent.children if c.type == "decorator"]

    # JS/TS put decorators before the symbol as siblings, not inside it.
    found: list[str] = []
    previous = node.prev_sibling
    while previous is not None and previous.type == "decorator":
        found.insert(0, _text(previous))
        previous = previous.prev_sibling
    return found


#: `router = APIRouter(prefix="/users")` (FastAPI) or `bp = Blueprint(..., url_prefix="/auth")`
#: (Flask): every route on that router is served under the prefix.
_ROUTER_ASSIGNMENT = re.compile(
    rb"^[ \t]*(\w+)[ \t]*(?::[^=\n]*)?=[ \t]*(?:[\w.]+\.)?(APIRouter|Blueprint)[ \t]*\(", re.MULTILINE
)
_ROUTER_PREFIX_ARGUMENT = {
    b"APIRouter": re.compile(rb"""\bprefix\s*=\s*(["'])([^"'\n]*)\1"""),
    b"Blueprint": re.compile(rb"""\burl_prefix\s*=\s*(["'])([^"'\n]*)\1"""),
}
#: The router a route decorator belongs to: `@router.get(` → router.
_ROUTE_OWNER = re.compile(r"@(\w+)\.(?:get|post|put|patch|delete|head|options)\s*\(", re.IGNORECASE)


def _call_arguments(source: bytes, start: int, limit: int = 4_000) -> bytes:
    """A call's argument text, from just past its `(` to the matching `)` (at most `limit` bytes)."""
    depth, quote, index = 1, 0, start
    end = min(len(source), start + limit)
    while index < end:
        char = source[index]
        if quote:
            if char == 0x5C:  # a backslash escapes the next character
                index += 1
            elif char == quote:
                quote = 0
        elif char in (0x22, 0x27):  # " '
            quote = char
        elif char in (0x28, 0x5B, 0x7B):  # ( [ {
            depth += 1
        elif char in (0x29, 0x5D, 0x7D):  # ) ] }
            depth -= 1
            if depth == 0:
                return source[start:index]
        index += 1
    return source[start:end]


def _router_prefixes(source: bytes) -> dict[str, str]:
    """Router variable -> the prefix its routes are served under, for routers made in this file."""
    prefixes: dict[str, str] = {}
    for match in _ROUTER_ASSIGNMENT.finditer(source):
        found = _ROUTER_PREFIX_ARGUMENT[match.group(2)].search(_call_arguments(source, match.end()))
        if found and found.group(2):
            prefixes[match.group(1).decode("utf-8", "ignore")] = found.group(2).decode("utf-8", "ignore")
    return prefixes


def _attach_route_prefixes(records: list[dict[str, Any]], source: bytes) -> None:
    """Give each route handler on a prefixed router `route_prefix`, so `GET /` on the users
    router reads `GET /users/` the way FastAPI serves it, not the same as the items router's."""
    if b"APIRouter" not in source and b"Blueprint" not in source:
        return
    prefixes = _router_prefixes(source)
    if not prefixes:
        return
    for record in records:
        for decorator in record["decorators"]:
            owner = _ROUTE_OWNER.match(decorator)
            if owner and owner.group(1) in prefixes:
                record["route_prefix"] = prefixes[owner.group(1)]
                break


def _innermost(spans: list[tuple[int, int, dict[str, Any]]], positions: list[int]) -> list[dict[str, Any] | None]:
    """For each position (ascending), the record of the innermost span holding it, or None.

    `spans` are (start, end, record), sorted by start then widest first, and nest
    like the tree they come from. After popping the spans that ended, the top of
    the stack is the most recently opened span still open, so it is the innermost.
    """
    owners: list[dict[str, Any] | None] = []
    open_spans: list[tuple[int, int, dict[str, Any]]] = []
    next_span = 0
    for position in positions:
        while next_span < len(spans) and spans[next_span][0] <= position:
            open_spans.append(spans[next_span])
            next_span += 1
        while open_spans and open_spans[-1][1] <= position:
            open_spans.pop()
        owners.append(open_spans[-1][2] if open_spans else None)
    return owners


# ─────────────────────────────────────────────
# Call sites (the tour's call traces)
# ─────────────────────────────────────────────
#
# `callees` names what a symbol calls. The tour's call street (rune/tour/calls.py)
# also needs where (the line a step cites), how (in a thread, after the response,
# on an error path), and the functions handed over instead of called:
# `_run_sync(clone_repo, url)` runs `clone_repo` but never writes `clone_repo(`.
# The rules are the prototype's (docs/mockups/tools/extract_calls.py; spec
# 2026-11-23 §5, R2-R4, R10), read from this parse instead of a second one.
#
# Each record gets `sites`, in source order (a call, then the names passed to it):
#
#     [name, line, flags]               a call
#     [name, line, flags, tag]          a tagged call or reference
#     [name, line, flags, tag, via]     a reference passed to `via` (tag "via", or
#                                       "error" when that happens on an error path)
#
# `line` is the name's line. `flags` is SITE_BARE (no receiver: `name()`,
# `run(name)`) | SITE_REF (passed by name, not called here; Python only). `tag` is
# thread | after | background | before | later | error | via, or absent. A call to
# a PLUMBING name is not recorded (R10); the function handed to it is.

#: Runner name -> (position of the function argument, tag).
RUNNERS: dict[str, tuple[int, str]] = {
    "_run_sync": (0, "thread"),  # alias of rune.utils.run_sync
    "run_sync": (0, "thread"),
    "to_thread": (0, "thread"),
    "submit": (0, "thread"),
    "run_in_executor": (1, "thread"),
    "add_task": (0, "after"),
    "create_task": (0, "background"),
    "ensure_future": (0, "background"),
    "Depends": (0, "before"),
}
#: Runners that take the function as a keyword argument: name -> (keyword, tag).
RUNNER_KEYWORDS: dict[str, tuple[str, str]] = {"Thread": ("target", "thread"), "Timer": ("function", "thread")}
#: Wrap a function for later. Inside a runner they take its tag; on their own, "later".
WRAPPERS: frozenset[str] = frozenset({"partial", "wrap"})
#: Plumbing, not work: a call to one of these is never a site; the function it is given is (R10).
PLUMBING: frozenset[str] = frozenset(RUNNERS) | frozenset(RUNNER_KEYWORDS) | WRAPPERS
#: Passing a function to these inspects it; it doesn't call it.
NOT_A_CALL: frozenset[str] = frozenset(
    [
        "isinstance",
        "issubclass",
        "hasattr",
        "getattr",
        "setattr",
        "delattr",
        "type",
        "id",
        "repr",
        "str",
        "len",
        "print",
        "callable",
        "vars",
        "dir",
        "cast",
        "TypeVar",
    ]
)

SITE_BARE = 1
SITE_REF = 2

_RECEIVER_PARENTS = ("attribute", "member_expression")
_BOUNDARY, _ERROR_PATH, _DECORATOR = 0, 1, 2


def _site(name: str, line: int, flags: int, tag: str | None = None, via: str | None = None) -> list[Any]:
    if via is not None:
        return [name, line, flags, tag, via]
    if tag is not None:
        return [name, line, flags, tag]
    return [name, line, flags]


def _call_regions(nodes_by_name: dict[str, list[Any]], positions: list[int]) -> list[tuple[bool, Any]] | None:
    """For each position (ascending): (on an error path, the decorator it sits in or None).

    The prototype walked up from every call to the first function boundary (def,
    lambda, class, any JS function), noting an except/catch clause (R4) or a
    decorator on the way. Boundaries, error clauses and decorators all come from
    the query and nest like the tree, so one sweep over their spans answers it for
    every call. None when the file has neither: then no call is either.
    """
    errors = nodes_by_name.get("err", [])
    decorators = nodes_by_name.get("deco", [])
    if not errors and not decorators:
        return None
    regions = [
        (node.start_byte, node.end_byte, _BOUNDARY, node)
        for key in ("f", "cls", "lam")
        for node in nodes_by_name.get(key, [])
    ]
    regions += [(node.start_byte, node.end_byte, _ERROR_PATH, node) for node in errors]
    regions += [(node.start_byte, node.end_byte, _DECORATOR, node) for node in decorators]
    regions.sort(key=lambda region: (region[0], -region[1]))

    status: list[tuple[bool, Any]] = []
    stack: list[tuple[int, int, int, Any]] = []
    next_region = 0
    for position in positions:
        while next_region < len(regions) and regions[next_region][0] <= position:
            region = regions[next_region]
            next_region += 1
            # Whatever ended before this region starts is not around it.
            while stack and stack[-1][1] <= region[0]:
                stack.pop()
            stack.append(region)
        while stack and stack[-1][1] <= position:
            stack.pop()
        error, decorator = False, None
        for _start, _end, kind, node in reversed(stack):
            if kind == _BOUNDARY:
                break
            if kind == _ERROR_PATH:
                error = True
            elif decorator is None:
                decorator = node
        status.append((error, decorator))
    return status


def _positional_index(arguments: Any, child: Any) -> int | None:
    """`child`'s position among the positional arguments; None past a `*`/`**` splat."""
    target = child.id
    index = 0
    for argument in arguments.named_children:
        kind = argument.type
        if kind == "keyword_argument" or kind == "comment":
            continue
        if kind == "list_splat" or kind == "dictionary_splat":
            return None
        if argument.id == target:
            return index
        index += 1
    return None


def _argument_refs(
    call: Any, name: str, context: str | None, error: bool, decorated: bool, line: int, at: int, source: bytes | None
) -> list[list[Any]]:
    """The functions passed by name in a Python call's arguments (R2, R3, R10).

    A runner's function argument takes the runner's tag; a wrapper's takes the tag
    of the runner around it, else "later"; a bare name passed to any other callee
    is "via" it (attribute references count only for runners and wrappers). On an
    error path every reference is "error"; in a route decorator, `Depends`'s is
    "before". `line` is the callee name's line and `at` its byte, which give each
    reference's line without building a Point per node.
    """
    arguments = call.child_by_field_name("arguments")
    if arguments is None or arguments.type != "argument_list":
        return []
    keyword = RUNNER_KEYWORDS.get(name)
    runner = RUNNERS.get(name)
    wrapper = name in WRAPPERS
    special = keyword is not None or runner is not None or wrapper
    if not special and name in NOT_A_CALL:
        return []

    refs: list[list[Any]] = []
    position = 0
    after_splat = False
    for child in arguments.named_children:
        kind = child.type
        if kind == "keyword_argument":
            if runner is not None or wrapper:
                continue  # they take the function by position
            if keyword is not None:
                keyword_name = child.child_by_field_name("name")
                if keyword_name is None or _text(keyword_name) != keyword[0]:
                    continue
            value = child.child_by_field_name("value")
            if value is None:
                continue
            value_kind = value.type
        elif kind == "comment":
            continue
        elif kind == "list_splat" or kind == "dictionary_splat":
            after_splat = True
            continue
        else:
            index = None if after_splat else position
            position += 1
            if keyword is not None:
                continue  # Thread/Timer take the function by keyword
            if (runner is not None and index != runner[0]) or (wrapper and index != 0):
                continue
            value, value_kind = child, kind

        if value_kind == "identifier":
            ref_name, flags = _text(value), SITE_REF | SITE_BARE
        elif value_kind == "attribute" and special:
            attribute = value.child_by_field_name("attribute")
            if attribute is None:
                continue
            ref_name, flags = _text(attribute), SITE_REF
        else:
            continue

        via = None
        if keyword is not None:
            tag: str | None = keyword[1]
        elif runner is not None:
            tag = runner[1]
        elif wrapper:
            tag = context or "later"
        else:
            tag, via = "via", name
        if decorated:
            tag = "before"  # only `Depends` is read inside a decorator
        elif error:
            tag = "error"
        ref_line = value.start_point[0] + 1 if source is None else line + source.count(b"\n", at, value.start_byte)
        refs.append(_site(ref_name, ref_line, flags, tag, via))
    return refs


#: Calls that hand their own argument calls a tag (prototype: `runner_context`).
_CONTEXT_NAMES: frozenset[str] = frozenset(RUNNERS) | WRAPPERS


def _record_call_sites(
    nodes_by_name: dict[str, list[Any]],
    grammar: str,
    spans: list[tuple[int, int, dict[str, Any]]],
    calls: list[Any],
    positions: list[int],
    names: list[str],
    parents: list[Any],
    bares: list[bool],
    owners: list[dict[str, Any] | None],
    source: bytes | None,
) -> None:
    """Fill each record's `sites` from the `@callee` captures (see "Call sites").

    A call belongs to the record that owns its name, as in `callees`, except inside
    a Python decorator: there only `Depends(...)` counts, and it belongs to the
    decorated function, as "before". Sites go in the order the prototype read them
    (each call, outer before inner, then what was passed to it), so its tie-breaks
    carry over. `source` is the parsed bytes: lines come from counting newlines in
    it, which is several times cheaper than a tree-sitter Point per call.
    """
    python = grammar == "python"
    regions = _call_regions(nodes_by_name, positions)
    count = len(calls)

    # The callee name's line, one sweep over the sorted positions.
    if source is not None:
        lines: list[int] = []
        line, previous = 1, 0
        for position in positions:
            line += source.count(b"\n", previous, position)
            previous = position
            lines.append(line)
    else:
        lines = [call.start_point[0] + 1 for call in calls]

    def call_node(index: int) -> Any:
        """The call itself: the parent of `name` in `name()`, one more up for `obj.name()`."""
        parent = parents[index]
        return parent if bares[index] or parent is None else parent.parent

    # Runner context only reaches calls inside a runner's or wrapper's argument
    # list, so only calls within the span of one ever look it up.
    name_by_call: dict[int, str] = {}
    contexts: dict[int, str | None] = {}
    may_have_context = bytearray(count)
    if python:
        for index in range(count):
            if names[index] in _CONTEXT_NAMES:
                outer = call_node(index)
                if outer is None:
                    continue
                name_by_call[outer.id] = names[index]
                stop = bisect_left(positions, outer.end_byte, index + 1)
                may_have_context[index + 1 : stop] = b"\x01" * (stop - index - 1)

    def context_of(node: Any) -> str | None:
        """The tag a call gets from being a runner's (or wrapper's) function argument."""
        key = node.id
        if key in contexts:
            return contexts[key]
        context = None
        holder = node.parent
        if holder is not None and holder.type == "argument_list":
            outer = holder.parent
            if outer is not None and outer.type == "call":
                outer_name = name_by_call.get(outer.id)
                runner = RUNNERS.get(outer_name) if outer_name is not None else None
                if runner is not None:
                    if _positional_index(holder, node) == runner[0]:
                        context = runner[1]
                elif outer_name in WRAPPERS and _positional_index(holder, node) == 0:
                    context = context_of(outer) or "later"
        contexts[key] = context
        return context

    # Calls in a decorator belong to the function it decorates (or are skipped).
    decorated_owner: dict[int, dict[str, Any] | None] = {}
    if regions is not None:
        pending: list[tuple[int, int]] = []
        for index, (_error, decorator) in enumerate(regions):
            if decorator is None:
                continue
            holder = decorator.parent
            definition = holder.child_by_field_name("definition") if holder is not None else None
            if definition is not None and definition.type == "function_definition":
                pending.append((definition.start_byte, index))
        pending.sort()
        for (_start, index), owner in zip(pending, _innermost(spans, [start for start, _ in pending]), strict=True):
            decorated_owner[index] = owner

    plumbing = PLUMBING
    entries: list[tuple[int, int, int, dict[str, Any], list[list[Any]]]] = []
    for index in range(count):
        error, decorator = regions[index] if regions is not None else (False, None)
        owner = owners[index] if decorator is None else decorated_owner.get(index)
        if owner is None:
            continue
        node = parents[index]  # call_node(index), inlined: this loop runs once per call
        if node is not None and not bares[index]:
            node = node.parent
        if node is None:
            continue
        name = names[index]
        line = lines[index]
        flags = SITE_BARE if bares[index] else 0
        items: list[list[Any]] = []
        if decorator is not None:
            context = context_of(node) if may_have_context[index] else None
            if context == "before" and name not in plumbing:
                items.append(_site(name, line, flags, "before"))
            if name == "Depends":
                items += _argument_refs(node, name, context, False, True, line, positions[index], source)
        else:
            # On an error path every tag is "error", so the runner context can't matter.
            context = context_of(node) if may_have_context[index] and not error else None
            if name not in plumbing:
                items.append(_site(name, line, flags, "error" if error else context))
            if python:
                items += _argument_refs(node, name, context, error, False, line, positions[index], source)
        if items:
            entries.append((node.start_byte, -node.end_byte, index, owner, items))

    entries.sort(key=lambda entry: (entry[0], entry[1], entry[2]))
    for _start, _end, _index, owner, items in entries:
        owner["sites"].extend(items)


def _extract_symbols(
    nodes_by_name: dict[str, list[Any]], grammar: str, source: bytes | None = None
) -> list[dict[str, Any]]:
    """
    Turn `@f`/`@cls`/`@callee` captures into symbol records, each carrying the
    bare callee names appearing inside its span, and its call sites (`sites`, see
    "Call sites" above).

    Anonymous functions are dropped as *nodes* but not as context: a call inside
    an unnamed callback attributes to the nearest named ancestor, which is the
    function a reader would say makes the call.

    `source` is the bytes that were parsed; with it, site lines come from counting
    newlines instead of a Point per node.
    """
    symbol_nodes = sorted(
        nodes_by_name.get("f", []) + nodes_by_name.get("cls", []),
        key=lambda n: (n.start_byte, -n.end_byte),
    )

    records: dict[int, dict[str, Any]] = {}
    for node in symbol_nodes:
        if len(records) >= MAX_SYMBOLS_PER_FILE:
            break
        name = _symbol_name(node)
        if not name:
            continue
        kind = _symbol_kind(node, grammar)
        record: dict[str, Any] = {
            "name": name,
            "kind": kind,
            "line": node.start_point[0] + 1,
            "end_line": node.end_point[0] + 1,
            "callees": [],
            # The subset called bare, `name()`, at least once; the rest only on a receiver,
            # `obj.name()`. A receiver has a type we don't infer, so symbol_graph lets only a
            # bare call fall back to a repo-wide match (T30).
            "bare_callees": [],
            "doc": _doc(node, grammar),
            "signature": _signature(node),
            "decorators": _decorators(node, grammar),
            "is_async": any(c.type == "async" for c in node.children),
            "sites": [],
        }
        if kind == "class":
            record["bases"] = _class_bases(node, grammar)
        records[node.id] = record

    if grammar == "python" and source is not None:
        _attach_route_prefixes(list(records.values()), source)

    # Each call and each branch belongs to the innermost named symbol around it. Symbol
    # spans nest, so one sweep over sorted spans finds it; this replaced a walk up the
    # parent chain from every capture, which took 13 of the 19 s React spent here.
    spans = sorted(
        ((node.start_byte, node.end_byte, records[node.id]) for node in symbol_nodes if node.id in records),
        key=lambda span: (span[0], -span[1]),
    )

    # Source order, explicitly: tree-sitter's capture order drifts once a parser has been
    # reused (the same file gave ['helper', 'get', ...] or ['helper', 'clone_repo', ...]),
    # and symbol_graph keeps the first MAX_EXTERNAL_CALLS unresolved names in this order.
    calls = sorted(nodes_by_name.get("callee", []), key=lambda node: node.start_byte)
    positions = [call.start_byte for call in calls]
    owners = _innermost(spans, positions)
    names: list[str] = []
    parents: list[Any] = []
    bares: list[bool] = []
    seen: dict[int, set[str]] = {}
    seen_bare: dict[int, set[str]] = {}
    for call, owner in zip(calls, owners, strict=True):
        # `@callee` is the identifier itself (bare call) or the tail of `obj.name`.
        name = _text(call)
        parent = call.parent
        is_bare = parent is None or parent.type not in _RECEIVER_PARENTS
        names.append(name)
        parents.append(parent)
        bares.append(is_bare)
        if owner is None:
            continue
        named = seen.setdefault(id(owner), set())
        if name not in named:
            named.add(name)
            owner["callees"].append(name)
        if is_bare:
            bare = seen_bare.setdefault(id(owner), set())
            if name not in bare:
                bare.add(name)
                owner["bare_callees"].append(name)

    if spans:
        _record_call_sites(nodes_by_name, grammar, spans, calls, positions, names, parents, bares, owners, source)

    # Per-symbol McCabe (T33): 1 + the branches whose innermost enclosing named symbol
    # this is. A branch inside a nested function counts for that function only; one
    # outside every symbol counts for the file alone. So the symbols' branches plus the
    # top-level ones are the file's count.
    for _start, _end, record in spans:
        record["complexity"] = 1
    branch_starts = sorted(branch.start_byte for branch in nodes_by_name.get("b", []))
    for owner in _innermost(spans, branch_starts):
        if owner is not None:
            owner["complexity"] += 1

    return list(records.values())


def _capture_counts(source: str, ext: str, with_symbols: bool = False) -> dict[str, Any] | None:
    """
    Count `@b` (branch) and `@f` (function) captures in one parse, or None if
    this language has no parser / the file is too large to be worth parsing.

    With `with_symbols=True` the same parse also yields a `symbols` list — the
    named functions/classes and the calls inside them. The counts are identical
    either way; the extra captures only feed the symbol records.
    """
    grammar = _EXT_GRAMMAR.get(ext.lower())
    if grammar is None:
        return None

    encoded = source.encode("utf-8", errors="ignore")
    if not encoded.strip():
        return {"b": 0, "f": 0, "symbols": []} if with_symbols else {"b": 0, "f": 0}
    if len(encoded) > MAX_PARSE_BYTES:
        return None

    try:
        parser, query = _get_parser_and_query(grammar)
        tree = parser.parse(encoded)
        # A tree with errors still yields usable counts for the parts that did
        # parse — tree-sitter recovers locally rather than giving up on the
        # file. An undercount beats refusing to measure the file at all.
        captures = query.captures(tree.root_node)
        # 0.23+ returns {capture_name: [nodes]}; older bindings a list of tuples.
        # Symbol extraction needs the nodes, so both branches keep them.
        if isinstance(captures, dict):
            nodes_by_name = captures
        else:
            nodes_by_name = {}
            for node, name in captures:
                nodes_by_name.setdefault(name, []).append(node)

        result: dict[str, Any] = {
            "b": len(nodes_by_name.get("b", [])),
            "f": len(nodes_by_name.get("f", [])),
        }
        if with_symbols:
            result["symbols"] = _extract_symbols(nodes_by_name, grammar, encoded)
            result["doc"] = _file_doc(tree.root_node, grammar)
        return result
    except Exception as e:  # pragma: no cover — grammar/ABI failures only
        logger.debug(f"complexity: parse failed for '{ext}' file: {e}")
        return None


def cyclomatic_complexity(source: str, ext: str) -> int | None:
    """
    McCabe complexity for one file, or None if this language has no parser.

    None is meaningful — it is how the caller learns to mark the file
    `size_fallback` instead of publishing a fabricated 1.
    """
    counts = _capture_counts(source, ext)
    return None if counts is None else counts["b"] + 1


def function_count(source: str, ext: str) -> int | None:
    """
    Number of functions defined in one file, or None if this language has no
    parser. Methods and arrow functions count; see the query comments.
    """
    counts = _capture_counts(source, ext)
    return None if counts is None else counts["f"]


def file_complexity(source: str, path: str, with_symbols: bool = False) -> dict[str, Any]:
    """
    Complexity metrics for one file's source.

    Returns `{loc, complexity, functions, complexity_source}` where
    `complexity_source` is either `"cyclomatic"` (measured) or
    `"size_fallback"` (no parser for this language, or the file was too large).
    On a fallback, `complexity` and `functions` are None rather than a guess, so
    a consumer can render them as "unknown" instead of silently mixing units
    into a complexity scale.

    With `with_symbols=True` a fifth key `symbols` carries this file's named
    functions/classes and the calls inside them — empty on a fallback, for the
    same reason `complexity` is None there: we did not read the file.
    """
    _, ext = os.path.splitext(path)
    loc = count_lines_of_code(source)
    counts = _capture_counts(source, ext, with_symbols=with_symbols)

    result = {
        "loc": loc,
        "complexity": None if counts is None else counts["b"] + 1,
        "functions": None if counts is None else counts["f"],
        "complexity_source": "size_fallback" if counts is None else "cyclomatic",
    }
    if with_symbols:
        result["symbols"] = [] if counts is None else counts["symbols"]
        # The file's own description (docstring / header comment), when it has one (T33).
        result["doc"] = None if counts is None else counts.get("doc")
    return result
