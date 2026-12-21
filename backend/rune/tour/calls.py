"""
tour/calls.py — call traces for the tour (CALLS v1).

Two tour scenes read this: the call street (follow one request, function by
function) and "what stands on it" (every caller of a function, up to the
endpoints). It is built once, during analysis, from the call sites complexity.py
records in the pipeline's own parse: the clone may be gone by the time anyone
opens the tour, and a second parse of every file would double the classify stage.

A port of the prototype extractor (docs/mockups/tools/extract_calls.py) without
its mockup-only parts (stages, size policies, the hand check). The rules are the
spec's (docs/superpowers/specs/2026-11-23-tour-depth-recall-mockup-design.md §5-7,
R1-R11):

- Names resolve like symbol_graph's `resolve`: the same file, then an imported
  file (functions only), then a unique repo-wide definition for a bare name in the
  caller's language family, so a street and the knowledge graph agree. Functions
  passed as arguments use only the first two steps (R2): a local variable named
  like a function would otherwise become an edge that isn't there.
- An unresolved call is a gap only if the repo could have meant one of its own
  symbols (R5, R11). Library calls are not gaps.
- Test files are left out of traces, callers and files (R7).
- A route is walked depth first in call-site order. A call into another file is a
  block; a same-file function is one only when it leads to a cross-file call (R1),
  else it folds into its caller (`i`). Classes it builds are listed, not drawn
  (`m`, R9). A function already expanded in the trace is drawn once more as "same
  as above" (`rep`, R8); recursion is a back-edge (`b`). Functions given to
  `Depends` go in the `before` lot, to `add_task` in the `after` lot. At most
  MAX_ROUTE_BLOCKS blocks are drawn (`capped`); `total` (happy path) and `errors`
  count all of them, the cut ones too.

The result, indexes into `files` and `syms`:

    {v: 1, sha, truncated?: true,
     files:  [{p, n /*lines*/, imp /*importing file idxs, tests excluded*/}],
     syms:   [{f, n, k, l, e, sig?, doc?, h? /*"GET /x"*/, imp? /*1: important*/}],
     calls:  [[from, to, [lines], tag|null, via|null]],
     gaps:   {"<sym idx>": [names it calls that we couldn't follow]},
     routes: [{r, h, before: [node], tree: node, after: [node + from], capped, total, errors}],
     stats:  {symbols, calls, routes, files}}
    node = {s, l? /*call lines*/, t? /*tag*/, v? /*via*/, k?: [node] /*blocks*/,
            i?: [leaf] /*folded calls*/, m?: [leaf] /*classes built*/,
            g? /*gap count*/, b?: 1 /*back-edge*/, rep?: 1 /*same as above*/}
    leaf = {s, l, t?, v?}; an `after` node also carries `from` (the caller's sym idx)
"""

from __future__ import annotations

import builtins
import json
from collections import Counter
from collections.abc import Collection, Iterable, Mapping
from typing import Any, NamedTuple

from rune.classifier import _TEST_PATTERNS, _matches_patterns
from rune.complexity import PLUMBING, SITE_BARE, SITE_REF
from rune.symbol_graph import _language_family, http_route, module_level_functions

CALLS_VERSION = 1

#: Blocks drawn per route (spec §5 step 6). Past this a street is unreadable.
MAX_ROUTE_BLOCKS = 200

