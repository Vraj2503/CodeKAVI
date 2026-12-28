"""Finds the neural networks a repo defines, and records each one.

    extract_models({"model.py": source, ...}) -> [record, ...]      (ir.NNModel, JSON-ready)
    models_to_draw(files, paths) -> [record, ...]                   (those the app can draw)

One file or model that can't be read costs only itself. A model that could only be read in part says why in `gaps`.
"""

import ast
import json
import logging
from collections import Counter
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

from rune.nn.assemble import Assembler
from rune.nn.interp import MISSING, RaisedError, Site, Where
from rune.nn.ir import CodeRef, Configuration, NNModel
from rune.nn.project import Project, SourceFile
from rune.nn.torch_interp import TorchInterp, is_module
from rune.nn.values import ClassVal, Func, Module, Unknown

logger = logging.getLogger(__name__)

MAX_CONFIGURATIONS = 3  # of one class: resnet18, resnet34 and resnet50, not all ten
MAX_REPO_SECONDS = 4.0
MAX_CHARACTERS = 1_000_000  # of the records the app keeps for a repo; one can take up to 150,000
MAX_READINGS = 12  # of one model, to see whether what its code leaves open matters


@dataclass
class _Entry:
    """One way a file builds a model: a function called with its defaults, or a class."""

    name: str
    node: ast.FunctionDef | ast.ClassDef
    settings: ClassVal | None = None  # the config class to build it from


def extract_models(files: Mapping[str, str], only: str | None = None) -> list[dict[str, Any]]:
    """Every model in the repo's Python files, or in the file `only`, whose imports still reach the others."""
    project = Project(files)
    return [record for path in ([only] if only else sorted(files)) for record in _models_in(project, path)]


def models_to_draw(files: Mapping[str, str], paths: list[str]) -> list[dict[str, Any]]:
    """The models in these files that were read in full, with every size they need known.

    `paths` come most important first. A class's first configuration goes before any class's second, for as many as
    are worth sending to a browser.
    """
    project = Project(files, paths, MAX_REPO_SECONDS)
    found: list[tuple[int, dict[str, Any]]] = []
    parts = 0
    for path in paths:
        turns: Counter[str] = Counter()
        for record in [] if project.out_of_time() else _models_in(project, path):
            if _is_settled(record):
                found.append((turns[record["name"]], record))
                turns[record["name"]] += 1
            else:
                parts += 1
    kept: list[dict[str, Any]] = []
    room = MAX_CHARACTERS
    for _, record in sorted(found, key=lambda f: f[0]):
        size = len(json.dumps(record))
        if size <= min(room, 150_000):
            kept.append(record)
            room -= size
    logger.info(
        f"Read {len(found)} model(s) in full and {parts} in part from {len(paths)} file(s), kept {len(kept)}"
        f"{'; stopped early' if project.out_of_time() else ''}"
    )
    return kept


def _is_settled(record: dict[str, Any]) -> bool:
    """Whether everything that decides a size is known. How much a dropout layer drops isn't one of those."""
    layers = [n for n in record["nodes"].values() if n["kind"] == "layer" and n["category"] != "dropout"]
    values = [s["value"] for s in record["symbols"].values()] + [v for n in layers for v in n.get("args", {}).values()]
    return (
        not record["gaps"]
        and all(v["src"] != "unknown" for v in values)
        and all(i["layout"] != "unknown" for i in record["inputs"])
    )


