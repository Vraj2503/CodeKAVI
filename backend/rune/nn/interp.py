"""Reads Python the way it would run, without running it.

Repo code is never imported or executed: each statement is worked out on the values in values.py. What can be known
is known exactly, and the rest is `Unknown`. This half is plain Python; torch_interp.py adds what torch means.
"""

import ast
import math
import operator
import re
import time
from collections.abc import Callable
from dataclasses import dataclass, replace
from typing import Any

from rune.nn.project import Env, Package, Project, SourceFile, bindings
from rune.nn.values import (
    UNSET,
    Builtin,
    ClassVal,
    Const,
    Ext,
    Func,
    Loop,
    Method,
    NotKnownError,
    Obj,
    Partial,
    Super,
    Unknown,
    known,
    raw,
    symbols,
)

MAX_SECONDS = 1.5
MAX_STEPS = 500_000
MAX_DEPTH = 40
MAX_ITEMS = 4096
MAX_FORMULA = 45  # terms; a longer one is kept as its value alone, since a record can only nest so deep

MISSING: Any = object()
_REST = Unknown("it comes from a *list that isn't known")
NUMBER = Const(UNSET, "unknown")  # a plain value, as opposed to a tensor or a layer, but which one isn't known
Where = tuple[str, int, int]  # file, line, column


class TooBigError(Exception):
    """This model is too big or too slow to read."""


class RaisedError(Exception):
    """The repo's code raises here."""


@dataclass(slots=True)
class _Returned:
    value: Any


# How a statement ended, when it wasn't simply done: one of these, or a _Returned.
_BREAK, _CONTINUE = object(), object()


@dataclass(slots=True)
class Site:
    """Where a call is written."""

    node: ast.AST
    file: SourceFile

    @property
    def at(self) -> tuple[str, int]:
        return self.file.path, getattr(self.node, "lineno", 1)

    @property
    def text(self) -> str:
        return self.file.text(self.node)

    def argument(self, key: int | str) -> str | None:
        """How one argument is written, unless it's a plain literal."""
        node: ast.AST | None = None
        if isinstance(self.node, ast.Call):
            if isinstance(key, str):
                node = next((k.value for k in self.node.keywords if k.arg == key), None)
            elif key < len(self.node.args) and not any(isinstance(a, ast.Starred) for a in self.node.args[: key + 1]):
                node = self.node.args[key]
        return None if node is None or isinstance(node, ast.Constant) else self.file.text(node)


_BINARY: dict[type, tuple[str, Callable[[Any, Any], Any]]] = {
    ast.Add: ("+", operator.add),
    ast.Sub: ("-", operator.sub),
    ast.Mult: ("*", operator.mul),
    ast.Div: ("/", operator.truediv),
    ast.FloorDiv: ("//", operator.floordiv),
    ast.Mod: ("%", operator.mod),
    ast.Pow: ("**", operator.pow),
    ast.LShift: ("<<", operator.lshift),
    ast.RShift: (">>", operator.rshift),
    ast.BitOr: ("|", operator.or_),
    ast.BitAnd: ("&", operator.and_),
    ast.BitXor: ("^", operator.xor),
}
_UNARY: dict[type, Callable[[Any], Any]] = {ast.USub: operator.neg, ast.UAdd: operator.pos, ast.Invert: operator.invert}
_CONVERSIONS: dict[int, Callable[[Any], str]] = {115: str, 114: repr, 97: ascii}  # !s, !r, !a
_IS: dict[type, type] = {ast.Is: ast.Eq, ast.IsNot: ast.NotEq}
_IN_BROWSER = {"+", "-", "*", "/", "//", "%", "**", "neg", "min", "max", "int", "ceil", "floor"}
_COMPARE: dict[type, Callable[[Any, Any], bool]] = {
    ast.Eq: operator.eq,
    ast.NotEq: operator.ne,
    ast.Lt: operator.lt,
    ast.LtE: operator.le,
    ast.Gt: operator.gt,
    ast.GtE: operator.ge,
    ast.In: lambda a, b: a in b,
    ast.NotIn: lambda a, b: a not in b,
}
_STR_METHODS = {
    "capitalize", "count", "endswith", "find", "format", "index", "isdigit", "join", "lower", "lstrip",
    "partition", "replace", "rpartition", "rsplit", "rstrip", "split", "startswith", "strip", "title", "upper",
    "removeprefix", "removesuffix",
}  # fmt: skip
_BUILTINS = {
    "abs", "all", "any", "bool", "callable", "dict", "divmod", "enumerate", "filter", "float", "frozenset",
    "getattr", "hasattr", "int", "isinstance", "issubclass", "iter", "len", "list", "map", "max", "min", "next",
    "object", "pow", "print", "range", "repr", "reversed", "round", "set", "setattr", "slice", "sorted", "str",
    "sum", "super", "tuple", "type", "zip", "NotImplementedError", "ValueError", "RuntimeError", "Exception",
    "TypeError", "KeyError", "AssertionError",
}  # fmt: skip
CHANGES = {
    "append", "extend", "insert", "pop", "popitem", "remove", "clear", "sort", "reverse", "update", "setdefault",
    "add", "discard",
}  # fmt: skip
_WIDE = re.compile(r"\d{4}|\*")  # a format asking for a very wide field, or taking its width from an argument


def compute(op: type, a: Any, b: Any) -> Any:
    """`a op b` on plain values. NotKnownError if Python would raise, or if the result could be huge."""
    if op is ast.Pow and (abs(a) > 1e6 or abs(b) > 64):
        raise NotKnownError
    if op is ast.LShift and b > 64:
        raise NotKnownError
    if op is ast.Mult:
        for sequence, times in ((a, b), (b, a)):
            if isinstance(sequence, str) and isinstance(times, int) and len(sequence) * times > MAX_ITEMS:
                raise NotKnownError
    if op is ast.Mod and isinstance(a, str) and _WIDE.search(a):
        raise NotKnownError
    try:
        result = _BINARY[op][1](a, b)
    except (ArithmeticError, TypeError, ValueError) as e:
        raise NotKnownError from e
    if (isinstance(result, int) and result.bit_length() > 256) or (isinstance(result, str) and len(result) > MAX_ITEMS):
        raise NotKnownError
    return result


def _too_long(expr: Any) -> bool:
    waiting, count = [expr], 0
    while waiting and count <= MAX_FORMULA:
        count += 1
        part = waiting.pop()
        waiting.extend(part.get("args", ()) if isinstance(part, dict) else ())
    return count > MAX_FORMULA


def _unique(items: list[Any]) -> list[Any]:
    """A set, kept as a list: what's known once, and everything else."""
    seen: dict[Any, Any] = {}
    for item in items:
        try:
            seen.setdefault(raw(item), item)
        except (NotKnownError, TypeError):
            seen[id(item)] = item
    return list(seen.values())