# Whole-repo caps. Past any of them the result keeps the most useful part and
# says `truncated: true`; there is no limit on repo size upstream. The blob is
# stored compressed but served as plain JSON and parsed in the browser. Measured
# per item on CodeKAVI and on a 1,500-file stdlib + JS corpus: a symbol 115-160
# bytes, a call link ≈30 (1.5-2 per symbol), a file ≈70, a drawn block ≈70 with
# its folded and made leaves. CodeKAVI itself is 0.31 MB: 1,146 symbols, 1,658
# links, 30 routes, ≈900 blocks.
#
#: Symbols in `syms` (the plan's ~8k): ≈1.3 MB with their links, and more than a
#: street picker or a stands-on stack can show anyway. Kept first: the route
#: handlers, then what they reach (nearest first, so every street keeps its first
#: steps), then the most connected.
MAX_SYMBOLS = 8_000
#: Files in `files`, ≤0.6 MB. Kept first: files holding kept symbols (never more
#: than MAX_SYMBOLS), then the most imported.
MAX_FILES = 8_000
#: Blocks drawn over all routes, ≈2.8 MB. Up to 200 routes keep 200 blocks each;
#: more routes share it equally, at least MIN_ROUTE_BLOCKS each.
MAX_TOTAL_ROUTE_BLOCKS = 40_000
MIN_ROUTE_BLOCKS = 10
#: Steps spent counting `total` and `errors`, over all routes and per route
#: (never under MAX_ROUTE_BLOCKS). Counting walks a whole street, so a monolith
#: whose handlers reach everything stops here, about a second of Python at most
#: (CodeKAVI takes ≈900 steps); a route that runs out keeps its lower bound.
MAX_COUNT_STEPS = 1_000_000
MAX_ROUTE_COUNT = 10_000
#: The plan's ~4 MB, on the serialized result. If the caps above still add up to
#: more, one scale factor shrinks them all and the result is rebuilt.
MAX_BYTES = 4_000_000
_MAX_ATTEMPTS = 6

#: Receiver calls with these names are almost always on builtins (dict.get,
#: list.append), so an unresolved one is not a gap even if a repo class happens to
#: define the name (R11).
COMMON_METHODS: frozenset[str] = frozenset(
    [
        "get",
        "set",
        "put",
        "update",
        "items",
        "keys",
        "values",
        "append",
        "extend",
        "insert",
        "pop",
        "add",
        "remove",
        "discard",
        "clear",
        "copy",
        "join",
        "split",
        "rsplit",
        "strip",
        "lstrip",
        "rstrip",
        "lower",
        "upper",
        "format",
        "replace",
        "startswith",
        "endswith",
        "find",
        "index",
        "count",
        "read",
        "write",
        "close",
        "open",
        "run",
        "sort",
        "encode",
        "decode",
        "setdefault",
        "info",
        "debug",
        "warning",
        "error",
        "exception",
        "critical",
        "log",
        "map",
        "filter",
        "then",
        "catch",
        "push",
        "slice",
        "includes",
        "has",
        "delete",
        "test",
        "match",
        "search",
        "sub",
        "group",
        "exists",
        "mkdir",
        "unlink",
        "send",
        "emit",
    ]
)


#: Functions a bare call in that language family reaches without an import. An unresolved
#: bare call to one is the language's, not a gap, whatever the repo names its own symbols.
_BUILTINS: dict[str, frozenset[str]] = {
    "python": frozenset(name for name in dir(builtins) if not name.startswith("_")),
    "js": frozenset(
        [
            "parseInt",
            "parseFloat",
            "isNaN",
            "isFinite",
            "setTimeout",
            "setInterval",
            "clearTimeout",
            "clearInterval",
            "requestAnimationFrame",
            "cancelAnimationFrame",
            "queueMicrotask",
            "structuredClone",
            "fetch",
            "require",
            "encodeURIComponent",
            "decodeURIComponent",
            "encodeURI",
            "decodeURI",
            "atob",
            "btoa",
            "alert",
            "confirm",
            "prompt",
            "Number",
            "String",
            "Boolean",
            "Array",
            "Object",
            "Promise",
            "Symbol",
            "BigInt",
            "Date",
            "RegExp",
            "Error",
            "TypeError",
            "RangeError",
            "SyntaxError",
            "Map",
            "Set",
            "WeakMap",
            "WeakSet",
            "WeakRef",
            "URL",
            "URLSearchParams",
            "Headers",
            "Request",
            "Response",
            "FormData",
            "Blob",
            "File",
            "AbortController",
            "TextEncoder",
            "TextDecoder",
            "Intl",
            "Proxy",
            "Reflect",
        ]
    ),
}


class _Symbol(NamedTuple):
    file: str
    kind: str
    record: dict[str, Any]


