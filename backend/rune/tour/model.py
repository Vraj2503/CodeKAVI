"""The tour model: a guided walk through one analysis, built from it alone (no model calls).

Stages are the folders the analysis groups files into (``graph.choose_modules``), over the files the
views show; every link between two stages is a set of real imports. Services are the SDKs files
import (``architecture.external_services``). A ``client`` device stands for whoever calls the
routes. Chapters run requests in, then the work, then where data lives; a stop is one stage.

The prose a model writes per stage (``tour/text.py``) is merged in by the route. Everything here is
ready the moment the analysis is, so the map, files and structure questions show at once.
"""

from __future__ import annotations

import hashlib
import itertools
import json
import os
import re
from collections import Counter, defaultdict, deque
from collections.abc import Iterable
from dataclasses import dataclass, field
from typing import Any

from rune.architecture import _provider_kind, external_services
from rune.config import is_test_path, shown_in_views
from rune.fact_store import file_description, top_symbols
from rune.graph import choose_modules, detect_cycles
from rune.graph_assembler import compute_flags
from rune.tour.source import on_github

#: Bump when the stages a record yields change: prose written for the old stages is then rewritten
#: (tour/text.py ``usable``). 2: build files left out, kinds from roles, real line counts.
MODEL_VERSION = 2

#: Stages drawn on the map; the smallest of any more merge into "Other code".
MAX_STAGES = 11
#: Files listed per stage (the most important first); the rest are counted.
MAX_STAGE_FILES = 60
#: Import links listed inside one stage.
MAX_STAGE_LINKS = 150
#: Symbols shown per file in a stage's list.
SYMBOLS_PER_FILE = 3
#: A file this long earns a "what would you split out" question.
LARGE_FILE_LINES = 790
#: Importers (tests aside) that make a file a hub question.
HUB_MIN_IMPORTERS = 10
#: Questions per structural group, so one kind can't fill the deck.
PER_GROUP = 4

CHAPTERS = (
    ("in", "Requests in"),
    ("work", "The work"),
    ("data", "Where data lives"),
)
KIND_LABEL = {"entry": "Entry", "process": "Process", "transform": "Transform", "store": "Data store"}
KIND_CAT = {"entry": 0, "process": 1, "transform": 2, "store": 3}
SERVICE_CAT = 4
KIND_CHAPTER = {"entry": "in", "process": "work", "transform": "work", "store": "data"}
KIND_GLYPH = {"entry": "route", "process": "grid", "transform": "spark", "store": "grid"}

GROUP_NOTES = {
    "entry": "Where requests come in, and what runs before the handler.",
    "hub": "Files many others import: a change here travels.",
    "large": "Files long enough that splitting them is a fair question.",
    "cycle": "Files that import each other in a loop.",
    "orphan": "Files nothing imports.",
    "design": "Why it's built this way, written from the code.",
}

_ENTRY_ROLES = {"entry_point", "router"}
_STORE_ROLES = {"data", "type_definition"}
_TRANSFORM_ROLES = {"ml_pipeline", "ml_training", "ml_model"}
_FRONTEND_EXT = {".tsx", ".jsx", ".vue", ".svelte"}
_NEXT_ROUTE_FILE = re.compile(
    r"(?:^|/)(?:app/(?:.+/)?(?:page|layout|route|loading|error|not-found|template|default|global-error)"
    r"|pages/.+|middleware|instrumentation)\.(?:[cm]?[jt]sx?)$"
)
_CONFIG_NAME = re.compile(
    r"(?:^|/)(?:[^/]+\.config\.[cm]?[jt]s|Dockerfile[^/]*|Makefile|Procfile|package(?:-lock)?\.json|tsconfig[^/]*\.json"
    r"|pyproject\.toml|setup\.(?:py|cfg)|requirements[^/]*\.(?:txt|in)|[^/]+\.(?:ya?ml|toml|ini|cfg)|\.github/.+"
    r"|next-env\.d\.ts|vercel\.json|netlify\.toml)$"
)
_APP_ENTRY = re.compile(r"(?:^|/)(?:main|index|App|app)\.(?:[cm]?[jt]sx?|vue|svelte)$|(?:^|/)index\.html$")
_REPO_FILE = re.compile(r"(?:^|/)(?:\.[^/]+|LICENSE[^/]*|CHANGELOG[^/]*|README[^/]*|CODEOWNERS|SECURITY[^/]*)$")
_SCRIPT_DIR = re.compile(r"(?:^|/)(?:scripts?|bin|tools)/")
_CHANGE = {"STRUCTURAL": "changed", "COSMETIC": "cosmetic", "ADDED": "added", "DELETED": "deleted"}