def _models_in(project: Project, path: str) -> list[dict[str, Any]]:
    file = project.file(path)
    if file is None:
        logger.info(f"Skipped {path}: {project.skipped.get(path, "it isn't there")}")
        return []
    try:
        return _from_file(project, file)
    except Exception as e:
        logger.warning(f"No models read from {path}: {type(e).__name__}: {e}")
        return []


def _from_file(project: Project, file: SourceFile) -> list[dict[str, Any]]:
    records: list[dict[str, Any]] = []
    built: dict[str, int] = {}  # class → configurations recorded
    inside: set[str] = set()  # classes that turned out to be parts of a model
    finder = TorchInterp(project)

    def read(entry: _Entry) -> None:
        if project.out_of_time():
            return
        try:
            record = _read(project, file, entry)
            dumped = record.dump() if record else None
        except Exception as e:
            logger.warning(f"{file.path}: {entry.name} wasn't read: {type(e).__name__}: {e}")
            return
        if record is None or dumped is None or built.get(record.name, 0) >= MAX_CONFIGURATIONS:
            return
        built[record.name] = built.get(record.name, 0) + 1
        inside.update(n.cls for n in record.nodes.values() if n.cls and n.id)
        records.append(dumped)

    classes = [
        (s, value)
        for s in file.tree.body
        if isinstance(s, ast.ClassDef)
        and isinstance(value := finder.top_level(file, s.name), ClassVal)
        and is_module(value)
    ]
    for s in file.tree.body:
        if isinstance(s, ast.FunctionDef) and _needs_nothing(s.args):
            uses = _reaches(finder, file, s, set())
            if uses and all(built.get(name, 0) < MAX_CONFIGURATIONS for name in uses):
                read(_Entry(s.name, s))
    # A class another one uses is a part, not a model; it gets its turn only if nothing that uses it could be read.
    used = {n.id for s, _ in classes for n in ast.walk(s) if isinstance(n, ast.Name) and n.id != s.name}
    for s, value in sorted(classes, key=lambda c: c[0].name in used):
        if s.name in built or s.name in inside or (s.name in used and records):
            continue
        read(_Entry(s.name, s, _settings_for(finder, file, value)))
    return records


def _read(project: Project, file: SourceFile, entry: _Entry) -> NNModel | None:
    """A model, with whatever may be missing from it in `gaps`.

    A test or a loop that the code doesn't settle was read one way. It matters only if the model comes out different
    the other way, so each is tried: nanoGPT loops over its parameters to initialize them, which changes nothing.

    shortcut: each is tried on its own, not in every combination; try pairs if a model ever slips through.
    """
    first = _once(project, file, entry)
    if first is None:
        return None
    record, base = first
    looks = base.looks(record)
    asked = dict(base.interp.unsettled)
    waiting = [frozenset([where]) for where in asked]
    order = list(asked)
    readings = 1
    while waiting and not record.gaps:
        other_way, question = waiting.pop(0), asked[order.pop(0)]
        readings += 1
        if readings > MAX_READINGS:
            record.gaps.append(f"{question}, and there's too much like it to check")
            break
        try:
            other = _once(project, file, entry, other_way)
        except RaisedError:
            continue  # the code stops with an error that way, so a model that works never goes there
        except Exception:
            other = None
        if other is None or other[0].gaps or other[1].looks(other[0]) != looks:
            record.gaps.append(question)
            break
        for where, new in other[1].interp.unsettled.items():
            if where not in asked:
                asked[where] = new
                order.append(where)
                waiting.append(other_way | {where})
    return record


def _once(
    project: Project, file: SourceFile, entry: _Entry, other_way: frozenset[Where] = frozenset()
) -> tuple[NNModel, Assembler] | None:
    """One reading of a model."""
    interp = TorchInterp(project, other_way)
    found = _build(interp, file, entry)
    if found is None:
        return None
    root, call = found
    names = interp.trace(root, Site(entry.node, file))
    label = f"{entry.settings.name} defaults" if entry.settings else entry.name
    code = CodeRef(file=file.path, line=entry.node.lineno, end_line=entry.node.end_lineno)
    made = Assembler(interp, root, file)
    return made.record(Configuration(label=label, call=call, code=code), names), made


def _needs_nothing(spec: ast.arguments) -> bool:
    """Whether a function can be called with no arguments."""
    required = len(spec.posonlyargs) + len(spec.args) - len(spec.defaults)
    return required <= 0 and all(d is not None for d in spec.kw_defaults)


def _reaches(interp: TorchInterp, file: SourceFile, node: ast.AST, seen: set[ast.AST]) -> set[str]:
    """The model classes a function uses, itself or through the functions it calls."""
    if node in seen:
        return set()
    seen.add(node)
    found: set[str] = set()
    for name in {n.id for n in ast.walk(node) if isinstance(n, ast.Name)}:
        value = interp.top_level(file, name) if name in file.names else MISSING
        if isinstance(value, ClassVal) and is_module(value):
            found.add(value.name)
        elif isinstance(value, Func):
            found |= _reaches(interp, value.env.file, value.node, seen)
    return found


def _build(interp: TorchInterp, file: SourceFile, entry: _Entry) -> tuple[Module, str] | None:
    target = interp.top_level(file, entry.name)
    site = Site(entry.node, file)
    args: list[Any] = []
    call = f"{entry.name}()"
    if isinstance(target, Func):
        interp.entry = target
    elif isinstance(target, ClassVal):
        init = interp.class_attribute(target, "__init__", None, site)
        spec = init.node.args if isinstance(init, Func) else None
        missing = [p.arg for p in spec.args[1 : len(spec.args) - len(spec.defaults)]] if spec else []
        if entry.settings:
            settings = interp.top_level(entry.settings.env.file, entry.settings.name)
            args = [interp.call(settings, [], {}, site)]
            call = f"{entry.name}({entry.settings.name}())"
        elif missing:
            args = [Unknown(f"{name} is given when the model is built") for name in missing]
            call = f"{entry.name}({', '.join(missing)})"
    root = interp.call(target, args, {}, site)
    return (root, call) if isinstance(root, Module) and root.kids else None


def _settings_for(interp: TorchInterp, file: SourceFile, cls: ClassVal) -> ClassVal | None:
    """The config class a model takes: the one it's annotated with, or the one that has everything it reads."""
    init = interp.class_attribute(cls, "__init__", None, Site(cls.node, file))
    if not isinstance(init, Func) or isinstance(init.node, ast.Lambda):
        return None
    spec = init.node.args
    required = spec.args[1 : len(spec.args) - len(spec.defaults)]
    if len(required) != 1:
        return None
    param = required[0]
    if param.annotation is not None:
        annotated = interp.eval(param.annotation, init.env)
        if isinstance(annotated, ClassVal):
            return annotated if _complete(annotated) else None
    reads = {
        n.attr
        for n in ast.walk(init.node)
        if isinstance(n, ast.Attribute) and isinstance(n.value, ast.Name) and n.value.id == param.arg
    }
    for name in init.env.file.names if reads else []:
        found = interp.top_level(init.env.file, name)
        if isinstance(found, ClassVal) and not is_module(found) and reads <= found.names.keys() and _complete(found):
            return found
    return None


def _complete(cls: ClassVal) -> bool:
    """Whether every field of a config class has a default."""
    return all(
        s.value is not None
        for c in cls.order
        if isinstance(c, ClassVal)
        for s in c.node.body
        if isinstance(s, ast.AnnAssign)
    )