class _Resolver:
    """The symbol table and name matcher symbol_graph.build_symbol_graph builds.

    `resolve` is that function's nested `resolve()` verbatim (it can't be imported
    from there). Test files stay in the table, as there: a test defining a
    function's name makes a repo-wide match ambiguous.
    """

    def __init__(self, symbols_by_file: Mapping[str, list[dict[str, Any]]], adjacency: dict[str, list[str]]):
        self.nodes: dict[str, _Symbol] = {}
        self.by_file_name: dict[tuple[str, str], str] = {}
        self.by_name: dict[str, list[str]] = {}
        self.family: dict[str, str | None] = {}
        self.adjacency = adjacency
        #: Per Python file, names a receiver call there can't mean (symbol_graph's rule).
        self.module_functions: dict[str, frozenset[str]] = {}
        for path in sorted(symbols_by_file):
            # Symbols only come from files a grammar parsed, whose extension names
            # their language exactly as the profile would.
            self.family[path] = _language_family(path, {})
            self.module_functions[path] = module_level_functions(path, symbols_by_file[path])
            for symbol in symbols_by_file[path]:
                name = symbol.get("name")
                if not name:
                    continue
                node_id = f"{path}::{name}"
                if node_id in self.nodes:
                    continue  # first definition wins, as in symbol_graph
                self.nodes[node_id] = _Symbol(path, symbol.get("kind", "function"), symbol)
                self.by_file_name[(path, name)] = node_id
                self.by_name.setdefault(name, []).append(node_id)
        self._near: dict[str, set[str]] = {}

    def target(
        self, name: str, path: str, flags: int, tag: str | None, tests: frozenset[str]
    ) -> tuple[str | None, bool]:
        """Where one call site in `path` goes: (symbol id, or None and whether that's a gap)."""
        if name not in self.by_name:
            return None, False  # no repo symbol has the name (len, print, a library call)
        ref = bool(flags & SITE_REF)
        if not ref and name in PLUMBING:
            return None, False  # R10: complexity.py doesn't record these, older records might
        bare = bool(flags & SITE_BARE)
        hit = self.resolve_ref(name, path, tag != "via") if ref else self.resolve(name, path, bare)
        if hit is None:
            return None, self.is_gap(name, path, bare, ref, tag)
        if self.nodes[hit].file in tests:
            return None, False  # R7
        return hit, False

    def resolve(self, name: str, from_path: str, bare: bool) -> str | None:
        same_file = self.by_file_name.get((from_path, name))
        if same_file is not None and (bare or name not in self.module_functions.get(from_path, ())):
            return same_file
        for imported in self.adjacency.get(from_path, ()):
            hit = self.by_file_name.get((imported, name))
            if hit is not None and self.nodes[hit].kind != "method":
                return hit
        if not bare:
            return None
        family = self.family.get(from_path)
        candidates = [
            c
            for c in self.by_name.get(name, [])
            if self.nodes[c].kind != "method" and self.family.get(self.nodes[c].file) == family
        ]
        return candidates[0] if len(candidates) == 1 else None

    def resolve_ref(self, name: str, from_path: str, allow_class: bool) -> str | None:
        """A function passed by name: only the same-file and imported-file steps (R2)."""
        hit = self.by_file_name.get((from_path, name))
        if hit is None:
            for imported in self.adjacency.get(from_path, ()):
                candidate = self.by_file_name.get((imported, name))
                if candidate is not None and self.nodes[candidate].kind != "method":
                    hit = candidate
                    break
        if hit is None:
            return None
        if not allow_class and self.nodes[hit].kind == "class":
            return None
        return hit

    def is_gap(self, name: str, path: str, bare: bool, ref: bool, tag: str | None) -> bool:
        """R5, R11: an unresolved call is a gap ("a call we couldn't follow") only if it
        plausibly targets repo code. Bare names: some repo symbol has the name. Receiver
        calls: one of that name lives in this file or a file it imports, and the name
        isn't a common builtin method. Unresolved "via" references are dropped: most
        are variables, not functions."""
        if ref and tag == "via":
            return False
        if name not in self.by_name or name in PLUMBING:
            return False
        if bare:
            # `sorted(...)` is the language's, even when some repo method is named `sorted`.
            return name not in _BUILTINS.get(self.family.get(path) or "", frozenset())
        if name in COMMON_METHODS:
            return False
        near = self._near.get(path)
        if near is None:
            near = self._near[path] = set(self.adjacency.get(path, ())) | {path}
        return any(self.nodes[c].file in near for c in self.by_name[name])