@dataclass
class _Stage:
    id: str
    module: str
    files: list[str] = field(default_factory=list)
    kind: str = ""
    label: str = ""
    weight: float = 0.0
    routes: int = 0
    frontend: bool = False


def in_stages(path: str, role: str | None) -> bool:
    """Files the stages hold: what the views show, less build files and repo config (Dockerfile,
    package.json, *.config.ts, YAML, dotfiles). Those are counted in the orphans breakdown instead."""
    if not shown_in_views(path, role):
        return False
    return role != "build" and not _CONFIG_NAME.search(path) and not _REPO_FILE.search(path)


def _slug(text: str, taken: set[str]) -> str:
    base = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-") or "stage"
    if base in {"client", "other", "recap"}:
        base = f"{base}-code"
    slug, n = base, 2
    while slug in taken:
        slug, n = f"{base}-{n}", n + 1
    taken.add(slug)
    return slug


def _title(segment: str) -> str:
    words = re.sub(r"[_\-.]+", " ", segment).strip()
    if len(words) <= 3:  # ui, api, db, llm
        return words.upper()
    return words[:1].upper() + words[1:] if words else segment


def _labels(stages: list[_Stage]) -> None:
    """Last folder, title-cased; folders sharing a last name keep their parent too."""
    last = {s.id: (s.module.split("/")[-1] if s.module != "(root)" else "") for s in stages}
    counts = Counter(last.values())
    for s in stages:
        if s.module == "(root)":
            s.label = "Repo root"
        elif s.id == "other":
            s.label = "Other code"
        elif counts[last[s.id]] > 1 and "/" in s.module:
            parent, name = s.module.split("/")[-2:]
            s.label = f"{_title(parent)} {name.replace('_', ' ')}"
        else:
            s.label = _title(last[s.id])


def _kind(paths: list[str], profiles: dict[str, dict], route_count: int) -> str:
    """entry when it serves routes or most of it is entry code; else by its most common role."""
    roles = Counter(str(profiles[p].get("role") or "") for p in paths if p in profiles)
    top = roles.most_common(1)[0][0] if roles else ""
    if route_count or top in _ENTRY_ROLES:
        return "entry"
    if top in _STORE_ROLES:
        return "store"
    if top in _TRANSFORM_ROLES:
        return "transform"
    return "process"


def _fold_modules(
    by_module: dict[str, list[str]], score: dict[str, float], edges: list[dict], module_of: dict[str, str]
) -> dict[str, list[str]]:
    """Merge folders until MAX_STAGES remain: the least important one goes into its parent folder's
    module when there is one, else into the module it shares the most imports with, else "(other)"."""
    mods = {m: list(p) for m, p in by_module.items()}
    sc = dict(score)
    link: Counter = Counter()
    for e in edges:
        a, b = module_of.get(e["source"]), module_of.get(e["target"])
        if a and b and a != b:
            link[(a, b)] += 1
            link[(b, a)] += 1
    owner = {m: m for m in mods}  # original module -> module it was merged into

    def find(m: str) -> str:
        while owner[m] != m:
            m = owner[m]
        return m

    while len(mods) > MAX_STAGES:
        victim = min((m for m in mods if m != "(other)"), key=lambda m: (sc[m], len(mods[m]), m))
        parent = None
        parts = victim.split("/")
        for i in range(len(parts) - 1, 0, -1):
            cand = "/".join(parts[:i])
            if cand in mods:
                parent = cand
                break
        if parent is None:
            weights: Counter = Counter()
            for (a, b), w in link.items():
                if find(a) == victim and find(b) != victim:
                    weights[find(b)] += w
            parent = weights.most_common(1)[0][0] if weights else "(other)"
        mods.setdefault(parent, []).extend(mods.pop(victim))
        sc[parent] = sc.get(parent, 0.0) + sc.pop(victim)
        owner[victim] = parent
        owner.setdefault(parent, parent)
    return mods


