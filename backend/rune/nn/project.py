"""The repo's Python files as one program: where each top-level name is defined, across imports."""

import ast
import math
import os
import posixpath
import sys
import time
from collections.abc import Iterable, Iterator, Mapping
from dataclasses import dataclass, field
from typing import Any

# Names an absolute import always takes from outside the repo, even if a file here shares the name.
_OUTSIDE = sys.stdlib_module_names | {"torch"}


def bindings(body: list[ast.stmt]) -> tuple[dict[str, ast.stmt], list[ast.ImportFrom]]:
    """Each name a block defines, with the statement that defines it, and its `import *` lines.

    The last definition wins, except that an `else` or `except` only fills in names the main branch left out.
    """
    found: dict[str, ast.stmt] = {}
    stars: list[ast.ImportFrom] = []

    def names(target: ast.expr) -> list[str]:
        if isinstance(target, ast.Name):
            return [target.id]
        return [n for t in target.elts for n in names(t)] if isinstance(target, ast.Tuple | ast.List) else []

    def walk(statements: list[ast.stmt], fallback: bool) -> None:
        for s in statements:
            defined: list[str] = []
            if isinstance(s, ast.FunctionDef | ast.AsyncFunctionDef | ast.ClassDef):
                defined = [s.name]
            elif isinstance(s, ast.Import):
                defined = [a.asname or a.name.split(".")[0] for a in s.names]
            elif isinstance(s, ast.ImportFrom):
                if s.names[0].name == "*":
                    stars.append(s)
                else:
                    defined = [a.asname or a.name for a in s.names]
            elif isinstance(s, ast.Assign):
                defined = [n for t in s.targets for n in names(t)]
            elif isinstance(s, ast.AnnAssign) and s.value is not None:
                defined = names(s.target)
            elif isinstance(s, ast.If):
                walk(s.body, fallback)
                walk(s.orelse, True)
            elif isinstance(s, ast.With):
                walk(s.body, fallback)
            elif isinstance(s, ast.Try):
                walk(s.body, fallback)
                for handler in s.handlers:
                    walk(handler.body, True)
                walk(s.orelse, fallback)
            for name in defined:
                if not fallback or name not in found:
                    found[name] = s

    walk(body, False)
    return found, stars


@dataclass(eq=False)
class SourceFile:
    path: str
    source: str
    tree: ast.Module
    names: dict[str, ast.stmt] = field(init=False)
    stars: list[ast.ImportFrom] = field(init=False)

    def __post_init__(self) -> None:
        self.names, self.stars = bindings(self.tree.body)
        self._lines = self.source.splitlines()

    def text(self, node: ast.AST, limit: int = 200) -> str:
        """The code of one node, on one line."""
        line, end = getattr(node, "lineno", 0), getattr(node, "end_lineno", 0)
        if line and line == end:
            raw = self._lines[line - 1].encode()
            text = raw[node.col_offset : node.end_col_offset].decode(errors="replace")  # type: ignore[attr-defined]
        else:
            text = ast.unparse(node)
        return text if len(text) <= limit else text[: limit - 1] + "…"


@dataclass(eq=False)
class Package:
    """A module or package of the repo, as a value: `from models import blocks` binds one."""

    folder: str
    file: SourceFile | None


@dataclass(eq=False)
class Env:
    """The names visible at one point: a function's own, then those around it, then the file's."""

    file: SourceFile
    up: "Env | None" = None
    vars: dict[str, Any] = field(default_factory=dict)
    me: Any = None  # the object and class a method runs for, which super() needs
    cls: Any = None
    yields: list[Any] | None = None


class RepoFiles(Mapping[str, str]):
    """A cloned repo's files by path. One that isn't in memory is read from disk, when something first needs it."""

    def __init__(self, root: str, paths: Iterable[str], loaded: Mapping[str, str]):
        self.root, self.paths, self.loaded = root, dict.fromkeys(paths), loaded

    def __getitem__(self, path: str) -> str:
        if path not in self.paths:
            raise KeyError(path)
        if path in self.loaded:
            return self.loaded[path]
        with open(os.path.join(self.root, path), encoding="utf-8", errors="ignore") as f:
            return f.read()

    def __iter__(self) -> Iterator[str]:
        return iter(self.paths)

    def __len__(self) -> int:
        return len(self.paths)


class Project:
    """`listed` are the files to look for models in; imports from them reach every file."""

    def __init__(self, files: Mapping[str, str], listed: list[str] | None = None, seconds: float = math.inf):
        self.sources = files
        self.listed = list(files) if listed is None else listed
        self.deadline = time.monotonic() + seconds
        self.signs: dict[str, list[Any]] = {}  # what each file says of the size of images (image_size.py)
        self.skipped: dict[str, str] = {}
        self._parsed: dict[str, SourceFile | None] = {}
        self._generators: dict[ast.AST, bool] = {}

    def file(self, path: str) -> SourceFile | None:
        """The parsed file, or None if it's missing or isn't valid Python."""
        if path not in self._parsed:
            self._parsed[path] = None
            if path in self.sources:
                try:
                    source = self.sources[path]
                    self._parsed[path] = SourceFile(path, source, ast.parse(source))
                except (SyntaxError, ValueError, RecursionError, MemoryError, OSError) as e:
                    self.skipped[path] = f"{type(e).__name__}: {e}"
        return self._parsed[path]

    def out_of_time(self) -> bool:
        return time.monotonic() > self.deadline

    def is_generator(self, function: ast.AST) -> bool:
        """Whether a function yields. Asked at every call, so it's worked out once."""

        def inside(n: ast.AST) -> Iterator[ast.AST]:
            for child in ast.iter_child_nodes(n):
                if not isinstance(child, ast.FunctionDef | ast.AsyncFunctionDef | ast.Lambda | ast.ClassDef):
                    yield child
                    yield from inside(child)

        if function not in self._generators:
            self._generators[function] = any(isinstance(n, ast.Yield | ast.YieldFrom) for n in inside(function))
        return self._generators[function]

    def package(self, dotted: str, importer: str, level: int = 0) -> Package | None:
        """What `import dotted` means in `importer`, if it's in the repo."""
        parts = dotted.split(".") if dotted else []
        if level:
            folder = posixpath.dirname(importer)
            for _ in range(level - 1):
                folder = posixpath.dirname(folder)
            return self._at(posixpath.join(folder, *parts))
        if not parts or parts[0] in _OUTSIDE:
            return None
        # Installed or run from a folder, the same import can mean several files: take the nearest to the importer.
        tail = "/".join(parts)
        folders = {
            path.removesuffix("/__init__.py").removesuffix(".py")
            for path in self.sources
            if f"/{path}".endswith((f"/{tail}.py", f"/{tail}/__init__.py"))
        }
        if not folders:
            return None
        return self._at(max(sorted(folders), key=lambda f: len(posixpath.commonprefix([f, importer]))))

    def _at(self, folder: str) -> Package | None:
        for path in (f"{folder}.py", f"{folder}/__init__.py" if folder else "__init__.py"):
            if path in self.sources:
                return Package(folder, self.file(path))
        inside = f"{folder}/" if folder else ""
        return Package(folder, None) if any(path.startswith(inside) for path in self.sources) else None