def _trace_edges(
    symbols_by_file: Mapping[str, list[dict[str, Any]]], resolver: _Resolver, tests: frozenset[str]
) -> tuple[dict[tuple[str, str], dict[str, Any]], dict[str, list[str]]]:
    """Resolve every recorded site: `{(caller, callee): {sites, tag, via}}` and the gaps.

    Several calls from one caller to one callee are one link with every line (R6);
    the link takes the tag of its first call off the error path (else its first).
    """
    edges: dict[tuple[str, str], dict[str, Any]] = {}
    gaps: dict[str, list[str]] = {}
    for path, records in symbols_by_file.items():
        if path in tests:
            continue
        # A name resolves the same way everywhere in one file.
        targets: dict[tuple[str, int, str | None], tuple[str | None, bool]] = {}
        for record in records:
            sites = record.get("sites")
            if not sites:
                continue
            src = resolver.by_file_name.get((path, record.get("name") or ""))
            if src is None:
                continue
            for site in sites:
                name, line, flags = site[0], site[1], site[2]
                tag = site[3] if len(site) > 3 else None
                key = (name, flags, tag)
                hit = targets.get(key)
                if hit is None:
                    hit = targets[key] = resolver.target(name, path, flags, tag, tests)
                target, gap = hit
                if target is None:
                    if gap:
                        names = gaps.setdefault(src, [])
                        if name not in names:
                            names.append(name)
                    continue
                edge = edges.get((src, target))
                if edge is None:
                    edge = edges[(src, target)] = {"sites": [], "tags": []}
                if line not in edge["sites"]:
                    edge["sites"].append(line)
                    edge["tags"].append((line, tag, site[4] if len(site) > 4 else None))
    for edge in edges.values():
        edge["sites"].sort()
        ordered = sorted(edge.pop("tags"), key=lambda t: t[0])
        happy = [t for t in ordered if t[1] != "error"]
        pick = happy[0] if happy else ordered[0]
        edge["tag"], edge["via"] = pick[1], pick[2]
    return edges, gaps


class _Graph:
    def __init__(self, edges: dict[tuple[str, str], dict[str, Any]], nodes: dict[str, _Symbol]):
        self.nodes = nodes
        self.out: dict[str, list[tuple[str, dict[str, Any]]]] = {}
        for (src, tgt), edge in edges.items():
            self.out.setdefault(src, []).append((tgt, edge))
        for children in self.out.values():
            children.sort(key=lambda child: child[1]["sites"][0])
        self._leads: dict[str, bool] = {}
        self._visible: dict[str, tuple[list, list, list]] = {}

    def file(self, sid: str) -> str:
        return self.nodes[sid].file

    def is_class(self, sid: str) -> bool:
        return self.nodes[sid].kind == "class"

    def leads_cross(self, f: str) -> bool:
        """R1: does f reach a resolved call into another file through same-file calls?
        Constructing a class (R9) is not work, so it doesn't count."""
        if f in self._leads:
            return self._leads[f]
        seen, todo, found = {f}, [f], False
        while todo and not found:
            g = todo.pop()
            for h, _edge in self.out.get(g, []):
                if self.is_class(h):
                    continue
                if self.file(h) != self.file(g):
                    found = True
                    break
                if h not in seen:
                    seen.add(h)
                    todo.append(h)
        self._leads[f] = found
        return found

    def visible_children(self, f: str) -> tuple[list, list, list]:
        """(blocks, folded, makes) for f, in call-site order; each keeps its edge.
        blocks: drawn (R1). folded: same-file dead ends ("+N inside"). makes: classes built (R9)."""
        cached = self._visible.get(f)
        if cached is not None:
            return cached
        blocks, folded, makes = [], [], []
        for g, edge in self.out.get(f, []):
            if self.is_class(g):
                makes.append((g, edge))
            elif self.file(g) != self.file(f) or self.leads_cross(g):
                blocks.append((g, edge))
            else:
                folded.append((g, edge))
        self._visible[f] = (blocks, folded, makes)
        return blocks, folded, makes