def build_stages(
    profiles: dict[str, dict],
    shown: list[str],
    routes_of: dict[str, list[str]],
    edges: list[dict],
    grouping: dict[str, dict] | None = None,
) -> tuple[list[_Stage], dict[str, str]]:
    """Group the shown files into at most MAX_STAGES stages; returns (stages, path -> stage id).

    Without ``grouping``: by folder (``choose_modules``, folded to fit). With it (the prose pass's
    stages, ``{id: {label, kind, files}}``): those stages, and every shown file it left out joins
    the stage most of its imports and importers are in, else "Other code".
    """

    def importance(paths: Iterable[str]) -> float:
        return sum(float(profiles.get(p, {}).get("importance_score") or 0) for p in paths)

    taken: set[str] = set()
    stages: list[_Stage] = []
    stage_of: dict[str, str] = {}
    if grouping:
        shown_set = set(shown)
        for sid, g in list(grouping.items())[:MAX_STAGES]:
            files = [p for p in g.get("files") or [] if p in shown_set and p not in stage_of]
            if not files:
                continue
            stage = _Stage(id=_slug(sid, taken), module=f"({sid})", files=files)
            stage.label = str(g.get("label") or "")[:40]
            kind = str(g.get("kind") or "")
            stage.kind = kind if kind in KIND_CAT else ""
            stages.append(stage)
            for p in files:
                stage_of[p] = stage.id
        by_id = {s.id: s for s in stages}
        votes: dict[str, Counter] = defaultdict(Counter)
        for e in edges:
            a, b = e["source"], e["target"]
            if a in shown_set and b in stage_of and a not in stage_of:
                votes[a][stage_of[b]] += 1
            if b in shown_set and a in stage_of and b not in stage_of:
                votes[b][stage_of[a]] += 1
        other = None
        for p in shown:
            if p in stage_of:
                continue
            if votes[p]:
                target = by_id[votes[p].most_common(1)[0][0]]
            else:
                if other is None:
                    taken.add("other")
                    other = _Stage(id="other", module="(other)", label="Other code")
                    stages.append(other)
                target = other
            target.files.append(p)
            stage_of[p] = target.id
    else:
        module_of = choose_modules(sorted(shown))
        by_module: dict[str, list[str]] = defaultdict(list)
        for path in shown:
            by_module[module_of.get(path, "(root)")].append(path)
        score = {m: importance(p) + 5.0 * sum(len(routes_of.get(f) or []) for f in p) for m, p in by_module.items()}
        folded = _fold_modules(by_module, score, edges, module_of)
        for m in sorted(folded, key=lambda m: (-importance(folded[m]), m)):
            sid = "other" if m == "(other)" else _slug(m.split("/")[-1] if m != "(root)" else "root", taken)
            stage = _Stage(id=sid, module=m, files=folded[m])
            stages.append(stage)
            for p in stage.files:
                stage_of[p] = sid

    for s in stages:
        s.files.sort(key=lambda p: (-float(profiles.get(p, {}).get("importance_score") or 0), p))
        s.weight = importance(s.files)
        s.routes = sum(len(routes_of.get(p) or []) for p in s.files)
        s.frontend = sum(os.path.splitext(p)[1].lower() in _FRONTEND_EXT for p in s.files) * 2 > len(s.files)
        if s.routes:  # a stage that serves routes is where requests come in, whatever it was called
            s.kind = "entry"
        elif not s.kind:
            s.kind = _kind(s.files, profiles, s.routes)
    _labels([s for s in stages if not s.label])
    return stages, stage_of


def _stage_links(edges: list[dict], stage_of: dict[str, str]) -> dict[tuple[str, str], Counter]:
    """(source stage, target stage) -> Counter of imported names (or the target file when unnamed)."""
    links: dict[tuple[str, str], Counter] = defaultdict(Counter)
    for e in edges:
        a, b = stage_of.get(e.get("source", "")), stage_of.get(e.get("target", ""))
        if not a or not b or a == b:
            continue
        names = e.get("specifiers") or [os.path.basename(e["target"]).rsplit(".", 1)[0]]
        links[(a, b)].update(str(n) for n in names)
    return links


