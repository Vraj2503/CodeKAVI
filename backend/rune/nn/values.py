"""What the interpreter computes with.

Lists, tuples and dicts are Python's own, holding these. Everything else a program can hold is one of the classes
below, and anything that can't be told from the code is `Unknown`, which says why.
"""

import ast
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from rune.nn.project import Env


class _Unset:
    def __repr__(self) -> str:
        return "?"


UNSET: Any = _Unset()
At = tuple[str, int]  # file, line


@dataclass(slots=True)
class Const:
    """A plain value. `v` is UNSET for a number that has a name or a formula but no value yet."""

    v: Any
    src: str = "code"
    expr: Any = None
    at: At | None = None


@dataclass(slots=True)
class Unknown:
    why: str
    candidates: list[Any] | None = None
    outside: str | None = None  # what gave it, when that's a call to something outside the repo


@dataclass(slots=True)
class Ext:
    """Something from outside the repo, by its full name: `torch.nn.Conv2d`."""

    name: str


@dataclass(slots=True)
class Builtin:
    name: str


@dataclass(slots=True, eq=False)
class Func:
    node: ast.FunctionDef | ast.AsyncFunctionDef | ast.Lambda
    env: "Env"
    cls: "ClassVal | None" = None


@dataclass(slots=True, eq=False)
class Method:
    """A function with its object: repo code (`fn`), or a built-in one by name."""

    me: Any
    name: str
    fn: Func | None = None


@dataclass(slots=True, eq=False)
class Partial:
    fn: Any
    args: list[Any]
    kwargs: dict[str, Any]


@dataclass(slots=True, eq=False)
class Super:
    me: Any
    after: "ClassVal"


@dataclass(slots=True, eq=False)
class ClassVal:
    node: ast.ClassDef
    env: "Env"
    order: list[Any]  # where attributes are looked up: this class, then its bases (ClassVal and Ext)
    names: dict[str, ast.stmt]  # what its body defines
    attrs: dict[str, Any] = field(default_factory=dict)  # class attributes, once worked out

    @property
    def name(self) -> str:
        return self.node.name


@dataclass(slots=True, eq=False)
class Obj:
    cls: ClassVal | None
    attrs: dict[str, Any] = field(default_factory=dict)


@dataclass(slots=True, frozen=True)
class Loop:
    """The loop a module was made in, so a stack of blocks can say its count is `config.n_layer`."""

    key: int
    count: int | None
    expr: Any


@dataclass(slots=True, eq=False)
class Module(Obj):
    """An nn.Module: a repo class, a torch layer (`op`), or both."""

    op: str | None = None
    args: dict[str, tuple[Any, str | None]] = field(default_factory=dict)  # value, source text
    kids: dict[str, "Module | Param | None"] = field(default_factory=dict)
    path: str | None = None
    code: tuple[str, int, int | None] | None = None
    call: str | None = None
    loop: Loop | None = None
    notes: list[str] = field(default_factory=list)
    flow: "Scope | None" = None


@dataclass(slots=True, eq=False)
class Param:
    """A tensor held by a module: its own nn.Parameter or buffer, or a layer's weight (`owner`, `name`)."""

    shape: list[Any] | None
    buffer: bool = False
    owner: Module | None = None
    name: str = ""
    path: str | None = None
    at: At | None = None

    @property
    def full(self) -> str:
        return f"{self.owner.path}.{self.name}" if self.owner else self.path or self.name


@dataclass(slots=True, eq=False)
class InitTensor:
    """A tensor made while the model is being built. Only its shape matters."""

    shape: list[Any] | None


@dataclass(slots=True, eq=False)
class Tensor:
    """A tensor flowing through forward: output `port` of the step `ref` names in `scope`."""

    scope: "Scope"
    ref: str
    port: int
    step: int  # the operation that made it, for finding skips
    outer: "Tensor | None" = None  # the caller's name for it, when it came in as an argument
    changed: bool = False  # by an operation in place, inside a part it was handed to

    @property
    def full(self) -> str:
        """Its name from anywhere in the model."""
        at = f"{self.scope.module.path}{self.ref}" if self.ref.startswith("@") else self.ref
        return f"{at}:{self.port}" if self.port else at


@dataclass(slots=True, eq=False)
class Tensors:
    """What split and unbind return, when how many isn't known until it's unpacked."""

    of: Tensor


@dataclass(slots=True, eq=False)
class Sizes:
    """x.shape, or a slice of it."""

    of: Tensor
    start: int = 0
    stop: int | None = None


@dataclass(slots=True, eq=False)
class Scope:
    """One forward call: its edges in order, and the operations written directly in it."""

    module: Module
    edges: list[dict[str, Any]] = field(default_factory=list)
    ops: list[dict[str, Any]] = field(default_factory=list)
    used: dict[str, int] = field(default_factory=dict)  # how often each name has been called


TENSORS = (Tensor, Param)


def known(value: Any) -> bool:
    return isinstance(value, Const) and value.v is not UNSET


class NotKnownError(Exception):
    pass


def raw(value: Any) -> Any:
    """The plain Python value, or NotKnownError."""
    if isinstance(value, Const):
        if value.v is UNSET:
            raise NotKnownError
        return value.v
    if isinstance(value, list | tuple):
        return type(value)(raw(v) for v in value)
    if isinstance(value, dict):
        return {k: raw(v) for k, v in value.items()}
    raise NotKnownError


def symbols(expr: Any) -> set[str]:
    """The settings an expression depends on."""
    if isinstance(expr, dict):
        return {expr["sym"]} if "sym" in expr else set().union(*map(symbols, expr.get("args", [])), set())
    if isinstance(expr, list):
        return set().union(*map(symbols, expr), set())
    return set()