def build_route(
    graph: _Graph, handler: str, idx: dict[str, int], gaps: dict[str, list[str]], cap: int
) -> dict[str, Any]:
    """One route's trace: the before lot, the handler's street, the after lot.

    The prototype's `build_route`. R8: a function already drawn with its calls
    earlier in this trace is drawn once more as a single block marked "same as
    above" (`rep`), not expanded again. Stops taking blocks at `cap`.
    """
    budget = {"n": 0, "err": 0, "capped": False}
    after_lot: list[dict[str, Any]] = []
    expanded: set[str] = set()

    def leaf(g: str, edge: dict[str, Any], **extra: Any) -> dict[str, Any]:
        node: dict[str, Any] = {"s": idx[g], "l": edge["sites"]}
        if edge["tag"]:
            node["t"] = edge["tag"]
        if edge["via"]:
            node["v"] = edge["via"]
        node.update(extra)
        return node

    def take(edge: dict[str, Any], on_err: bool) -> bool:
        if budget["n"] >= cap:
            budget["capped"] = True
            return False
        budget["n"] += 1
        if on_err or edge["tag"] == "error":
            budget["err"] += 1
        return True

    def decorate(node: dict[str, Any], f: str, folded: list, makes: list) -> None:
        if folded:
            node["i"] = [leaf(g, edge) for g, edge in folded]
        if makes:
            node["m"] = [leaf(g, edge) for g, edge in makes]
        if gaps.get(f):
            node["g"] = len(gaps[f])

    def build(f: str, stack: frozenset[str], edge: dict[str, Any], on_err: bool) -> dict[str, Any]:
        node = leaf(f, edge)
        blocks, folded, makes = graph.visible_children(f)
        if f in expanded and blocks:
            node["rep"] = 1
            return node
        expanded.add(f)
        on_err = on_err or edge["tag"] == "error"
        kids = []
        for g, child_edge in blocks:
            if g in stack:
                if take(child_edge, on_err):
                    kids.append(leaf(g, child_edge, b=1))
                continue
            if not take(child_edge, on_err):
                continue
            child = build(g, stack | {g}, child_edge, on_err)
            if child_edge["tag"] == "after":
                after_lot.append({**child, "from": idx[f]})
            else:
                kids.append(child)
        if kids:
            node["k"] = kids
        decorate(node, f, folded, makes)
        return node

    root: dict[str, Any] = {"s": idx[handler]}
    expanded.add(handler)
    before, kids = [], []
    blocks, folded, makes = graph.visible_children(handler)
    for g, edge in blocks:
        if not take(edge, False):
            continue
        child = build(g, frozenset({handler, g}), edge, False)
        if edge["tag"] == "before":
            before.append(child)
        elif edge["tag"] == "after":
            after_lot.append({**child, "from": idx[handler]})
        else:
            kids.append(child)
    if kids:
        root["k"] = kids
    decorate(root, handler, folded, makes)
    return {"before": before, "tree": root, "after": after_lot, "capped": budget["capped"]}


def count_route(graph: _Graph, handler: str, limit: int = MAX_ROUTE_COUNT) -> tuple[int, int, bool]:
    """`build_route`'s (happy-path blocks, error-path blocks) with no cap, and
    whether it stopped at `limit` blocks (the counts are then "at least").

    The same walk in the same order, so R8's "same as above" and the back-edges
    fall where they do there, without building nodes. An explicit stack and an
    on-path set keep a deep street off Python's recursion limit and each step O(1).
    """
    taken = errors = 0
    expanded = {handler}
    on_path = {handler}
    # frame: [blocks, next index, the function (None at the handler), on an error path]
    frames: list[list[Any]] = [[graph.visible_children(handler)[0], 0, None, False]]
    while frames:
        frame = frames[-1]
        blocks, index, owner, on_err = frame
        if index >= len(blocks):
            frames.pop()
            if owner is not None:
                on_path.discard(owner)
            continue
        if taken >= limit:
            return taken - errors, errors, True
        frame[1] = index + 1
        g, edge = blocks[index]
        taken += 1
        error_path = on_err or edge["tag"] == "error"
        if error_path:
            errors += 1
        if owner is not None and g in on_path:
            continue  # a back-edge: one block, not walked
        child_blocks = graph.visible_children(g)[0]
        if g in expanded and child_blocks:
            continue  # same as above (R8)
        expanded.add(g)
        on_path.add(g)
        frames.append([child_blocks, 0, g, error_path])
    return taken - errors, errors, False