def _link_label(names: Counter) -> str:
    top = [n for n, _ in names.most_common(2)]
    more = len(names) - len(top)
    return ", ".join(top) + (f" +{more}" if more > 0 else "")


def _kept_links(links: dict[tuple[str, str], Counter]) -> list[tuple[str, str]]:
    """The links worth drawing: the heavy ones, plus each stage's strongest, so none floats alone."""
    if not links:
        return []
    weight = {k: sum(v.values()) for k, v in links.items()}
    total = sum(weight.values())
    floor = max(2, int(total * 0.03))
    keep = {k for k, w in weight.items() if w >= floor}
    best: dict[str, tuple[int, tuple[str, str]]] = {}
    for k, w in weight.items():
        for end in k:
            if end not in best or w > best[end][0]:
                best[end] = (w, k)
    keep |= {k for _, k in best.values()}
    return sorted(keep, key=lambda k: (-weight[k], k))


def build_system(
    stages: list[_Stage],
    stage_of: dict[str, str],
    edges: list[dict],
    file_imports: dict[str, Any],
) -> tuple[list[dict], list[dict], dict[str, list[str]]]:
    """Nodes and edges of the system map, and stage id -> service ids it talks to."""
    nodes: list[dict] = []
    out: list[dict] = []
    has_routes = any(s.routes for s in stages)
    frontends = [s for s in stages if s.frontend]
    if has_routes or frontends:
        nodes.append(
            {
                "id": "client",
                "label": "Browser" if frontends else "Client",
                "type": "device",
                "cat": KIND_CAT["entry"],
                "glyph": "monitor",
            }
        )
    for s in stages:
        node = {
            "id": s.id,
            "label": s.label,
            "type": "db" if s.kind == "store" else "block",
            "cat": KIND_CAT[s.kind],
            "glyph": "layout" if s.frontend else KIND_GLYPH[s.kind],
            "files": len(s.files),
        }
        if s.routes:
            node["tag"] = f"{s.routes} route{'s' if s.routes != 1 else ''}"
        nodes.append(node)
    # The browser loads the app through its entry files (route files, main/index); without any,
    # through the biggest frontend stage. Other frontend stages are reached by imports.
    loaded = [s for s in frontends if any(_NEXT_ROUTE_FILE.search(p) or _APP_ENTRY.search(p) for p in s.files)]
    for s in loaded or sorted(frontends, key=lambda s: -s.weight)[:1]:
        out.append({"source": "client", "target": s.id, "label": "loads the app", "type": "http"})
    for s in stages:
        if s.routes and not s.frontend:
            out.append({"source": "client", "target": s.id, "label": "HTTP requests", "type": "http"})

    links = _stage_links(edges, stage_of)
    drawn: set[tuple[str, str]] = set()
    for a, b in _kept_links(links):
        if (a, b) in drawn:
            continue
        edge = {"source": a, "target": b, "label": _link_label(links[(a, b)]), "type": "internal"}
        if (b, a) in links and (b, a) not in drawn:
            edge["back"] = _link_label(links[(b, a)])
            edge["backType"] = "internal"
            drawn.add((b, a))
        drawn.add((a, b))
        out.append(edge)

    services: dict[str, list[str]] = defaultdict(list)
    taken = {n["id"] for n in nodes}
    for name, paths in sorted(external_services(file_imports).items()):
        users = sorted({stage_of[p] for p in paths if p in stage_of})
        if not users:
            continue
        vendor, _, product = name.partition(" \u2014 ")
        kind = _provider_kind(product)
        sid = _slug(f"svc-{vendor}-{product}", taken)
        nodes.append(
            {
                "id": sid,
                "label": vendor,
                "type": "db" if kind == "datastore" else "service",
                "cat": SERVICE_CAT,
                "glyph": "cloud",
                "tag": product,
            }
        )
        for stage_id in users:
            out.append(
                {
                    "source": stage_id,
                    "target": sid,
                    "label": "reads and writes" if kind == "datastore" else "API calls",
                    "type": "db" if kind == "datastore" else "http",
                }
            )
            services[stage_id].append(sid)
    return nodes, out, dict(services)