def _limited(value: Any) -> Any:
    """A list, tuple or dict, unless it holds too much: counted all the way down, since lists can share lists."""
    waiting, count = [value], 0
    while waiting:
        held = waiting.pop()
        parts = held.values() if isinstance(held, dict) else held if isinstance(held, list | tuple) else ()
        count += len(parts)
        if count > 4 * MAX_ITEMS:
            raise TooBigError("a list here grows without limit")
        waiting.extend(parts)
    return value


class Interp:
    """Works through a repo's code.

    What it can't follow is never dropped quietly. Something lost goes in `gaps`. A test or a loop the code doesn't
    settle goes in `unsettled` and is read one way; `other_way` names those to read the other way, so that a second
    reading can show whether they matter (extract.py).
    """

    def __init__(self, project: Project, other_way: frozenset[Where] = frozenset()):
        self.project = project
        self.gaps: list[str] = []
        self.unsettled: dict[Where, str] = {}
        self.other_way = other_way
        self.structural: set[str] = set()  # settings that decided a branch, so changing one changes the structure
        self.loops: list[Loop] = []
        self._files: dict[str, Env] = {}
        self._watching: set[str] | None = None
        self._steps = 0
        self._loop_keys = 0
        self._depth = 0
        self._deadline = min(time.monotonic() + MAX_SECONDS, project.deadline)

    def gap(self, site: Site, what: str) -> None:
        text = f"{site.file.path}:{site.at[1]}: {what}"
        if text not in self.gaps:
            self.gaps.append(text)

    def _read_other_way(self, node: ast.stmt | ast.expr, file: SourceFile, what: str, shown: ast.expr) -> bool:
        """Remember a question the code doesn't settle. True when this reading takes the second answer."""
        where = (file.path, node.lineno, node.col_offset)
        if where not in self.unsettled:
            code = f"`{file.text(shown, 80)}`"
            self.unsettled[where] = f"{file.path}:{node.lineno}: the code doesn't say {what.replace('...', code)}"
        return where in self.other_way

    def _tick(self) -> None:
        self._steps += 1
        if self._steps > MAX_STEPS or (self._steps % 256 == 0 and time.monotonic() > self._deadline):
            raise TooBigError("this model is too big to read in full")

    # ── Names ──────────────────────────────────────────────────────────

    def env_of(self, file: SourceFile) -> Env:
        return self._files.setdefault(file.path, Env(file))

    def lookup(self, name: str, env: Env) -> Any:
        scope: Env | None = env
        while scope is not None:
            if name in scope.vars:
                return scope.vars[name]
            scope = scope.up
        value = self.top_level(env.file, name)
        if value is not MISSING:
            return value
        return Builtin(name) if name in _BUILTINS else Unknown(f"{name} isn't defined in the repo")

    def top_level(self, file: SourceFile, name: str) -> Any:
        """A name at the top of a file. Only the statement that defines it is worked out, when it's first needed."""
        env = self.env_of(file)
        if name in env.vars:
            return env.vars[name]
        statement = file.names.get(name)
        if statement is None:
            for star in file.stars:
                package = self.project.package(star.module or "", file.path, star.level)
                if package and package.file and package.file is not file:
                    value = self.top_level(package.file, name)
                    if value is not MISSING:
                        return value
            return MISSING
        env.vars[name] = Unknown(f"{name} is defined through itself")
        self.statement(statement, env)
        return env.vars[name]

    def _import(self, s: ast.Import | ast.ImportFrom, env: Env) -> None:
        for alias in s.names:
            if isinstance(s, ast.Import):
                # `import a.b` binds a; `import a.b as c` binds a.b
                dotted = alias.name if alias.asname else alias.name.split(".")[0]
                env.vars[alias.asname or dotted] = self.project.package(dotted, env.file.path) or Ext(dotted)
            elif alias.name != "*":
                package = self.project.package(s.module or "", env.file.path, s.level)
                value = self._from_package(package, alias.name) if package else MISSING
                if value is MISSING:
                    value = Ext(f"{'.' * s.level}{s.module or ''}.{alias.name}".lstrip("."))
                env.vars[alias.asname or alias.name] = value

    def _from_package(self, package: Package, name: str) -> Any:
        if package.file:
            value = self.top_level(package.file, name)
            if value is not MISSING:
                return value
        inner = f"{package.folder}/{name}" if package.folder else name
        for path in (f"{inner}.py", f"{inner}/__init__.py"):
            if path in self.project.sources:
                return Package(inner, self.project.file(path))
        return MISSING

    # ── Statements ─────────────────────────────────────────────────────

    def block(self, body: list[ast.stmt], env: Env) -> Any:
        for s in body:
            if (ended := self.statement(s, env)) is not None:
                return ended
        return None

    def statement(self, s: ast.stmt, env: Env) -> Any:
        self._tick()
        match s:
            case ast.Expr():
                self.eval(s.value, env)
            case ast.Assign():
                value = self.eval(s.value, env)
                for target in s.targets:
                    self.assign(target, value, env)
            case ast.AnnAssign():
                if s.value is not None:
                    self.assign(s.target, self.eval(s.value, env), env)
            case ast.AugAssign():
                before, added = self.eval(s.target, env), self.eval(s.value, env)
                if isinstance(before, list) and isinstance(s.op, ast.Add):
                    before.extend(self._spread(added))  # += on a list changes that list
                    _limited(before)
                else:
                    self.assign(s.target, self.in_place(type(s.op), before, added, Site(s, env.file)), env)
            case ast.Return():
                return _Returned(self.eval(s.value, env) if s.value else Const(None))
            case ast.If():
                return self._if(s, env)
            case ast.For():
                return self._for(s, env)
            case ast.While():
                return self._while(s, env)
            case ast.FunctionDef() | ast.AsyncFunctionDef():
                env.vars[s.name] = Func(s, env)
            case ast.ClassDef():
                env.vars[s.name] = self.make_class(s, env)
            case ast.Import() | ast.ImportFrom():
                self._import(s, env)
            case ast.With():
                for item in s.items:
                    if item.optional_vars is not None:
                        self.assign(item.optional_vars, Unknown("it comes from a with statement"), env)
                return self.block(s.body, env)
            case ast.Try():
                try:
                    ended = self.block([*s.body, *s.orelse], env)
                except RaisedError:
                    ended = self.block(s.handlers[0].body, env) if s.handlers else None
                return self.block(s.finalbody, env) or ended
            case ast.Raise():
                raise RaisedError(env.file.text(s))
            case ast.Break():
                return _BREAK
            case ast.Continue():
                return _CONTINUE
            case ast.Delete():
                for target in s.targets:
                    self._delete(target, env)
            case ast.Pass() | ast.Assert() | ast.Global() | ast.Nonlocal():
                pass
            case _:
                self.gap(Site(s, env.file), f"a {type(s).__name__.lower()} statement isn't followed")
        return None

    def _delete(self, target: ast.expr, env: Env) -> None:
        if isinstance(target, ast.Name):
            env.vars.pop(target.id, None)
        elif isinstance(target, ast.Attribute):
            self.delete_attribute(self.eval(target.value, env), target.attr)
        elif isinstance(target, ast.Subscript):
            holder, key = self.eval(target.value, env), self.eval(target.slice, env)
            try:
                del holder[self._key(key)]
            except (NotKnownError, LookupError, TypeError):
                if not isinstance(holder, Unknown):
                    self.gap(Site(target, env.file), "removes an item, and which one isn't known")

    def delete_attribute(self, obj: Any, name: str) -> None:
        if isinstance(obj, Obj):
            obj.attrs.pop(name, None)

    def assign(self, target: ast.expr, value: Any, env: Env) -> None:
        match target:
            case ast.Name():
                env.vars[target.id] = value
            case ast.Attribute():
                self.set_attribute(self.eval(target.value, env), target.attr, value)
            case ast.Subscript():
                holder, key = self.eval(target.value, env), self.eval(target.slice, env)
                self.set_item(holder, key, value, Site(target, env.file))
            case ast.Starred():
                self.assign(target.value, value, env)
            case ast.Tuple() | ast.List():
                n = len(target.elts)
                star = next((i for i, t in enumerate(target.elts) if isinstance(t, ast.Starred)), None)
                items = self.items(value, None if star is not None else n)
                if items is not None and star is not None and len(items) >= n - 1:
                    after = len(items) - (n - 1 - star)
                    items = [*items[:star], items[star:after], *items[after:]]
                if items is None or len(items) != n:
                    items = [Unknown("it's unpacked from something unknown")] * n
                for t, item in zip(target.elts, items, strict=True):
                    self.assign(t, item, env)

    def set_attribute(self, obj: Any, name: str, value: Any) -> None:
        if isinstance(obj, Obj | ClassVal):
            obj.attrs[name] = value

    def set_item(self, obj: Any, key: Any, value: Any, site: Site) -> None:
        if isinstance(obj, list | dict):
            try:
                obj[self._key(key)] = value
            except (NotKnownError, LookupError, TypeError, ValueError):
                self.gap(site, "sets an item, and which one isn't known")

    @staticmethod
    def _key(key: Any) -> Any:
        """A key, an index or a slice as Python's own. NotKnownError when it can't be told."""
        if isinstance(key, Ext | Builtin):
            return key.name
        if isinstance(key, ClassVal | Func):
            return id(key)
        return slice(raw(key.start), raw(key.stop), raw(key.step)) if isinstance(key, slice) else raw(key)

    def condition(self, test: ast.expr, env: Env) -> bool | None:
        """Whether a test holds, or None. Settings it reads now shape the model."""
        outer, self._watching = self._watching, set()
        try:
            return self.truth(self.eval(test, env))
        finally:
            self.structural |= self._watching
            self._watching = outer if outer is None else outer | self._watching

    def _if(self, s: ast.If, env: Env) -> Any:
        holds = self.condition(s.test, env)
        if holds is None:
            if self._either(s, env):
                return None
            holds = self._guess(s) != self._read_other_way(s, env.file, "whether ...", s.test)
        return self.block(s.body if holds else s.orelse, env)

    def _either(self, s: ast.If, env: Env) -> bool:
        """An unknown test that only picks a value: `nc = 1 if mnist else 3`, spelled as if/else."""
        sides = [s.body, s.orelse]
        if not all(
            len(b) == 1 and isinstance(b[0], ast.Assign) and isinstance(b[0].targets[0], ast.Name) for b in sides
        ):
            return False
        one, two = s.body[0], s.orelse[0]
        assert isinstance(one, ast.Assign) and isinstance(two, ast.Assign)
        if ast.dump(one.targets[0]) != ast.dump(two.targets[0]):
            return False
        self.assign(one.targets[0], self._one_of(self.eval(one.value, env), self.eval(two.value, env)), env)
        return True

    @staticmethod
    def _one_of(a: Any, b: Any) -> Any:
        if known(a) and known(b):
            return a if a.v == b.v else Unknown("it depends on something set when the code runs", [a.v, b.v])
        return a if a is b else Unknown("it depends on something set when the code runs")

    @staticmethod
    def _guess(s: ast.If) -> bool:
        """Which way an unknown test goes: not into an error, then the side that uses more of the model."""

        def fails(body: list[ast.stmt]) -> bool:
            return bool(body) and isinstance(body[-1], ast.Raise)

        def uses(body: list[ast.stmt]) -> int:
            return sum(
                isinstance(n, ast.Call)
                and isinstance(n.func, ast.Attribute)
                and ast.unparse(n.func).startswith("self.")
                for b in body
                for n in ast.walk(b)
            )

        if fails(s.body) or fails(s.orelse):
            return not fails(s.body)
        return uses(s.body) >= uses(s.orelse)

    def _loop(self, value: Any, node: ast.expr, file: SourceFile) -> tuple[list[Any], Loop]:
        """What a loop goes over, and how to state its length.

        A length that isn't known is read as one round, or as two the other way: a stack of identical blocks comes
        out the same. Something else that isn't known is read as empty, or as holding one thing the other way.
        """
        self._loop_keys += 1
        items = self.items(value)
        if isinstance(value, _Range):
            start, stop, step = value.start, value.stop, value.step
            if items is None:
                more = self._read_other_way(node, file, "how long ... is", node)
                expr = stop.expr if isinstance(stop, Const) and known(start) and start.v == 0 else None
                return [Unknown("the loop's length isn't known")] * (1 + more), Loop(self._loop_keys, None, expr)
            expr = None
            if start.expr is not None or stop.expr is not None:
                ends = [c.v if c.expr is None else c.expr for c in (stop, start)]
                expr = ends[0] if ends[1] == 0 else {"op": "-", "args": ends}
                if step.v != 1:
                    self.structural |= symbols(expr)
                    expr = None
            return items, Loop(self._loop_keys, len(items), expr)
        if items is None:
            some = self._read_other_way(node, file, "what ... holds", node)
            items = [Unknown("what this loop goes over isn't known")] * some
        return items, Loop(self._loop_keys, len(items), None)

    def _for(self, s: ast.For, env: Env) -> Any:
        items, loop = self._loop(self.eval(s.iter, env), s.iter, env.file)
        self.loops.append(loop)
        try:
            for item in items:
                self._tick()
                self.assign(s.target, item, env)
                ended = self.block(s.body, env)
                if ended is _BREAK:
                    return None
                if isinstance(ended, _Returned):
                    return ended
            return self.block(s.orelse, env)
        finally:
            self.loops.pop()

    def _while(self, s: ast.While, env: Env) -> Any:
        for _ in range(MAX_ITEMS):
            holds = self.condition(s.test, env)
            if not (self._read_other_way(s, env.file, "whether ...", s.test) if holds is None else holds):
                return None
            ended = self.block(s.body, env)
            if isinstance(ended, _Returned):
                return ended
            if ended is _BREAK or holds is None:
                return None
        raise TooBigError("a while loop here has no end")

    # ── Expressions ────────────────────────────────────────────────────

    def eval(self, node: ast.expr, env: Env) -> Any:
        self._tick()
        value = self._eval(node, env)
        if self._watching is not None and isinstance(value, Const) and value.expr is not None:
            self._watching |= symbols(value.expr)
        return value

    def _eval(self, node: ast.expr, env: Env) -> Any:
        match node:
            case ast.Constant():
                return Const(node.value, at=(env.file.path, node.lineno))
            case ast.Name():
                return self.lookup(node.id, env)
            case ast.Attribute():
                return self.attribute(self.eval(node.value, env), node.attr, Site(node, env.file))
            case ast.Call():
                return self._call(node, env)
            case ast.BinOp():
                left, right = self.eval(node.left, env), self.eval(node.right, env)
                return self.binary(type(node.op), left, right, Site(node, env.file))
            case ast.UnaryOp():
                return self.unary(type(node.op), self.eval(node.operand, env), Site(node, env.file))
            case ast.BoolOp():
                return self._boolean(node, env)
            case ast.Compare():
                return self._comparison(node, env)
            case ast.IfExp():
                holds = self.condition(node.test, env)
                if holds is None:
                    return self._one_of(self.eval(node.body, env), self.eval(node.orelse, env))
                return self.eval(node.body if holds else node.orelse, env)
            case ast.Subscript():
                return self.subscript(self.eval(node.value, env), self.eval(node.slice, env), Site(node, env.file))
            case ast.Slice():
                parts = (node.lower, node.upper, node.step)
                return slice(*(self.eval(p, env) if p is not None else Const(None) for p in parts))
            case ast.Tuple():
                return tuple(self._elements(node.elts, env))
            case ast.List():
                return self._elements(node.elts, env)
            case ast.Set():
                return _unique(self._elements(node.elts, env))
            case ast.Dict():
                return self._dict(node, env)
            case ast.ListComp() | ast.SetComp() | ast.GeneratorExp():
                out: list[Any] = []
                if not self._comprehend(node.generators, env, lambda e: out.append(self.eval(node.elt, e))):
                    return Unknown("what it's made from isn't known")
                return _unique(out) if isinstance(node, ast.SetComp) else out
            case ast.DictComp():
                pairs: list[Any] = []
                whole = self._comprehend(
                    node.generators, env, lambda e: pairs.append((self.eval(node.key, e), self.eval(node.value, e)))
                )
                return self._make_dict([pairs], {}) if whole else Unknown("what it's made from isn't known")
            case ast.JoinedStr():
                return self._format(node, env)
            case ast.Lambda():
                return Func(node, env)
            case ast.NamedExpr():
                value = self.eval(node.value, env)
                self.assign(node.target, value, env)
                return value
            case ast.Yield():
                value = self.eval(node.value, env) if node.value else Const(None)
                scope: Env | None = env
                while scope is not None and scope.yields is None:
                    scope = scope.up
                if scope is not None and scope.yields is not None:
                    scope.yields.append(value)
                return Const(None)
        return Unknown(f"`{env.file.text(node, 60)}` isn't something this reader follows")

    def _elements(self, nodes: list[ast.expr], env: Env) -> list[Any]:
        out: list[Any] = []
        for n in nodes:
            if isinstance(n, ast.Starred):
                out.extend(self._spread(self.eval(n.value, env)))
            else:
                out.append(self.eval(n, env))
        return _limited(out)

    def _spread(self, value: Any) -> list[Any]:
        """What `*value` adds to a list: its items, or one thing that stands for however many there are."""
        items = self.items(value)
        return [self.rest_of(value)] if items is None else items

    def rest_of(self, value: Any) -> Any:
        """Stands in a list for `*value` when how many there are isn't known."""
        return _REST

    def _dict(self, node: ast.Dict, env: Env) -> Any:
        made: dict[Any, Any] = {}
        for k, v in zip(node.keys, node.values, strict=True):
            value = self.eval(v, env)
            if k is None and isinstance(value, dict):
                made.update(value)
                continue
            try:
                made[self._key(self.eval(k, env) if k else _REST)] = value
            except (NotKnownError, TypeError):
                return Unknown("one of its keys isn't known")
        return _limited(made)

    def _comprehend(self, generators: list[ast.comprehension], env: Env, emit: Callable[[Env], None]) -> bool:
        """Run a comprehension. False when what it goes over, or what it keeps, isn't known."""
        inner = Env(env.file, env, me=env.me, cls=env.cls)

        def run(depth: int) -> bool:
            if depth == len(generators):
                emit(inner)
                return True
            g = generators[depth]
            value = self.eval(g.iter, inner)
            if self.items(value) is None and not isinstance(value, _Range):
                return False
            items, loop = self._loop(value, g.iter, env.file)
            self.loops.append(loop)
            try:
                for item in items:
                    self._tick()
                    self.assign(g.target, item, inner)
                    keep = [self.condition(test, inner) for test in g.ifs]
                    if False not in keep and (None in keep or not run(depth + 1)):
                        return False
                return True
            finally:
                self.loops.pop()

        return run(0)

    def _format(self, node: ast.JoinedStr, env: Env) -> Any:
        text = ""
        for part in node.values:
            if isinstance(part, ast.Constant):
                text += str(part.value)
                continue
            assert isinstance(part, ast.FormattedValue)
            value = self.eval(part.value, env)
            spec = self._format(part.format_spec, env) if isinstance(part.format_spec, ast.JoinedStr) else Const("")
            try:
                shown = raw(value)
                if _WIDE.search(raw(spec)):
                    raise NotKnownError
                if part.conversion != -1:
                    shown = _CONVERSIONS[part.conversion](shown)
                text += format(shown, spec.v)
            except (NotKnownError, ValueError, TypeError):
                return Unknown("a string built from something unknown")
            if len(text) > MAX_ITEMS:
                return Unknown("this string is too long")
        return Const(text, "computed")

    def _boolean(self, node: ast.BoolOp, env: Env) -> Any:
        stop_on = isinstance(node.op, ast.Or)
        unsure = False
        value: Any = Const(None)
        for part in node.values:
            value = self.eval(part, env)
            holds = self.truth(value)
            if holds is stop_on:
                return value
            unsure |= holds is None
        return Unknown("it depends on something unknown") if unsure else value

    def _comparison(self, node: ast.Compare, env: Env) -> Any:
        left = self.eval(node.left, env)
        for op, right_node in zip(node.ops, node.comparators, strict=True):
            right = self.eval(right_node, env)
            result = self.compare(type(op), left, right, Site(node, env.file))
            if not known(result) or not result.v:
                return result
            left = right
        return Const(True, "computed")

    def compare(self, op: type, a: Any, b: Any, site: Site) -> Any:
        if op in (ast.Is, ast.IsNot, ast.Eq, ast.NotEq):
            same = self._same(a, b)
            if same is not None:
                return Const(same is (op in (ast.Is, ast.Eq)), "computed")
        if op in _IS and not isinstance(a, Const | Unknown) and not isinstance(b, Const | Unknown):
            return Const((a is b) is (op is ast.Is), "computed")
        op = _IS.get(op, op)
        if op in _COMPARE:
            try:
                return Const(bool(_COMPARE[op](raw(a), raw(b))), "computed")
            except (NotKnownError, TypeError):
                pass
        return Unknown("it compares something unknown")

    @staticmethod
    def _same(a: Any, b: Any) -> bool | None:
        """Whether two values are one, when that's a matter of what they are."""
        for one, other in ((a, b), (b, a)):
            if isinstance(one, Const) and one.v is None:
                if isinstance(other, Unknown) or (isinstance(other, Const) and other.v is UNSET):
                    return None
                return isinstance(other, Const) and other.v is None
        if isinstance(a, Ext | Builtin) and isinstance(b, Ext | Builtin):
            return a.name == b.name
        if isinstance(a, ClassVal | Obj | Func) or isinstance(b, ClassVal | Obj | Func):
            return None if isinstance(a, Unknown) or isinstance(b, Unknown) else a is b
        return None

    def truth(self, value: Any) -> bool | None:
        if isinstance(value, Const):
            return None if value.v is UNSET else bool(value.v)
        if isinstance(value, list | tuple | dict):
            return bool(value)
        if isinstance(value, Func | Method | ClassVal | Obj | Builtin | Partial | Package):
            return True
        return None  # something outside the repo could be anything

    def unary(self, op: type, a: Any, site: Site) -> Any:
        if op is ast.Not:
            holds = self.truth(a)
            return Unknown(getattr(a, "why", "it isn't known")) if holds is None else Const(not holds, "computed")
        if isinstance(a, Const):
            expr = None if a.expr is None or op is not ast.USub else {"op": "neg", "args": [a.expr]}
            if a.v is UNSET:
                return Const(UNSET, "computed", expr) if expr else NUMBER
            try:
                value = _UNARY[op](a.v)
                return Const(value, a.src if a.expr is None else "computed", expr, a.at)
            except TypeError:
                pass
        return Unknown("it isn't known")

    def binary(self, op: type, a: Any, b: Any, site: Site) -> Any:
        if isinstance(a, Const) and isinstance(b, Const):
            return self.arithmetic(_BINARY[op][0] if op in _BINARY else "@", [a, b], lambda x, y: compute(op, x, y))
        if op is ast.Add and isinstance(a, list | tuple) and type(a) is type(b):
            return _limited(type(a)([*a, *b]))
        if op is ast.Mult:
            for sequence, times in ((a, b), (b, a)):
                if isinstance(sequence, list | tuple) and known(times) and isinstance(times.v, int):
                    self.structural |= symbols(times.expr)
                    if len(sequence) * times.v <= MAX_ITEMS:
                        return sequence * times.v
        if op is ast.BitOr and isinstance(a, dict) and isinstance(b, dict):
            return a | b
        if op is ast.Mod and known(a) and isinstance(a.v, str):
            try:
                return Const(compute(op, a.v, raw(b)), "computed")
            except NotKnownError:
                pass
        return Unknown("it's worked out from something unknown")

    def in_place(self, op: type, a: Any, b: Any, site: Site) -> Any:
        """`a += b`."""
        return self.binary(op, a, b, site)

    def arithmetic(self, name: str, parts: list[Any], run: Callable[..., Any]) -> Any:
        """A result that keeps its formula when a setting or a tensor's size is part of it."""
        if any(p.v is UNSET and p.expr is None for p in parts):
            return NUMBER
        expr = None
        if any(p.expr is not None for p in parts):
            expr = {"op": name, "args": [p.v if p.expr is None else p.expr for p in parts]}
            if name not in _IN_BROWSER or _too_long(expr):
                expr = None
                self.structural |= set().union(*(symbols(p.expr) for p in parts))
        if any(p.v is UNSET for p in parts):
            return Const(UNSET, "computed", expr) if expr else NUMBER
        try:
            return Const(run(*(p.v for p in parts)), "computed", expr)
        except (NotKnownError, ArithmeticError, TypeError, ValueError):
            return Unknown("it can't be worked out")

    # ── Attributes, items, iteration ───────────────────────────────────

    def attribute(self, obj: Any, name: str, site: Site) -> Any:
        if isinstance(obj, Unknown):
            return obj
        if isinstance(obj, Obj):
            if name in obj.attrs:
                return obj.attrs[name]
            found = self.class_attribute(obj.cls, name, obj, site) if obj.cls else MISSING
            if found is not MISSING:
                return found
            if name == "__class__" and obj.cls:
                return obj.cls
            return obj.attrs if name == "__dict__" else Unknown(f"it has no {name}")
        if isinstance(obj, ClassVal):
            found = self.class_attribute(obj, name, None, site)
            if found is not MISSING:
                return found
            return Const(obj.name) if name in ("__name__", "__qualname__") else Unknown(f"{obj.name} has no {name}")
        if isinstance(obj, Super):
            return self.super_attribute(obj, name, site)
        if isinstance(obj, Package):
            value = self._from_package(obj, name)
            return Unknown(f"{name} isn't in {obj.folder}") if value is MISSING else value
        if isinstance(obj, Ext):
            if obj.name == "math" and name in ("pi", "e", "inf", "tau"):
                return Const(getattr(math, name))
            return Ext(f"{obj.name}.{name}")
        if isinstance(obj, Const) and obj.v is UNSET and isinstance(obj.expr, dict) and "sym" in obj.expr:
            return self.setting(f"{obj.expr['sym']}.{name}")
        if isinstance(obj, Partial) and name in ("func", "args", "keywords"):
            return {"func": obj.fn, "args": tuple(obj.args), "keywords": obj.kwargs}[name]
        if isinstance(obj, Const | list | tuple | dict):
            return Method(obj, name)
        if name == "__name__" and isinstance(obj, Func) and not isinstance(obj.node, ast.Lambda):
            return Const(obj.node.name)
        return Unknown(f"{name} isn't known")

    def setting(self, name: str) -> Const:
        """A setting the code reads and never gives a value to."""
        return Const(UNSET, "unknown", {"sym": name})

    def class_attribute(self, cls: ClassVal, name: str, me: Any, site: Site, after: ClassVal | None = None) -> Any:
        """Look a name up the class and its bases, bound to `me` when it's a method."""
        order = cls.order[cls.order.index(after) + 1 :] if after else cls.order
        for c in order:
            if not isinstance(c, ClassVal):
                continue
            if name not in c.attrs:
                statement = c.names.get(name)
                if statement is None:
                    continue
                c.attrs[name] = Unknown(f"{name} is defined through itself")
                self.statement(statement, Env(c.env.file, c.env, c.attrs, cls=c))
            value = c.attrs[name]
            if not isinstance(value, Func):
                return value
            value.cls = c
            marks = {ast.unparse(d).rpartition(".")[2] for d in getattr(value.node, "decorator_list", [])}
            if "staticmethod" in marks:
                return value
            if "classmethod" in marks:
                return Method(cls, name, value)
            if me is None:
                return value
            return (
                self.run(value, [me], {}, site) if marks & {"property", "cached_property"} else Method(me, name, value)
            )
        return MISSING

    def super_attribute(self, obj: Super, name: str, site: Site) -> Any:
        cls = obj.me if isinstance(obj.me, ClassVal) else obj.me.cls
        found = self.class_attribute(cls, name, obj.me, site, obj.after)
        return Method(obj, name) if found is MISSING else found

    def subscript(self, obj: Any, key: Any, site: Site) -> Any:
        if isinstance(obj, Builtin) or (isinstance(obj, Ext) and obj.name.startswith(("typing.", "collections."))):
            return obj  # Optional[int], list[int]
        if isinstance(obj, Ext):
            return Unknown(f"{obj.name} is outside the repo")
        if isinstance(obj, ClassVal):
            return self.attribute(obj, key.v, site) if known(key) and isinstance(key.v, str) else obj
        if (
            isinstance(obj, Const)
            and obj.v is UNSET
            and isinstance(obj.expr, dict)
            and "sym" in obj.expr
            and known(key)
        ):
            return self.setting(f"{obj.expr['sym']}.{key.v}")
        try:
            if isinstance(obj, list | tuple | dict):
                return obj[self._key(key)]
            if known(obj):
                return Const(obj.v[self._key(key)], "computed")
        except (NotKnownError, LookupError, TypeError):
            pass
        return obj if isinstance(obj, Unknown) else Unknown("which item isn't known")

    def items(self, value: Any, want: int | None = None) -> list[Any] | None:
        """What iterating gives, or None. `want` is how many an unpacking expects."""
        if isinstance(value, list | tuple):
            return list(value)
        if isinstance(value, dict):
            return [Const(k) for k in value]
        if isinstance(value, _Range):
            if not all(known(end) and isinstance(end.v, int) for end in (value.start, value.stop, value.step)):
                return None
            numbers = range(value.start.v, value.stop.v, value.step.v)
            if len(numbers) > MAX_ITEMS:
                raise TooBigError("a loop here runs thousands of times")
            return [Const(i, "computed") for i in numbers]
        if known(value) and isinstance(value.v, str):
            return [Const(c) for c in value.v]
        return None

    # ── Calls ──────────────────────────────────────────────────────────

    def _call(self, node: ast.Call, env: Env) -> Any:
        site = Site(node, env.file)
        if isinstance(node.func, ast.Name) and node.func.id == "super":
            scope: Env | None = env
            while scope is not None and scope.cls is None:
                scope = scope.up
            if scope is not None and scope.me is not None:
                return Super(scope.me, scope.cls)
        fn = self.eval(node.func, env)
        args = self._elements(node.args, env)
        kwargs: dict[str, Any] = {}
        for k in node.keywords:
            value = self.eval(k.value, env)
            if k.arg:
                kwargs[k.arg] = value
            elif isinstance(value, dict):
                kwargs.update(value)
            else:
                self.gap(site, f"passes settings that aren't known: `**{env.file.text(k.value, 60)}`")
        return self.call(fn, args, kwargs, site)

    def call(self, fn: Any, args: list[Any], kwargs: dict[str, Any], site: Site) -> Any:
        if isinstance(fn, Func):
            return self.run(fn, args, kwargs, site)
        if isinstance(fn, Method):
            if fn.fn is not None:
                return self.run(fn.fn, [fn.me, *args], kwargs, site)
            return self.call_method(fn.me, fn.name, args, kwargs, site)
        if isinstance(fn, ClassVal):
            return self.instantiate(fn, args, kwargs, site)
        if isinstance(fn, Partial):
            return self.call(fn.fn, [*fn.args, *args], {**fn.kwargs, **kwargs}, site)
        if isinstance(fn, Builtin):
            return self.builtin(fn.name, args, kwargs, site)
        if isinstance(fn, Ext):
            return self.external(fn.name, args, kwargs, site)
        if isinstance(fn, Obj) and fn.cls:
            method = self.class_attribute(fn.cls, "__call__", fn, site)
            if method is not MISSING:
                return self.call(method, args, kwargs, site)
        return Unknown(fn.why if isinstance(fn, Unknown) else "it isn't something that can be called")

    def run(self, fn: Func, args: list[Any], kwargs: dict[str, Any], site: Site) -> Any:
        self._depth += 1
        if self._depth > MAX_DEPTH:
            raise TooBigError("its functions call each other too deeply")
        env = Env(fn.env.file, fn.env, me=args[0] if fn.cls and args else None, cls=fn.cls)
        try:
            self.bind(fn, args, kwargs, env)
            if isinstance(fn.node, ast.Lambda):
                return self.eval(fn.node.body, env)
            if self.project.is_generator(fn.node):
                env.yields = []
            ended = self.block(fn.node.body, env)
            if env.yields is not None:
                return env.yields
            return ended.value if isinstance(ended, _Returned) else Const(None)
        finally:
            self._depth -= 1

    def bind(self, fn: Func, args: list[Any], kwargs: dict[str, Any], env: Env) -> None:
        spec, given, named = fn.node.args, list(args), dict(kwargs)
        positional = [*spec.posonlyargs, *spec.args]
        defaults = dict(zip([p.arg for p in positional][::-1], spec.defaults[::-1], strict=False))
        defaults |= {p.arg: d for p, d in zip(spec.kwonlyargs, spec.kw_defaults, strict=True) if d is not None}
        for p in positional:
            if given and given[0] is _REST:
                env.vars[p.arg] = named.pop(p.arg, _REST)
            elif given:
                env.vars[p.arg] = given.pop(0)
            else:
                env.vars[p.arg] = self._parameter(fn, p.arg, named, defaults)
        for p in spec.kwonlyargs:
            env.vars[p.arg] = self._parameter(fn, p.arg, named, defaults)
        if spec.vararg:
            env.vars[spec.vararg.arg] = tuple(given)
        if spec.kwarg:
            env.vars[spec.kwarg.arg] = named

    def _parameter(self, fn: Func, name: str, given: dict[str, Any], defaults: dict[str, ast.expr]) -> Any:
        if name in given:
            return given.pop(name)
        if name in defaults:
            return self.default(defaults[name], fn.env)
        return Unknown(f"{name} is never given a value")

    def default(self, node: ast.expr, env: Env) -> Any:
        value = self.eval(node, env)
        return replace(value, src="config", at=(env.file.path, node.lineno)) if isinstance(value, Const) else value

    # ── Classes ────────────────────────────────────────────────────────

    def make_class(self, node: ast.ClassDef, env: Env) -> ClassVal:
        bases = [b for b in (self.eval(b, env) for b in node.bases) if isinstance(b, ClassVal | Ext)]
        cls = ClassVal(node, env, [], bindings(node.body)[0])
        rows = [*(list(b.order) if isinstance(b, ClassVal) else self.external_bases(b) for b in bases), list(bases)]
        cls.order = [cls]
        while rows := [r for r in rows if r]:
            # Python's own order: a class comes before its bases, and bases stay in the order written.
            head = next((r[0] for r in rows if not any(r[0] in other[1:] for other in rows)), rows[0][0])
            cls.order.append(head)
            rows = [[c for c in r if c is not head and c != head] for r in rows]
        return cls

    def external_bases(self, base: Ext) -> list[Any]:
        return [base]

    def instantiate(self, cls: ClassVal, args: list[Any], kwargs: dict[str, Any], site: Site) -> Any:
        obj = Obj(cls)
        init = self.class_attribute(cls, "__init__", obj, site)
        if init is not MISSING:
            self.call(init, args, kwargs, site)
        else:
            self._fields(obj, cls.order, args, kwargs, site)
        return obj

    def _fields(self, obj: Obj, order: list[Any], args: list[Any], kwargs: dict[str, Any], site: Site) -> None:
        """A dataclass or NamedTuple: its annotated names, in order, are its arguments."""
        assert obj.cls
        given = list(args)
        for c in reversed(order):
            if not isinstance(c, ClassVal):
                continue
            for s in c.node.body:
                if not (isinstance(s, ast.AnnAssign) and isinstance(s.target, ast.Name)):
                    continue
                name, value = s.target.id, s.value
                if given:
                    obj.attrs[name] = given.pop(0)
                elif name in kwargs:
                    obj.attrs[name] = kwargs[name]
                elif isinstance(value, ast.Call) and ast.unparse(value.func).endswith("field"):
                    options = {k.arg: k.value for k in value.keywords}
                    if "default" in options:
                        obj.attrs[name] = self.default(options["default"], c.env)
                    elif "default_factory" in options:
                        obj.attrs[name] = self.call(self.eval(options["default_factory"], c.env), [], {}, site)
                elif value is not None:
                    obj.attrs[name] = self.default(value, c.env)
                else:
                    obj.attrs[name] = Unknown(f"{name} is never given a value")
        after = self.class_attribute(obj.cls, "__post_init__", obj, site)
        if after is not MISSING:
            self.call(after, [], {}, site)

    def is_instance(self, value: Any, kind: Any) -> bool | None:
        if isinstance(kind, tuple | list):
            found = [self.is_instance(value, k) for k in kind]
            return True if True in found else None if None in found else False
        if isinstance(value, Unknown) or isinstance(kind, Unknown) or (isinstance(value, Const) and value.v is UNSET):
            return None
        if isinstance(kind, ClassVal):
            return isinstance(value, Obj) and value.cls is not None and kind in value.cls.order
        name = kind.name.rpartition(".")[2] if isinstance(kind, Ext | Builtin) else ""
        if isinstance(value, Obj) and value.cls and isinstance(kind, Ext):
            return kind in value.cls.order
        plain = value.v if isinstance(value, Const) else value
        types: dict[str, Any] = {
            "int": int,
            "float": float,
            "str": str,
            "bool": bool,
            "list": list,
            "tuple": tuple,
            "dict": dict,
        }
        types |= {"Number": int | float, "OrderedDict": dict, "Mapping": dict}
        types |= dict.fromkeys(("Iterable", "Sequence", "Collection"), list | tuple | str | dict)
        return isinstance(plain, types[name]) if name in types else False

    # ── Built-in functions and methods ─────────────────────────────────

    def builtin(self, name: str, args: list[Any], kwargs: dict[str, Any], site: Site) -> Any:
        first: Any = args[0] if args else None
        match name:
            case "int" | "float" if isinstance(first, Const) and len(args) == 1:
                if name == "float" and first.expr is not None:
                    return first
                return self.arithmetic(name, [first], {"int": int, "float": float}[name])
            case "bool":
                holds = self.truth(first) if args else False
                return Unknown("it isn't known") if holds is None else Const(holds, "computed")
            case "str" | "repr" | "abs" | "round" | "divmod" | "pow" if args and all(
                isinstance(a, Const) for a in args
            ):
                if name == "pow":
                    return self.arithmetic("**", args[:2], lambda a, b: compute(ast.Pow, a, b))
                if name == "divmod":
                    return tuple(self.binary(op, args[0], args[1], site) for op in (ast.FloorDiv, ast.Mod))
                plain: dict[str, Callable[..., Any]] = {"str": str, "repr": repr, "abs": abs, "round": round}
                return self.arithmetic(name, args, plain[name])
            case "len":
                items = self.items(first)
                if items is None or any(i is _REST for i in items):
                    return Unknown("its length isn't known")
                return Const(len(items), "computed")
            case "range":
                ends = [*args, Const(1)] if len(args) == 2 else args if len(args) == 3 else [Const(0), *args, Const(1)]
                return _Range(*ends) if len(ends) == 3 else Unknown("this range isn't known")
            case "sum" if args and (items := self.items(first)) is not None:
                total = args[1] if len(args) > 1 else Const(0)
                for item in items:
                    total = self.binary(ast.Add, total, item, site)
                return total
            case "min" | "max":
                items = self.items(first) if len(args) == 1 else args
                if items and all(isinstance(i, Const) for i in items):
                    return self.arithmetic(name, items, {"min": min, "max": max}[name]) if len(items) > 1 else items[0]
            case "list" | "tuple" | "set" | "frozenset" | "sorted" | "reversed" | "iter":
                items = self.items(first) if args else []
                if items is None:
                    return Unknown("what it holds isn't known")
                if name == "sorted":
                    try:
                        if kwargs:
                            raise NotKnownError  # key= and reverse= aren't followed
                        return [Const(v) for v in sorted(map(raw, items))]
                    except (NotKnownError, TypeError):
                        return Unknown("the order isn't known")
                if name in ("set", "frozenset"):
                    return _unique(items)
                return tuple(items) if name == "tuple" else items[::-1] if name == "reversed" else items
            case "dict":
                return self._make_dict(args, kwargs)
            case "enumerate":
                items = self.items(first)
                start = args[1] if len(args) > 1 else kwargs.get("start", Const(0))
                if items is not None and known(start):
                    return [(Const(i, "computed"), item) for i, item in enumerate(items, start.v)]
            case "zip":
                columns = [self.items(a) for a in args]
                if all(c is not None for c in columns):
                    return list(zip(*(c for c in columns if c is not None), strict=False))
            case "map" | "filter" if len(args) >= 2:
                items = self.items(args[1])
                if items is not None:
                    keep_true = isinstance(first, Const) and first.v is None  # filter(None, ...)
                    results = [i if keep_true else self.call(first, [i], {}, site) for i in items]
                    if name == "map":
                        return results
                    keep = [self.truth(r) for r in results]
                    if None not in keep:
                        return [i for i, kept in zip(items, keep, strict=True) if kept]
            case "any" | "all":
                items = self.items(first)
                holds_all = [self.truth(i) for i in items] if items is not None else [None]
                if (name == "any") in holds_all:
                    return Const(name == "any", "computed")
                if None not in holds_all:
                    return Const(name == "all", "computed")
            case "next":
                items = self.items(first)
                return items[0] if items else Unknown("what comes next isn't known")
            case "isinstance" if len(args) == 2:
                is_one = self.is_instance(first, args[1])
                return Unknown("its type isn't known") if is_one is None else Const(is_one, "computed")
            case "issubclass" if len(args) == 2 and isinstance(first, ClassVal):
                return Const(args[1] in first.order, "computed")
            case "callable":
                return Const(isinstance(first, Func | Method | ClassVal | Ext | Builtin | Partial), "computed")
            case "hasattr" if len(args) == 2 and known(args[1]):
                has = self.has_attribute(first, args[1].v)
                return Unknown("whether it's there isn't known") if has is None else Const(has, "computed")
            case "getattr" if len(args) >= 2 and known(args[1]):
                if len(args) == 3 and self.has_attribute(first, args[1].v) is False:
                    return args[2]
                return self.attribute(first, args[1].v, site)
            case "setattr" if len(args) == 3:
                if known(args[1]):
                    self.set_attribute(first, args[1].v, args[2])
                elif not isinstance(first, Unknown):
                    self.gap(site, "sets an attribute whose name isn't known")
                return Const(None)
            case "type" if len(args) == 1:
                if isinstance(first, Obj) and first.cls:
                    return first.cls
                return Builtin(type(first.v).__name__) if known(first) else Unknown("its type isn't known")
            case "slice":
                return slice(*(args if len(args) > 1 else [Const(None), *args]))
            case "print":
                return Const(None)
        return Unknown(f"{name}() of something unknown")

    def _make_dict(self, args: list[Any], kwargs: dict[str, Any]) -> Any:
        """dict(...), or Unknown when part of it isn't known."""
        if not args or isinstance(args[0], dict):
            return {**(args[0] if args else {}), **kwargs}
        pairs = self.items(args[0])
        made: dict[Any, Any] = {}
        for pair in [None] if pairs is None else pairs:
            both = self.items(pair, 2)
            try:
                made[self._key(both[0] if both and len(both) == 2 else _REST)] = both[1] if both else None
            except (NotKnownError, TypeError):
                return Unknown("what it holds isn't known")
        return made | kwargs

    def has_attribute(self, obj: Any, name: str) -> bool | None:
        if isinstance(obj, Obj):
            if name in obj.attrs or (
                obj.cls and any(name in c.names for c in obj.cls.order if isinstance(c, ClassVal))
            ):
                return True
            outside = obj.cls and any(isinstance(c, Ext) and c.name != "object" for c in obj.cls.order)
            return None if outside else False
        return None

    def call_method(self, me: Any, name: str, args: list[Any], kwargs: dict[str, Any], site: Site) -> Any:
        if isinstance(me, Super):
            if name == "__init__" and (args or kwargs) and isinstance(me.me, Obj) and me.me.cls:
                order = me.me.cls.order  # super().__init__(...) of a dataclass; object's own takes nothing
                self._fields(me.me, order[order.index(me.after) + 1 :], args, kwargs, site)
            return Const(None)
        try:
            if isinstance(me, list):
                match name:
                    case "append":
                        me.append(args[0])
                        return Const(None)
                    case "extend":
                        me.extend(self._spread(args[0]))
                        _limited(me)
                        return Const(None)
                    case "insert":
                        me.insert(raw(args[0]), args[1])
                        return Const(None)
                    case "pop":
                        return me.pop(raw(args[0]) if args else -1)
                    case "reverse":
                        me.reverse()
                        return Const(None)
                    case "copy":
                        return list(me)
            if isinstance(me, list | tuple) and name in ("index", "count"):
                return Const(getattr([raw(i) for i in me], name)(raw(args[0])), "computed")
            if isinstance(me, dict):
                match name:
                    case "keys" | "values" | "items":
                        pairs = [(Const(k), v) for k, v in me.items()]
                        return pairs if name == "items" else [p[name == "values"] for p in pairs]
                    case "get" | "pop" | "setdefault":
                        key = self._key(args[0])
                        other = args[1] if len(args) > 1 else kwargs.get("default", Const(None))
                        if name == "setdefault":
                            return me.setdefault(key, other)
                        return me.pop(key, other) if name == "pop" else me.get(key, other)
                    case "update":
                        me.update(self._make_dict(args, kwargs))
                        return Const(None)
                    case "copy":
                        return dict(me)
            if known(me) and isinstance(me.v, str) and name in _STR_METHODS:
                plain = [raw(self.items(a) if name == "join" else a) for a in args]
                named = {k: raw(v) for k, v in kwargs.items()}
                if name == "format" and _WIDE.search(me.v):
                    raise NotKnownError
                result = getattr(me.v, name)(*plain, **named)
                if isinstance(result, str) and len(result) > MAX_ITEMS:
                    raise NotKnownError
                return [Const(r) for r in result] if isinstance(result, list) else Const(result, "computed")
        except (NotKnownError, LookupError, TypeError, ValueError, AttributeError):
            pass
        if isinstance(me, list | dict) and name in CHANGES:
            self.gap(
                site, f"changes a {type(me).__name__} in a way that isn't followed: `{site.file.text(site.node, 60)}`"
            )
        return Unknown(f".{name}() of something unknown")

    def external(self, name: str, args: list[Any], kwargs: dict[str, Any], site: Site) -> Any:
        """A call to something outside the repo. The few that shape models are worked out; the rest aren't known."""
        first = args[0] if args else None
        module, _, last = name.rpartition(".")
        if module == "math" and args and all(isinstance(a, Const) for a in args) and hasattr(math, last):
            return self.arithmetic(last, args, getattr(math, last))
        if module == "math" and last == "prod" and args and (items := self.items(first)):
            total: Any = Const(1)
            for item in items:
                total = self.binary(ast.Mult, total, item, site)
            return total
        match name:
            case "functools.partial":
                return Partial(first, args[1:], kwargs)
            case "functools.reduce" if len(args) >= 2 and (items := self.items(args[1])):
                value = args[2] if len(args) > 2 else items.pop(0)
                for item in items:
                    value = self.call(first, [value, item], {}, site)
                return value
            case "collections.OrderedDict":
                return self._make_dict(args, kwargs)
            case "copy.copy" | "copy.deepcopy":
                return self.copy(first, {})
            case "types.SimpleNamespace" | "argparse.Namespace":
                return Obj(None, dict(kwargs))
            case "typing.cast" if len(args) == 2:
                return args[1]
            case "itertools.chain":
                lists = [self.items(a) for a in args]
                if all(part is not None for part in lists):
                    return [i for part in lists if part is not None for i in part]
        operators = {"add": ast.Add, "sub": ast.Sub, "mul": ast.Mult, "floordiv": ast.FloorDiv, "truediv": ast.Div}
        if module == "operator" and last in operators and len(args) == 2:
            return self.binary(operators[last], args[0], args[1], site)
        return Unknown(f"{name} is outside the repo", outside=name)

    def copy(self, value: Any, seen: dict[int, Any]) -> Any:
        self._tick()
        if id(value) in seen:
            return seen[id(value)]
        if isinstance(value, list | tuple):
            return type(value)(self.copy(v, seen) for v in value)
        if isinstance(value, dict):
            return {k: self.copy(v, seen) for k, v in value.items()}
        if isinstance(value, Obj):
            made = replace(value)
            seen[id(value)] = made
            self.copy_parts(made, seen)
            return made
        return value

    def copy_parts(self, made: Obj, seen: dict[int, Any]) -> None:
        made.attrs = self.copy(made.attrs, seen)


@dataclass(slots=True, eq=False)
class _Range:
    start: Any
    stop: Any
    step: Any