def endpoints_of(target: str, callers: Mapping[str, Iterable[str]], routes_by_handler: Mapping[str, str]) -> set[str]:
    """Every endpoint whose handler reaches `target` through calls: what stands on it."""
    seen, todo, found = {target}, [target], set()
    while todo:
        f = todo.pop()
        if f in routes_by_handler:
            found.add(routes_by_handler[f])
        for c in callers.get(f, ()):
            if c not in seen:
                seen.add(c)
                todo.append(c)
    return found


def endpoints_for(calls: dict[str, Any], sym: int) -> set[str]:
    """`endpoints_of` read off a CALLS result, as the tour page reads it: callers from
    `calls`, endpoints from the symbols that carry `h`."""
    callers: dict[int, set[int]] = {}
    for link in calls["calls"]:
        callers.setdefault(link[1], set()).add(link[0])
    routes = {i: s["h"] for i, s in enumerate(calls["syms"]) if s.get("h")}
    return endpoints_of(sym, callers, routes)  # type: ignore[arg-type]


def first_line(doc: str | None, limit: int = 160) -> str | None:
    if not doc:
        return None
    for line in doc.splitlines():
        line = line.strip()
        if line:
            return line if len(line) <= limit else line[: limit - 1] + "…"
    return None


def _priority(
    used: set[str],
    handlers: dict[str, str],
    graph: _Graph,
    route_order: list[str],
    edges: dict[tuple[str, str], dict[str, Any]],
) -> list[str]:
    """Every traced symbol, most worth keeping first: the route handlers, then what
    they reach (nearest first, so every street keeps its first steps), then the most
    connected."""
    order: list[str] = []
    seen: set[str] = set()
    frontier = [h for h in route_order]
    for h in frontier:
        seen.add(h)
        order.append(h)
    while frontier:
        nxt = []
        for f in frontier:
            for g, _edge in graph.out.get(f, []):
                if g not in seen:
                    seen.add(g)
                    order.append(g)
                    nxt.append(g)
        frontier = nxt
    degree: dict[str, int] = {}
    for src, tgt in edges:
        degree[src] = degree.get(src, 0) + 1
        degree[tgt] = degree.get(tgt, 0) + 1
    order += sorted(used - seen, key=lambda s: (-degree.get(s, 0), s))
    return order


def _is_test_path(path: str) -> bool:
    """The classifier's test check: its role "test" unless another role outranks it."""
    return _matches_patterns(path, _TEST_PATTERNS) or _matches_patterns(path.rsplit("/", 1)[-1], _TEST_PATTERNS)