def build_stops(
    stages: list[_Stage], edges: list[dict], services: dict[str, list[str]]
) -> tuple[list[dict], list[dict]]:
    """Stops in chapter order (BFS from the entry inside each chapter) and the chapters holding them."""
    nxt: dict[str, list[str]] = defaultdict(list)
    for e in edges:
        nxt[e["source"]].append(e["target"])
    by_id = {s.id: s for s in stages}
    heavier = sorted(stages, key=lambda s: -s.weight)
    if nxt.get("client"):
        start = ["client"]
    else:
        start = [s.id for s in heavier if s.kind == "entry"] or [s.id for s in heavier[:1]]
    order: list[str] = []
    seen = set(start)
    queue = deque(start)
    while queue:  # breadth-first from the entry, heavier stages first at each level
        cur = queue.popleft()
        if cur in by_id:
            order.append(cur)
        for t in sorted((t for t in nxt.get(cur, []) if t in by_id), key=lambda t: -by_id[t].weight):
            if t not in seen:
                seen.add(t)
                queue.append(t)
    order += [s.id for s in heavier if s.id not in seen]
    rank = {sid: i for i, sid in enumerate(order)}
    chapter_rank = {cid: i for i, (cid, _) in enumerate(CHAPTERS)}
    ranked = sorted(stages, key=lambda s: (chapter_rank[KIND_CHAPTER[s.kind]], rank.get(s.id, 999), -s.weight))

    stops: list[dict] = []
    revealed: set[str] = set()
    for i, s in enumerate(ranked):
        reveals = ["client"] if i == 0 and nxt.get("client") else []
        reveals += [s.id] + [sid for sid in services.get(s.id, []) if sid not in revealed]
        revealed.update(reveals)
        stops.append(
            {
                "id": s.id,
                "chapter": KIND_CHAPTER[s.kind],
                "kind": KIND_LABEL[s.kind],
                "label": s.label,
                "reveals": reveals,
            }
        )
    stops.append({"id": "recap", "chapter": "recap", "kind": "Recap", "label": "Recap", "reveals": []})
    chapters = [
        {"id": cid, "title": title, "stops": [st["id"] for st in stops if st["chapter"] == cid]}
        for cid, title in CHAPTERS
    ]
    chapters = [c for c in chapters if c["stops"]] + [{"id": "recap", "title": "Recap", "stops": ["recap"]}]
    return stops, chapters


def _symbols(facts: dict | None) -> list[list[Any]]:
    return [[s.get("name"), s.get("kind"), s.get("line")] for s in top_symbols(facts, SYMBOLS_PER_FILE)]


def build_stage_data(
    stages: list[_Stage],
    stage_of: dict[str, str],
    edges: list[dict],
    facts: dict[str, dict],
    lines: dict[str, int],
    flags: dict[str, list[str]],
    profiles: dict[str, dict],
) -> dict[str, dict]:
    importers: Counter = Counter()
    imports: Counter = Counter()
    for e in edges:
        if e.get("source") in stage_of and e.get("target") in stage_of:
            importers[e["target"]] += 1
            imports[e["source"]] += 1
    data: dict[str, dict] = {}
    for s in stages:
        listed = s.files[:MAX_STAGE_FILES]
        listed_set = set(listed)
        files = []
        for path in listed:
            f = facts.get(path) or {}
            text, _ = file_description(f)
            files.append(
                {
                    "path": path,
                    "lines": lines.get(path) or 0,
                    "purpose": text or "",
                    "routes": list(f.get("routes") or [])[:6],
                    "symbols": _symbols(f),
                    "in": importers[path],
                    "out": imports[path],
                    "flags": list(flags.get(path, [])),
                    "lang": str(profiles.get(path, {}).get("language") or ""),
                }
            )
        internal: list[list[Any]] = []
        from_counts: Counter = Counter()
        by_counts: Counter = Counter()
        for e in edges:
            a, b = e.get("source"), e.get("target")
            sa, sb = stage_of.get(a or ""), stage_of.get(b or "")
            if sa == s.id and sb == s.id and a in listed_set and b in listed_set and len(internal) < MAX_STAGE_LINKS:
                internal.append([a, b, list(e.get("specifiers") or [])[:6]])
            elif sa == s.id and sb and sb != s.id:
                from_counts[sb] += 1
            elif sb == s.id and sa and sa != s.id:
                by_counts[sa] += 1
        data[s.id] = {
            "files": files,
            "more": max(0, len(s.files) - len(listed)),
            "internal": internal,
            "importsFrom": dict(from_counts),
            "importedBy": dict(by_counts),
        }
    return data