def build_calls(
    symbols_by_file: Mapping[str, list[dict[str, Any]]],
    file_imports: Mapping[str, Iterable[str] | None],
    file_lines: Mapping[str, int],
    *,
    sha: str | None,
    tests: Collection[str] | None = None,
    important: Collection[str] = (),
) -> dict[str, Any]:
    """CALLS v1 for one analysis (see the module docstring for the shape).

    Everything comes from `_run_pipeline` once classify has run:

    Args:
        symbols_by_file: `{path: [symbol record]}`, the `symbols_by_file` dict
            `classify_files(symbols_out=...)` fills. Each record's `sites` (written by
            complexity.py) are the input; `name`, `kind`, `line`, `end_line`,
            `signature`, `doc` and `decorators` fill `syms` and find the routes.
        file_imports: `dep_data.adjacency`: `{path: repo files it imports}` (sets or
            lists), the map symbol_graph resolves names over; importers are its
            inverse (`reverse_adjacency`). Import specifiers (`dep_data.edges`) aren't
            needed: names resolve over imported files, as in symbol_graph.
        file_lines: `{path: line count}` from `classify_files(lines_out=...)`. Files
            it skips (CSS, JSON, anything not a source file) get `n: 0`.
        sha: the analyzed commit, echoed back.
        tests: paths left out of traces (R7): the files whose profile has role
            "test" (`{p.path for p in file_profiles if p.role == "test"}`), as the
            prototype does. None falls back to the classifier's test-path check,
            which differs only where another role outranks "test".
        important: symbol ids (`path::name`) to mark `imp: 1`: the symbol graph's
            nodes (`{n["id"] for n in symbol_graph["nodes"]}`, built later in the
            graphing stage). Optional.

    Pure and deterministic: dicts in, a JSON-ready dict out. Past MAX_SYMBOLS,
    MAX_FILES, MAX_TOTAL_ROUTE_BLOCKS, MAX_COUNT_STEPS or MAX_BYTES it keeps the most
    useful part and says `truncated: true`; `stats` always counts the whole repo.
    """
    adjacency = {path: sorted(targets or ()) for path, targets in file_imports.items()}
    if tests is None:
        known = set(symbols_by_file) | set(adjacency) | {t for targets in adjacency.values() for t in targets}
        tests = {path for path in known if _is_test_path(path)}
    test_paths = frozenset(tests)
    importers: dict[str, list[str]] = {}
    for path, targets in adjacency.items():
        for target in targets:
            importers.setdefault(target, []).append(path)
    in_graph = {path for path, targets in adjacency.items() if targets} | set(importers)

    resolver = _Resolver(symbols_by_file, adjacency)
    edges, gaps = _trace_edges(symbols_by_file, resolver, test_paths)
    handlers = _route_keys(resolver, test_paths)
    route_order = sorted(handlers, key=lambda s: (handlers[s].split(" ", 1)[1], handlers[s]))

    used = {node for pair in edges for node in pair} | set(gaps) | set(handlers)
    all_files = {resolver.nodes[s].file for s in used} | (in_graph - test_paths)
    stats = {"symbols": len(used), "calls": len(edges), "routes": len(handlers), "files": len(all_files)}

    graph = _Graph(edges, resolver.nodes)
    order = _priority(used, handlers, graph, route_order, edges)
    important_ids = frozenset(important)
    # Street sizes count the whole graph, even when symbols are cut below.
    limit = max(MAX_ROUTE_BLOCKS, min(MAX_ROUTE_COUNT, MAX_COUNT_STEPS // max(1, len(route_order))))
    counts = {h: count_route(graph, h, limit) for h in route_order}

    # Size scales about linearly with `scale`, so one retry normally lands under.
    scale = 1.0
    for _attempt in range(_MAX_ATTEMPTS):
        data = _assemble(
            scale, order, edges, gaps, handlers, route_order, graph, counts, resolver, all_files,
            importers, file_lines, test_paths, important_ids, stats, sha,
        )  # fmt: skip
        size = len(json.dumps(data, separators=(",", ":"), ensure_ascii=False).encode("utf-8"))
        if size <= MAX_BYTES:
            break
        scale *= 0.9 * MAX_BYTES / size
    return data


def _route_keys(resolver: _Resolver, tests: frozenset[str]) -> dict[str, str]:
    """Each route handler's key: `METHOD /path` with its router's own prefix, unique in the repo.

    Handlers can still share a key (two apps in one repo, or routers mounted under a
    prefix set in another file). Then each gets its file in brackets, `GET / (items.py)`,
    or its whole path if the file names match too, so a link to a street opens that street.
    """
    keys: dict[str, str] = {}
    for sid, sym in resolver.nodes.items():
        if sym.file in tests:
            continue
        route = http_route(sym.record.get("decorators"), sym.record.get("route_prefix"))
        if route:
            keys[sid] = route
    base = dict(keys)
    for whole_path in (False, True):
        count = Counter(keys.values())
        for sid, key in keys.items():
            if count[key] > 1:
                path = resolver.nodes[sid].file
                keys[sid] = f"{base[sid]} ({path if whole_path else path.rsplit('/', 1)[-1]})"
    return keys


def _assemble(
    scale: float,
    order: list[str],
    edges: dict[tuple[str, str], dict[str, Any]],
    gaps: dict[str, list[str]],
    handlers: dict[str, str],
    route_order: list[str],
    full_graph: _Graph,
    counts: dict[str, tuple[int, int, bool]],
    resolver: _Resolver,
    all_files: set[str],
    importers: dict[str, list[str]],
    file_lines: Mapping[str, int],
    tests: frozenset[str],
    important: frozenset[str],
    stats: dict[str, int],
    sha: str | None,
) -> dict[str, Any]:
    """The result with every whole-repo budget multiplied by `scale`."""
    truncated = False
    symbol_budget = max(1, int(MAX_SYMBOLS * scale))
    graph = full_graph
    if len(order) > symbol_budget:
        truncated = True
        keep = set(order[:symbol_budget])
        edges = {pair: e for pair, e in edges.items() if pair[0] in keep and pair[1] in keep}
        gaps = {s: names for s, names in gaps.items() if s in keep}
        handlers = {s: r for s, r in handlers.items() if s in keep}
        route_order = [s for s in route_order if s in keep]
        graph = _Graph(edges, resolver.nodes)

    used = {node for pair in edges for node in pair} | set(gaps) | set(handlers)
    files_of_symbols = {resolver.nodes[s].file for s in used}
    file_budget = max(1, int(MAX_FILES * scale))
    if len(all_files) > file_budget:
        truncated = True
        rest = sorted(all_files - files_of_symbols, key=lambda p: (-len(importers.get(p, ())), p))
        file_set = files_of_symbols | set(rest[: max(0, file_budget - len(files_of_symbols))])
    else:
        file_set = all_files
    file_list = sorted(file_set)
    fidx = {p: i for i, p in enumerate(file_list)}
    sym_list = sorted(used, key=lambda s: (fidx[resolver.nodes[s].file], resolver.nodes[s].record.get("line") or 0, s))
    sidx = {s: i for i, s in enumerate(sym_list)}

    files_out = []
    for p in file_list:
        imp = sorted({fidx[q] for q in importers.get(p, ()) if q in fidx and q not in tests})
        files_out.append({"p": p, "n": file_lines.get(p, 0), "imp": imp})
    syms_out = []
    for s in sym_list:
        sym = resolver.nodes[s]
        rec = sym.record
        entry: dict[str, Any] = {
            "f": fidx[sym.file],
            "n": rec["name"],
            "k": sym.kind,
            "l": rec.get("line"),
            "e": rec.get("end_line"),
        }
        if rec.get("signature"):
            entry["sig"] = rec["signature"]
        doc = first_line(rec.get("doc"))
        if doc:
            entry["doc"] = doc
        if s in handlers:
            entry["h"] = handlers[s]
        if s in important:
            entry["imp"] = 1
        syms_out.append(entry)

    # Streets: 200 blocks each, fewer when routes are many (MAX_TOTAL_ROUTE_BLOCKS).
    route_budget = max(1, int(MAX_TOTAL_ROUTE_BLOCKS * scale))
    cap = max(MIN_ROUTE_BLOCKS, min(MAX_ROUTE_BLOCKS, route_budget // max(1, len(route_order))))
    if cap < MAX_ROUTE_BLOCKS:
        truncated = True
    routes_out = []
    for h in route_order:
        blocks, errors, partial = counts[h]
        truncated = truncated or partial
        built = build_route(graph, h, sidx, gaps, cap)
        routes_out.append(
            {
                "r": handlers[h],
                "h": sidx[h],
                "before": built["before"],
                "tree": built["tree"],
                "after": built["after"],
                "capped": built["capped"],
                "total": blocks,
                "errors": errors,
            }
        )

    data: dict[str, Any] = {"v": CALLS_VERSION, "sha": sha}
    if truncated:
        data["truncated"] = True
    data["files"] = files_out
    data["syms"] = syms_out
    data["calls"] = [[sidx[s], sidx[t], e["sites"], e["tag"], e["via"]] for (s, t), e in sorted(edges.items())]
    data["gaps"] = {str(sidx[s]): gaps[s] for s in sorted(gaps, key=sidx.__getitem__)}
    data["routes"] = routes_out
    data["stats"] = dict(stats)
    return data