def _cite(path: str, line: int | None, end: int | None = None) -> dict:
    cite: dict[str, Any] = {"file": path, "line": int(line or 1)}
    if end and end > cite["line"]:
        cite["end"] = int(end)
    return cite


def _symbol_cites(path: str, f: dict | None, limit: int = 3) -> list[dict]:
    syms = top_symbols(f, limit)
    if not syms:
        return [_cite(path, 1, 40)]
    return [_cite(path, s.get("line"), s.get("end_line")) for s in syms]


def _import_lines(edges: list[dict]) -> dict[tuple[str, str], int]:
    return {(e["source"], e["target"]): int(e.get("line") or 1) for e in edges if e.get("source") and e.get("target")}


def _short(path: str) -> str:
    return path.rsplit("/", 1)[-1]


def build_deck(
    stages: list[_Stage],
    stage_of: dict[str, str],
    dep_data: dict,
    facts: dict[str, dict],
    lines: dict[str, int],
    routes_of: dict[str, list[str]],
    orphans: list[dict],
    calls: dict | None = None,
) -> list[dict]:
    """Structure questions: the ones the analysis can ask and the code can answer."""
    edges = dep_data.get("edges") or []
    line_of = _import_lines(edges)
    deck: list[dict] = []

    # Entry points: with call traces, the routes whose streets are longest, citing their handlers;
    # without, one route per file that declares routes, citing the file's busiest function.
    entries: list[tuple[str, str, dict]] = []
    if calls:
        files, syms = calls.get("files") or [], calls.get("syms") or []
        for r in sorted(calls.get("routes") or [], key=lambda r: (-(r.get("total") or 0), r.get("r", ""))):
            sym = syms[r["h"]] if 0 <= r.get("h", -1) < len(syms) else None
            path = files[sym["f"]]["p"] if sym and 0 <= sym.get("f", -1) < len(files) else None
            if sym and path in stage_of and all(e[1] != path for e in entries):
                entries.append((r["r"], path, _cite(path, sym.get("l"), sym.get("e"))))
    else:
        for path, routes in sorted(routes_of.items(), key=lambda kv: (-len(kv[1]), kv[0])):
            if routes and path in stage_of:
                entries.append((routes[0], path, _symbol_cites(path, facts.get(path), 1)[0]))
    for route, path, cite in entries[:PER_GROUP]:
        deck.append(
            {
                "id": f"entry:{path}",
                "group": "entry",
                "stage": stage_of.get(path),
                "text": f"A request to `{route}` arrives. Which functions run, in order, before a response goes back?",
                "hint": "Start at the handler: what runs before it, then its own calls in order."
                + (" Its call street shows them." if calls else ""),
                "cites": [cite],
            }
        )

    # Hubs: files many others import.
    importers: dict[str, set[str]] = defaultdict(set)
    taken_names: dict[str, Counter] = defaultdict(Counter)
    for e in edges:
        src, tgt = e.get("source"), e.get("target")
        if src and tgt and tgt in stage_of and not is_test_path(src):
            importers[tgt].add(src)
            taken_names[tgt].update(e.get("specifiers") or [])
    hubs = sorted(
        (p for p, s in importers.items() if len(s) >= HUB_MIN_IMPORTERS), key=lambda p: (-len(importers[p]), p)
    )
    for path in hubs[:PER_GROUP]:
        users = sorted(importers[path])
        top = taken_names[path].most_common(1)
        name = top[0][0] if top else _short(path)
        cites = _symbol_cites(path, facts.get(path), 2)
        cites += [_cite(u, line_of.get((u, path), 1)) for u in users[:2]]
        deck.append(
            {
                "id": f"hub:{path}",
                "group": "hub",
                "stage": stage_of.get(path),
                "text": f"{len(users)} files import `{_short(path)}`. What breaks if `{name}` changes its signature?",
                "hint": "Look at what the importers take from it, and which of them are on a request path.",
                "cites": cites[:4],
            }
        )

    # Large files.
    large = sorted((p for p in stage_of if (lines.get(p) or 0) >= LARGE_FILE_LINES), key=lambda p: (-lines[p], p))
    for path in large[:PER_GROUP]:
        deck.append(
            {
                "id": f"large:{path}",
                "group": "large",
                "stage": stage_of.get(path),
                "text": f"`{_short(path)}` is {lines[path]:,} lines. What would you split out first, and why?",
                "hint": "Group its functions by what they touch: the data, the network, the format.",
                "cites": _symbol_cites(path, facts.get(path), 3),
            }
        )

    # Cycles, shortest first.
    cycles = sorted(detect_cycles(dep_data).get("cycles") or [], key=lambda c: (len(c), c))
    for cycle in [c for c in cycles if all(p in stage_of for p in c)][:PER_GROUP]:
        ring = list(cycle[:-1]) if len(cycle) > 1 and cycle[0] == cycle[-1] else list(cycle)
        loop = [*ring, ring[0]]
        hops = list(itertools.pairwise(loop))
        deck.append(
            {
                "id": "cycle:" + hashlib.sha1("|".join(cycle).encode()).hexdigest()[:10],
                "group": "cycle",
                "stage": stage_of.get(cycle[0]),
                "text": "These files import each other in a loop: "
                + " → ".join(f"`{_short(p)}`" for p in loop)
                + ". Which import would you cut, and what moves where?",
                "hint": "See what each side takes from the other; the smaller side usually moves.",
                "cites": [_cite(a, line_of.get((a, b), 1)) for a, b in hops][:4],
            }
        )

    # Orphans: one question, with the breakdown as its hint.
    unexplained = next((o for o in orphans if o["label"] == "unexplained"), None)
    total = sum(o["count"] for o in orphans)
    if total and unexplained and unexplained["count"]:
        parts = ", ".join(f"{o['count']} {o['label']}" for o in orphans if o["count"])
        deck.append(
            {
                "id": "orphan:all",
                "group": "orphan",
                "stage": None,
                "text": f"{total} files aren't imported by anything ({parts}). "
                f"Of the {unexplained['count']} unexplained ones, which are dead code and which run some other way?",
                "hint": "Entry points the analysis can't see: CLI scripts, framework conventions, dynamic imports.",
                "cites": [_cite(p, 1, 30) for p in unexplained["examples"][:4]],
            }
        )
    return deck


def classify_orphans(profiles: list[dict], flags: dict[str, list[str]]) -> list[dict]:
    """Files nothing imports, sorted into the reasons most of them have."""
    buckets: dict[str, list[str]] = {
        k: [] for k in ("tests", "docs", "route files", "config & build", "repo files", "scripts", "unexplained")
    }
    for p in profiles:
        path = p["path"]
        if "orphan" not in flags.get(path, []):
            continue
        role = str(p.get("role") or "")
        ext = os.path.splitext(path)[1].lower()
        if role == "test" or is_test_path(path):
            buckets["tests"].append(path)
        elif role == "documentation" or ext in {".md", ".mdx", ".rst", ".adoc", ".txt"}:
            buckets["docs"].append(path)
        elif _NEXT_ROUTE_FILE.search(path):
            buckets["route files"].append(path)
        elif role in {"config", "build"} or _CONFIG_NAME.search(path):
            buckets["config & build"].append(path)
        elif _REPO_FILE.search(path):
            buckets["repo files"].append(path)
        elif _SCRIPT_DIR.search(path):
            buckets["scripts"].append(path)
        else:
            buckets["unexplained"].append(path)
    return [{"label": k, "count": len(v), "examples": sorted(v)[:6]} for k, v in buckets.items()]


def build_changes(change_map: dict[str, str] | None, stage_of: dict[str, str], stops: list[dict]) -> dict | None:
    """What changed since the analysis before this one, by stage; None on a repo's first analysis."""
    if change_map is None:
        return None
    by_stage: dict[str, list[dict]] = defaultdict(list)
    deleted = 0
    folder_stage: dict[str, str] = {}  # each folder -> the stage of the first file found under it
    for path, stage in stage_of.items():
        parts = path.split("/")[:-1]
        for i in range(len(parts), 0, -1):
            folder_stage.setdefault("/".join(parts[:i]), stage)
    for path, change in sorted(change_map.items()):
        label = _CHANGE.get(str(change))
        if not label:
            continue
        if label == "deleted":
            deleted += 1
        known = stage_of.get(path)
        if known is not None:
            stage = known
        else:  # a deleted or hidden file: the stage of its nearest known folder
            parts = path.split("/")[:-1]
            stage = next(
                (
                    folder_stage["/".join(parts[:i])]
                    for i in range(len(parts), 0, -1)
                    if "/".join(parts[:i]) in folder_stage
                ),
                "other",
            )
        by_stage[stage].append({"path": path, "change": label})
    order = list(dict.fromkeys([*(s["id"] for s in stops), "other"]))
    steps = [{"stage": sid, "files": by_stage[sid]} for sid in order if by_stage.get(sid)]
    return {"total": sum(len(s["files"]) for s in steps), "deleted": deleted, "steps": steps}


def model_key(model: dict) -> str:
    """Fingerprint of what the prose depends on (stage ids and their files), so old prose isn't reused."""
    basis = {sid: [f["path"] for f in d["files"]] for sid, d in sorted(model["stages"].items())}
    return hashlib.sha1(json.dumps([MODEL_VERSION, basis], sort_keys=True).encode()).hexdigest()[:16]


def parse_signature(record: dict) -> tuple[str, str, str | None]:
    """(owner, repo, sha) of an analysis, from ``owner/repo@sha`` when it has one."""
    owner, name = str(record.get("owner") or ""), str(record.get("repo_name") or "")
    sha = None
    sig = str(record.get("repo_signature") or "")
    if "@" in sig:
        full, _, sha_part = sig.rpartition("@")
        sha = sha_part or None
        if "/" in full:
            owner, _, name = full.partition("/")
    return owner, name, sha


def build_model(
    record: dict, repo_id: str, facts: dict[str, dict], calls: dict | None = None, grouping: dict | None = None
) -> dict:
    """The whole deterministic tour for one analysis. Pure: record, facts and call traces in, JSON out.

    ``stageOf`` (path -> stage id, shown files only) is returned for the server's own use: the calls
    route stamps it on CALLS files and the prose pass reads it; the route drops it from the response.
    """
    dep_data = record.get("dep_data") or {}
    profile_list = [p for p in record.get("file_profiles") or [] if p.get("path")]
    profiles = {p["path"]: p for p in profile_list}
    edges = [e for e in dep_data.get("edges") or [] if e.get("source") and e.get("target")]
    flags = compute_flags(profile_list, dep_data)

    shown = [p for p, prof in profiles.items() if in_stages(p, prof.get("role"))]
    routes_of = {p: list((facts.get(p) or {}).get("routes") or []) for p in shown}
    # Editor lines (FileProfile.lines); profiles from before pipeline 8 only have loc, code lines.
    lines = {p: int(profiles[p].get("lines") or profiles[p].get("loc") or 0) for p in profiles}

    stages, stage_of = build_stages(profiles, shown, routes_of, edges, grouping)
    nodes, sys_edges, services = build_system(stages, stage_of, edges, dep_data.get("file_imports") or {})
    stops, chapters = build_stops(stages, sys_edges, services)
    orphans = classify_orphans(profile_list, flags)
    stage_data = build_stage_data(stages, stage_of, edges, facts, lines, flags, profiles)
    deck = build_deck(stages, stage_of, dep_data, facts, lines, routes_of, orphans, calls)

    owner, name, sha = parse_signature(record)
    model = {
        "v": MODEL_VERSION,
        "repo": {
            "id": repo_id,
            "owner": owner,
            "name": name,
            "sha": sha,
            "github": f"https://github.com/{owner}/{name}" if owner and name and on_github(record) else None,
            "files": len(profiles),
            "shown": len(shown),
        },
        "system": {"nodes": nodes, "edges": sys_edges},
        "chapters": chapters,
        "stages": stage_data,
        "stageOf": stage_of,
        "stops": stops,
        "deck": deck,
        "groups": GROUP_NOTES,
        "orphans": orphans,
        "changes": build_changes(record.get("last_change_map"), stage_of, stops),
        "recallOrder": [s.id for s in sorted(stages, key=lambda s: (-s.weight, s.id))],
    }
    model["key"] = model_key(model)
    return model
