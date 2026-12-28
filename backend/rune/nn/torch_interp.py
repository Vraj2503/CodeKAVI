"""What torch means to the interpreter: layers, parameters, and tensors followed through forward.

Building the model gives a tree of modules, as `named_modules()` would. Calling it with stand-in tensors then
records every operation, and what feeds it, as `torch.export` would.
"""

import ast
import json
import sys
from collections import deque
from collections.abc import Callable
from dataclasses import replace
from pathlib import Path
from typing import Any

from rune.nn.interp import CHANGES, MISSING, NUMBER, Interp, RaisedError, Site, TooBigError, Where
from rune.nn.project import Env, Project
from rune.nn.values import (
    TENSORS,
    UNSET,
    Builtin,
    ClassVal,
    Const,
    Ext,
    Func,
    InitTensor,
    Method,
    Module,
    NotKnownError,
    Obj,
    Param,
    Scope,
    Sizes,
    Super,
    Tensor,
    Tensors,
    Unknown,
    known,
)

MAX_MODULES = 5000

# Written by bench/pytorch_answers.py from PyTorch itself: every layer's arguments, and those of its functions.
_CATALOG = json.loads((Path(__file__).parent / "torch_catalog.json").read_text(encoding="utf-8"))
LAYERS: dict[str, dict[str, Any]] = _CATALOG["layers"]
METHODS = frozenset(_CATALOG["methods"])  # what every module, or a container, can be asked to do
FUNCTIONS: dict[str, list[list[Any]]] = _CATALOG["functions"] | {
    # tensor methods with no function of the same name
    "view": [["input"], ["shape"]],
    "expand": [["input"], ["size"]],
    "expand_as": [["input"], ["other"]],
    "view_as": [["input"], ["other"]],
    "repeat": [["input"], ["repeats"]],
    # makers PyTorch gives no signature for
    "arange": [["start"], ["end"], ["step"]],
    "full": [["size"], ["fill_value"]],
    **{name: [["size"]] for name in ("zeros", "ones", "empty", "rand", "randn")},
}

CONTAINERS = {"Sequential", "ModuleList", "ModuleDict", "ParameterList", "ParameterDict"}
_GROUPS = {
    "conv": "conv", "pooling": "pool", "batchnorm": "norm", "instancenorm": "norm", "normalization": "norm",
    "activation": "act", "linear": "dense", "sparse": "embedding", "rnn": "recurrent", "dropout": "dropout",
    "container": "container", "transformer": "attention", "flatten": "reshape", "fold": "reshape",
    "pixelshuffle": "reshape", "upsampling": "reshape", "padding": "reshape", "channelshuffle": "reshape",
}  # fmt: skip
_RESHAPE = {
    "view", "reshape", "permute", "transpose", "movedim", "squeeze", "unsqueeze", "split", "chunk", "unbind",
    "select", "slice", "index", "expand", "expand_as", "view_as", "repeat", "repeat_interleave", "tile", "roll",
    "flip", "pad", "unfold", "fold", "interpolate", "gather", "index_select",
}  # fmt: skip
_MERGE = {"add", "sub", "mul", "div", "matmul", "bmm", "mm", "cat", "stack", "einsum"}
_SAME = {
    "concat": "cat", "concatenate": "cat", "multiply": "mul", "subtract": "sub", "divide": "div",
    "true_divide": "div", "swapaxes": "transpose", "swapdims": "transpose", "moveaxis": "movedim", "absolute": "abs",
}  # fmt: skip
_OPERATORS: dict[type, str] = {
    ast.Add: "add", ast.Sub: "sub", ast.Mult: "mul", ast.Div: "div", ast.MatMult: "matmul", ast.Pow: "pow",
    ast.FloorDiv: "floor_divide", ast.Mod: "remainder", ast.BitAnd: "bitwise_and", ast.BitOr: "bitwise_or",
    ast.Eq: "eq", ast.NotEq: "ne", ast.Lt: "lt", ast.LtE: "le", ast.Gt: "gt", ast.GtE: "ge",
    ast.USub: "neg", ast.Invert: "bitwise_not",
}  # fmt: skip
_PACKED = {"view", "reshape", "permute", "expand", "repeat", "tile", "flip"}  # t.view(2, 3) is t.view([2, 3])
# Casts and copies: the tensor itself, as far as the model's shape goes.
_HANDS_ON = {
    "contiguous", "to", "float", "double", "half", "bfloat16", "bool", "int", "long", "type", "type_as", "cuda",
    "cpu", "clone", "detach", "detach_", "requires_grad_", "data",
}  # fmt: skip
_READS = {"dim", "ndimension", "numel", "nelement", "item", "tolist", "backward", "get_device", "is_floating_point"}
_PLAIN = ("int", "float", "bool", "str")
_MAKES = {
    "zeros", "ones", "empty", "rand", "randn", "full", "arange", "linspace", "eye", "tensor", "as_tensor",
    "zeros_like", "ones_like", "empty_like", "rand_like", "randn_like", "full_like", "randint", "randperm",
    "normal",
}  # fmt: skip
_PAIRS = {"max", "min", "topk", "sort", "median", "mode", "kthvalue", "cummax", "cummin"}  # (values, indices)
_WEIGHTS = ("weight", "bias")


def _plain(name: str) -> str:
    return name.replace("_", "").lower()


_LAYER_OF = {_plain(name): name for name in LAYERS}
_FUNCTION_OF = {_plain(name): name for name in FUNCTIONS}


def layer_name(name: str) -> str | None:
    """The torch.nn layer a full name means."""
    module, _, last = name.rpartition(".")
    return last if module.startswith("torch.nn") and last in LAYERS else None


def category(op: str, inputs: int = 1) -> str:
    """What kind of step a layer or function is."""
    if op in ("MultiheadAttention", "scaled_dot_product_attention"):
        return "attention"
    layer = LAYERS.get(_LAYER_OF.get(_plain(op), ""))
    if layer:
        return _GROUPS.get(layer["group"], "math")
    if op in _MERGE and inputs > 1:
        return "merge"
    if op in _RESHAPE:
        return "reshape"
    if op in _MAKES:
        return "source"
    if op.startswith("batch_norm") or op.startswith("instance_norm"):
        return "norm"
    return "math" if op in FUNCTIONS or op in _OPERATORS.values() else "unknown"


def _elsewhere(name: str) -> bool:
    """Whether something outside the repo comes from neither Python nor torch."""
    return name.partition(".")[0] not in ("torch", *sys.stdlib_module_names)


def _outside_bases(cls: ClassVal) -> list[str]:
    return [c.name for c in cls.order if isinstance(c, Ext) and _elsewhere(c.name)]


def is_module(cls: ClassVal) -> bool:
    return Ext("torch.nn.Module") in cls.order


def _has_unknown(value: Any) -> bool:
    parts = value.values() if isinstance(value, dict) else value if isinstance(value, list | tuple) else ()
    return isinstance(value, Unknown) or any(_has_unknown(p) for p in parts)


class TorchInterp(Interp):
    def __init__(self, project: Project, other_way: frozenset[Where] = frozenset()):
        super().__init__(project, other_way)
        self.settings: dict[str, Const] = {}  # the model's own arguments, by the name formulas use
        self.entry: Func | None = None  # the function whose arguments are settings too
        self._scopes: list[Scope] = []
        self._steps_into: list[list[int]] = []  # for each operation, the ones that feed it
        self._building: list[Module] = []
        self._root_init: Func | None = None
        self._made = 0

    # ── Building the model ─────────────────────────────────────────────

    def external_bases(self, base: Ext) -> list[Any]:
        if base.name.endswith((".Module", "LightningModule")) and not base.name.startswith("torch.nn.Module."):
            return [Ext("torch.nn.Module")] if base.name.startswith("torch.") else [base, Ext("torch.nn.Module")]
        return [base, Ext("torch.nn.Module")] if layer_name(base.name) else [base]

    def _module(self, site: Site, **parts: Any) -> Module:
        self._made += 1
        if self._made > MAX_MODULES:
            raise TooBigError("this model has thousands of parts")
        loop = self.loops[-1] if self.loops else None
        return Module(cls=parts.pop("cls", None), call=site.text, loop=loop, **parts)

    def instantiate(self, cls: ClassVal, args: list[Any], kwargs: dict[str, Any], site: Site) -> Any:
        if not is_module(cls):
            return super().instantiate(cls, args, kwargs, site)
        path, line = cls.env.file.path, cls.node.lineno
        m = self._module(site, cls=cls, code=(path, line, cls.node.end_lineno))
        for base in _outside_bases(cls):
            if not base.endswith(("LightningModule", "Mixin")):  # these bring training code, not layers
                m.notes.append(f"It extends {base}, from outside the repo, which may add layers of its own.")
        init = self.class_attribute(cls, "__init__", m, site)
        if not self._building and isinstance(init, Method):
            self._root_init = init.fn
        self._building.append(m)
        try:
            if init is MISSING:
                self._base_init(m, cls.order, args, kwargs, site)
            else:
                self.call(init, args, kwargs, site)
        finally:
            self._building.pop()
        return m

    def bind(self, fn: Func, args: list[Any], kwargs: dict[str, Any], env: Env) -> None:
        super().bind(fn, args, kwargs, env)
        if fn is self._root_init or fn is self.entry:
            own = list(env.vars)[1:] if fn is self._root_init else list(env.vars)
            self._root_init = None
            for name in own:
                value = env.vars[name]
                whole = isinstance(value, Obj | dict)  # config.n_layer reads better than arg.config.n_layer
                env.vars[name] = self._settle(name if whole else f"arg.{name}", value)

    def _settle(self, name: str, value: Any) -> Any:
        """Name a model's arguments, so what's worked out from them can be worked out again with other values."""
        if isinstance(value, Const) and isinstance(value.v, int | float) and value.expr is None:
            if name in self.settings:
                return value  # another part has an argument of this name
            self.settings[name] = value
            return replace(value, expr={"sym": name})
        if isinstance(value, Unknown):
            self.settings.setdefault(name, Const(UNSET, "unknown"))
            return self.setting(name)
        if isinstance(value, list | tuple):
            return type(value)(self._settle(f"{name}[{i}]", v) for i, v in enumerate(value))
        if isinstance(value, dict):
            return {k: self._settle(f"{name}.{k}", v) for k, v in value.items()}
        if isinstance(value, Obj) and not isinstance(value, Module):
            value.attrs = {k: self._settle(f"{name}.{k}", v) for k, v in value.attrs.items()}
        return value

    def setting(self, name: str) -> Const:
        self.settings.setdefault(name, Const(UNSET, "unknown"))
        return super().setting(name)

    def _base_init(self, m: Module, mro: list[Any], args: list[Any], kwargs: dict[str, Any], site: Site) -> None:
        """The __init__ of the torch layer a class extends."""
        layer = next((name for c in mro if isinstance(c, Ext) and (name := layer_name(c.name))), None)
        if layer:
            self._fill(m, layer, args, kwargs, site)

    def _fill(self, m: Module, layer: str, args: list[Any], kwargs: dict[str, Any], site: Site) -> None:
        m.op = layer
        if layer not in CONTAINERS:
            m.args = self._arguments(LAYERS[layer]["args"], args, kwargs, site)
            return
        args = args or list(kwargs.values())  # nn.ModuleList(modules=[...])
        first = args[0] if args else None
        if layer == "Sequential" and not (len(args) == 1 and isinstance(first, dict)):
            parts: Any = args
        elif layer.endswith("Dict"):
            parts = self._make_dict(args, {})
        else:
            parts = first if isinstance(first, dict) else self.items(first) if args else []
        if parts is None or isinstance(parts, Unknown):
            m.notes.append("What it holds isn't known.")
            return
        for name, part in parts.items() if isinstance(parts, dict) else enumerate(parts):
            m.kids[str(name)] = self._part(part, site)

    def _part(self, part: Any, site: Site) -> Module | Param:
        """What a container holds. Something unknown still takes its place, marked as unknown."""
        if isinstance(part, Module | Param):
            return part
        why = part.why if isinstance(part, Unknown) else "it isn't a layer"
        return self._module(site, op="unknown", notes=[f"This layer couldn't be read: {why}."])

    def _arguments(
        self, spec: list[list[Any]], args: list[Any], kwargs: dict[str, Any], site: Site
    ) -> dict[str, tuple[Any, str | None]]:
        """Arguments under the names PyTorch gives them, with its defaults for those left out."""
        named: dict[str, tuple[Any, str | None]] = {}
        for i, p in enumerate(spec):
            name = p[0]
            if i < len(args):
                named[name] = (args[i], site.argument(i))
            elif name in kwargs:
                named[name] = (kwargs[name], site.argument(name))
            elif len(p) > 1:
                value = p[1]
                named[name] = (
                    [Const(v, "default") for v in value] if isinstance(value, list) else Const(value, "default"),
                    None,
                )
            else:
                named[name] = (Unknown(f"{name} isn't given"), None)
        return named

    def set_attribute(self, obj: Any, name: str, value: Any) -> None:
        if not isinstance(obj, Module):
            super().set_attribute(obj, name, value)
        elif isinstance(value, Module | Param):
            obj.attrs.pop(name, None)
            obj.kids[name] = value
        elif name in obj.kids and isinstance(value, Const) and value.v is None:
            obj.kids[name] = None
        else:
            obj.attrs[name] = value
            made_by = value.outside if isinstance(value, Unknown) else None
            if made_by and _elsewhere(made_by) and any(part[:1].isupper() for part in made_by.split(".")):
                obj.notes.append(f"{name} is a {made_by}, from outside the repo, which may have weights of its own.")

    def set_item(self, obj: Any, key: Any, value: Any, site: Site) -> None:
        if isinstance(obj, TENSORS) and self._scopes:
            self.gap(site, "writes into a tensor, which isn't followed")
        elif isinstance(obj, Module):
            try:
                at = self._key(key)
                obj.kids[at if isinstance(at, str) else list(obj.kids)[at]] = self._part(value, site)
            except (NotKnownError, LookupError, TypeError):
                self.gap(site, "replaces a layer, and which one isn't known")
        else:
            super().set_item(obj, key, value, site)

    def delete_attribute(self, obj: Any, name: str) -> None:
        super().delete_attribute(obj, name)
        if isinstance(obj, Module):
            obj.kids.pop(name, None)

    def copy(self, value: Any, seen: dict[int, Any]) -> Any:
        if isinstance(value, Param) and id(value) not in seen:
            seen[id(value)] = Param(value.shape, value.buffer, name=value.name, at=value.at)
        return super().copy(value, seen)

    def copy_parts(self, made: Obj, seen: dict[int, Any]) -> None:
        super().copy_parts(made, seen)
        if isinstance(made, Module):
            made.kids = self.copy(made.kids, seen)
            made.loop = self.loops[-1] if self.loops else None

    # ── Reading modules and tensors ────────────────────────────────────

    def attribute(self, obj: Any, name: str, site: Site) -> Any:
        if isinstance(obj, Module):
            return self._module_attribute(obj, name, site)
        if isinstance(obj, TENSORS):
            if name == "shape":
                if isinstance(obj, Tensor):
                    return Sizes(obj)
                return tuple(obj.shape) if obj.shape is not None else Unknown("this parameter's shape isn't known")
            if name in ("T", "mT"):
                return self.op("transpose", [obj, Const(-2), Const(-1)], {}, site)
            if name in ("device", "dtype", "requires_grad", "grad", "ndim", "layout"):
                return NUMBER
            if name == "is_cuda":
                return Const(False, "default")
            return obj if name == "data" else Method(obj, name)
        if isinstance(obj, InitTensor | Sizes | Tensors):
            return (
                Method(obj, name)
                if name != "shape"
                else getattr(obj, "shape", None) or Unknown("its shape isn't known")
            )
        return super().attribute(obj, name, site)

    def _module_attribute(self, m: Module, name: str, site: Site) -> Any:
        if name in m.attrs:
            return m.attrs[name]
        if name in m.kids:
            kid = m.kids[name]
            return Const(None) if kid is None else kid
        if m.cls:
            found = self.class_attribute(m.cls, name, m, site)
            if found is not MISSING:
                return found
        if name in m.args:
            value = m.args[name][0]
            if name != "bias" or not isinstance(value, Const):
                return value
            if value.v is False:
                return Const(None)
        if name in _WEIGHTS and m.op and m.op not in CONTAINERS:
            m.attrs[name] = Param(None, owner=m, name=name)
            return m.attrs[name]
        if name == "training":
            return Const(False, "default")
        if name == "__class__":
            return m.cls or Unknown("its class isn't known")
        return Method(m, name) if name in METHODS else Unknown(f"nothing here gives it {name}")

    def has_attribute(self, obj: Any, name: str) -> bool | None:
        if isinstance(obj, Module):
            own = name in obj.attrs or name in obj.kids or name in obj.args or name == "training" or name in METHODS
            if own or (obj.cls and any(name in c.names for c in obj.cls.order if isinstance(c, ClassVal))):
                return True
            # what a torch layer has besides its arguments, or what a class outside the repo adds, isn't known
            return None if obj.op or (obj.cls and _outside_bases(obj.cls)) else False
        if isinstance(obj, Ext) and obj.name in ("torch", "torch.nn.functional", "torch.nn"):
            return True if name in FUNCTIONS or name in LAYERS or name in _MAKES else None
        return super().has_attribute(obj, name)

    def is_instance(self, value: Any, kind: Any) -> bool | None:
        if isinstance(kind, Ext) and isinstance(value, Module | Tensor | Param | InitTensor):
            if isinstance(value, Module):
                if kind.name == "torch.nn.Module":
                    return True
                layer = layer_name(kind.name)
                return value.op == layer if layer else None
            tensor = kind.name in ("torch.Tensor", "torch.FloatTensor", "torch.LongTensor")
            return tensor or (isinstance(value, Param) and kind.name.endswith(".Parameter") and not value.buffer)
        return super().is_instance(value, kind)

    def truth(self, value: Any) -> bool | None:
        if isinstance(value, Ext) and (layer_name(value.name) or value.name.rpartition(".")[2] in FUNCTIONS):
            return True  # a layer class or a function, as in `norm or nn.LayerNorm`
        if isinstance(value, Module) and value.op in CONTAINERS and not value.cls:
            return bool(value.kids)  # an empty nn.Sequential counts as false
        return super().truth(value)

    def items(self, value: Any, want: int | None = None) -> list[Any] | None:
        if isinstance(value, Module) and value.op in CONTAINERS:
            return [Const(k) for k in value.kids] if value.op.endswith("Dict") else list(value.kids.values())
        if isinstance(value, Tensors):
            return None if want is None else [replace(value.of, port=i) for i in range(want)]
        if isinstance(value, Tensor) and want is not None and self._scopes:
            made = self.op("unbind", [value, Const(0)], {}, None)
            return self.items(made, want)
        if isinstance(value, Sizes):
            if want is None and value.stop is not None and value.start >= 0 and value.stop >= 0:
                want = value.stop - value.start
            return None if want is None else [self._size(value.of, value.start + i) for i in range(want)]
        return super().items(value, want)

    @staticmethod
    def _size(t: Tensor, axis: int) -> Const:
        """One size of a tensor. The browser works it out."""
        return Const(UNSET, "computed", {"dim": [t.full, axis]})

    def rest_of(self, value: Any) -> Any:
        return value if isinstance(value, Sizes) else super().rest_of(value)

    def subscript(self, obj: Any, key: Any, site: Site) -> Any:
        if isinstance(obj, Module):
            kids = list(obj.kids.values())
            if isinstance(key, slice):
                part = super().subscript(kids, key, site)
                if isinstance(part, list):
                    return Module(None, op=obj.op, kids={str(i): kid for i, kid in enumerate(part)})
            elif known(key):
                return obj.kids.get(key.v) if isinstance(key.v, str) else super().subscript(kids, key, site)
            return Unknown("which layer isn't known")
        if isinstance(obj, TENSORS):
            return self._index(obj, key, site)
        if isinstance(obj, Tensors) and known(key):
            return replace(obj.of, port=key.v)
        if isinstance(obj, Sizes):
            if isinstance(key, slice):
                start, stop = key.start, key.stop
                if all(isinstance(k, Const) and k.v is not UNSET for k in (start, stop)) and obj.stop is None:
                    first = start.v or 0
                    return Sizes(obj.of, obj.start + first if first >= 0 else first, stop.v)
            elif known(key):
                return self._size(obj.of, key.v if key.v < 0 else obj.start + key.v)
            return Unknown("which size isn't known")
        return super().subscript(obj, key, site)

    # ── Steps of forward ───────────────────────────────────────────────

    def op(self, name: str, args: list[Any], kwargs: dict[str, Any], site: Site | None, method: bool = False) -> Any:
        """A function on tensors: recorded as a step, with what feeds it."""
        in_place = name.endswith("_")
        name = name.rstrip("_") or name
        name = _SAME.get(name, name)
        if name in _PACKED and len(args) > 1 and not isinstance(args[1], list | tuple):
            args = [args[0], list(args[1:])]
        spec = [p[0] for p in FUNCTIONS.get(name, [])]
        named: dict[str, tuple[Any, str | None]] = {}
        for i, value in enumerate(args):
            text = site.argument(i - method) if site and i >= method else None
            named[spec[i] if i < len(spec) else f"arg{i}"] = (value, text)
        for key, value in kwargs.items():
            if key not in ("device", "dtype", "out"):
                named[key] = (value, site.argument(key) if site else None)
        settings = {p[0] for p in FUNCTIONS.get(name, []) if len(p) > 1 and p[1] is not None}
        for key, (value, _) in named.items():
            if key not in settings and _has_unknown(value):  # it could be a tensor, and so a link
                self._lost(self._scopes[-1].module, f"What {name}() is given isn't known")
        inputs = self._tensors([v for v, _ in named.values()])
        rest = {k: v for k, v in named.items() if not self._tensors(v[0])}
        made = self._step(name, inputs, rest, site)
        if in_place or self._is_in_place(rest):
            return self._overwrite(inputs, made)
        count = rest.get("chunks") or rest.get("split_size_or_sections")
        if name in ("chunk", "split") and count:
            parts = count[0]
            if isinstance(parts, list | tuple):
                return tuple(replace(made, port=i) for i in range(len(parts)))
            if name == "chunk" and known(parts):
                return tuple(replace(made, port=i) for i in range(parts.v))
        if name in ("split", "unbind", "chunk"):
            return Tensors(made)
        if name in _PAIRS and ("dim" in rest or name not in ("max", "min", "median")):
            return made, replace(made, port=1)
        return made

    def _step(self, name: str, inputs: list[Any], args: dict[str, tuple[Any, str | None]], site: Site | None) -> Tensor:
        scope = self._scopes[-1]
        while True:
            scope.used[name] = scope.used.get(name, 0) + 1
            local = f"{name}_{scope.used[name]}"
            if local not in scope.module.kids:
                break
        path = f"{scope.module.path}.{local}" if scope.module.path else local
        scope.ops.append({"id": path, "op": name, "args": args, "inputs": len(inputs), "at": site.at if site else None})
        return self._connect(path, inputs, name == "add")

    def _connect(self, node: str, inputs: list[Any], adds: bool = False) -> Tensor:
        """Record what feeds a step, and return what it gives."""
        scope = self._scopes[-1]
        tensors = [t for t in inputs if isinstance(t, Tensor)]
        skip = self._skip(*tensors) if adds and len(tensors) == len(inputs) == 2 else None
        for port, t in enumerate(inputs):
            self._link(scope, t, {"dst": node, "dst_port": port} | ({"residual": True} if t is skip else {}))
        self._steps_into.append([t.step for t in tensors])
        return Tensor(scope, node, 0, len(self._steps_into) - 1)

    def _link(self, scope: Scope, t: Any, to: dict[str, Any]) -> None:
        if not isinstance(t, Tensor):
            scope.edges.append({"src": t.full} | to)
            return
        if t.changed:
            self._lost(scope.module, "It reuses a tensor that a part it runs changed in place")
        if t.scope is scope:
            scope.edges.append({"src": t.ref, "src_port": t.port} | to)
        else:
            self._lost(scope.module, "It uses a tensor that didn't reach it through its inputs")

    @staticmethod
    def _is_in_place(args: dict[str, tuple[Any, str | None]]) -> bool:
        flag = args.get("inplace", (None, None))[0]
        return known(flag) and flag.v is True

    @staticmethod
    def _overwrite(inputs: list[Any], made: Tensor) -> Tensor:
        """An operation in place: from here on, every name for the tensor means its result."""
        t = inputs[0] if inputs else None
        if not isinstance(t, Tensor):
            return made
        outer = t.outer
        while outer:  # the caller's tensor changed too, in a way its own steps don't show
            outer.changed, outer = True, outer.outer
        t.scope, t.ref, t.port, t.step = made.scope, made.ref, made.port, made.step
        return t

    def _skip(self, a: Tensor, b: Tensor) -> Tensor | None:
        """Of an add's two inputs, the one that skipped ahead: both come from one tensor, and it took fewer steps."""

        def back(start: int) -> dict[int, int]:
            seen, queue = {start: 0}, deque([start])
            while queue:
                at = queue.popleft()
                for before in self._steps_into[at]:
                    if before not in seen:
                        seen[before] = seen[at] + 1
                        queue.append(before)
            return seen

        left, right = back(a.step), back(b.step)
        shared = left.keys() & right.keys()
        if not shared:
            return None
        fork = min(shared, key=lambda s: left[s] + right[s])
        return None if left[fork] == right[fork] else a if left[fork] < right[fork] else b

    def _tensors(self, value: Any) -> list[Any]:
        if isinstance(value, TENSORS):
            return [value]
        if isinstance(value, Tensors) and self._scopes:
            self._lost(self._scopes[-1].module, "It uses the pieces of a tensor without saying how many there are")
        parts = value.values() if isinstance(value, dict) else value if isinstance(value, list | tuple) else []
        return [t for p in parts for t in self._tensors(p)]

    @staticmethod
    def _lost(m: Module, what: str) -> None:
        note = f"{what}, so its links may be incomplete."
        if note not in m.notes:
            m.notes.append(note)

    def _index(self, t: Any, key: Any, site: Site) -> Any:
        """x[:, 0, 1:3, None] as the separate steps PyTorch takes."""
        if not self._scopes:
            return Unknown("a tensor indexed while the model is built isn't followed")
        parts = list(key) if isinstance(key, tuple) else [key]
        args: dict[str, tuple[Any, str | None]]
        out, axis = t, 0
        picked: list[Any] = []
        picked_axis = 0
        for i, part in enumerate(parts):
            if isinstance(part, Const) and part.v is ...:
                axis = -sum(not (isinstance(p, Const) and p.v is None) for p in parts[i + 1 :])
            elif isinstance(part, slice):
                bounds = {"start": part.start, "end": part.stop, "step": part.step}
                given = {k: v for k, v in bounds.items() if not (isinstance(v, Const) and v.v is None)}
                if given:
                    args = {"dim": (Const(axis, "computed"), None), **{k: (v, None) for k, v in given.items()}}
                    out = self._step("slice", [out], args, site)
                axis += 1
            elif isinstance(part, Const) and part.v is None:
                out = self._step("unsqueeze", [out], {"dim": (Const(axis, "computed"), None)}, site)
                axis += axis >= 0
            elif isinstance(part, Const) and not isinstance(part.v, bool):
                out = self._step("select", [out], {"dim": (Const(axis, "computed"), None), "index": (part, None)}, site)
                axis += axis < 0
            else:
                picked.append(part)
                picked_axis = axis if len(picked) == 1 else picked_axis
                axis += 1
        if picked:
            if _has_unknown(picked):
                self._lost(self._scopes[-1].module, "Which items of a tensor it takes isn't known")
            size = len(picked[0]) if isinstance(picked[0], list) else None
            args = {"dim": (Const(picked_axis, "computed"), None)}
            if size is not None and len(picked) == 1:
                args["count"] = (Const(size, "computed"), None)
                args["index"] = (picked[0], None)
            out = self._step("index", [out, *self._tensors(picked)], args, site)
        return out

    def binary(self, op: type, a: Any, b: Any, site: Site) -> Any:
        if isinstance(a, TENSORS) or isinstance(b, TENSORS):
            if self._scopes:
                # 1 - x is written x-first, as PyTorch records it
                return self.op(_OPERATORS.get(op, "math"), [a, b] if isinstance(a, TENSORS) else [b, a], {}, None)
            return InitTensor(next(t.shape for t in (a, b) if isinstance(t, Param)))
        if isinstance(a, InitTensor) or isinstance(b, InitTensor):
            made = [t for t in (a, b) if isinstance(t, InitTensor)]
            return made[0] if len(made) == 1 else InitTensor(None)
        if op is ast.Add and (isinstance(a, Sizes) or isinstance(b, Sizes)):
            return tuple(p for side in (a, b) for p in ([side] if isinstance(side, Sizes) else self.items(side) or []))
        return super().binary(op, a, b, site)

    def in_place(self, op: type, a: Any, b: Any, site: Site) -> Any:
        made = super().in_place(op, a, b, site)
        return self._overwrite([a], made) if isinstance(made, Tensor) else made

    def unary(self, op: type, a: Any, site: Site) -> Any:
        if isinstance(a, TENSORS) and self._scopes and op in _OPERATORS:
            return self.op(_OPERATORS[op], [a], {}, None)
        return super().unary(op, a, site)

    def compare(self, op: type, a: Any, b: Any, site: Site) -> Any:
        if self._scopes and op in _OPERATORS and (isinstance(a, TENSORS) or isinstance(b, TENSORS)):
            return self.op(_OPERATORS[op], [a, b], {}, None)
        return super().compare(op, a, b, site)

    # ── Calls ──────────────────────────────────────────────────────────

    def call(self, fn: Any, args: list[Any], kwargs: dict[str, Any], site: Site) -> Any:
        if isinstance(fn, Module):
            return self.call_module(fn, args, kwargs, site)
        result = super().call(fn, args, kwargs, site)
        # repo code, or a method whose answer is that it isn't followed
        if not isinstance(result, Unknown) or isinstance(fn, Func | ClassVal | Method):
            return result
        name = ast.unparse(site.node.func).rpartition(".")[2] if isinstance(site.node, ast.Call) else "call"
        if not isinstance(fn, Builtin) and any(isinstance(a, Module) for a in [*args, *kwargs.values()]):
            self.gap(site, f"hands a part of the model to {name}(), which isn't followed")
        if self._scopes and (inputs := self._tensors([args, kwargs])):
            # it takes tensors, so it's a step, even if it's one this reader doesn't know
            return self._step(name, inputs, {}, site)
        return result

    def external(self, name: str, args: list[Any], kwargs: dict[str, Any], site: Site) -> Any:
        if not name.startswith("torch."):
            return super().external(name, args, kwargs, site)
        module, _, last = name.rpartition(".")
        layer = layer_name(name)
        if layer:
            m = self._module(site, code=(*site.at, getattr(site.node, "end_lineno", None)))
            self._fill(m, layer, args, kwargs, site)
            return m
        if last in ("Parameter", "Buffer") and module.startswith("torch.nn"):
            data = args[0] if args else kwargs.get("data")
            return Param(getattr(data, "shape", None), last == "Buffer", at=site.at)
        if last == "Module" and module == "torch.nn":
            return self._module(site)
        if last == "__init__":
            if args and isinstance(args[0], Module):  # nn.Module.__init__(self)
                self._base_init(args[0], [Ext(module)], args[1:], kwargs, site)
            return Const(None)
        if module.endswith("nn.init"):
            return args[0] if args else Const(None)
        if last == "Size":
            return args[0] if args else ()
        if last in ("is_scripting", "is_tracing", "is_compiling", "is_in_onnx_export"):
            return Const(False, "default")  # the model is simply run
        if last in ("finfo", "iinfo"):
            return Obj(None, dict.fromkeys(("min", "max", "eps", "tiny"), NUMBER))
        if last in _MAKES and module == "torch":
            if self._scopes:
                return self.op(last, self._made_args(last, args), kwargs, site)
            return InitTensor(self._made_shape(last, args, kwargs, site))
        if self._scopes and self._tensors([args, kwargs]):
            return self.op(last, args, kwargs, site)
        if args and isinstance(args[0], InitTensor):
            return args[0] if last in ("tril", "triu") else InitTensor(None)
        return Unknown(f"{name}() isn't followed")

    @staticmethod
    def _made_args(name: str, args: list[Any]) -> list[Any]:
        """torch.zeros(2, 3) is torch.zeros([2, 3]), and arange(n) is arange(0, n)."""
        if name == "arange" and len(args) == 1:
            return [Const(0, "default"), *args]
        packed = name in ("zeros", "ones", "empty", "rand", "randn") and args and not isinstance(args[0], list | tuple)
        return [list(args)] if packed else args

    def _made_shape(self, name: str, args: list[Any], kwargs: dict[str, Any], site: Site) -> list[Any] | None:
        first = self._made_args(name, args)[0] if args else kwargs.get("size")
        if name in ("zeros", "ones", "empty", "rand", "randn", "full"):
            items = self.items(first)
            return items if items is not None else [first] if isinstance(first, Const) else None
        if name.endswith("_like"):
            return getattr(first, "shape", None)
        if name == "arange":
            start, end = (Const(0), args[0]) if len(args) == 1 else args[:2]
            return [self.binary(ast.Sub, end, start, site)] if len(args) < 3 else None
        if name == "eye":
            return [first, args[1] if len(args) > 1 else first]
        if name == "tensor":
            shape: list[Any] = []
            while isinstance(first, list | tuple):
                shape.append(Const(len(first), "computed"))
                first = first[0] if first else None
            return shape
        return None

    def call_method(self, me: Any, name: str, args: list[Any], kwargs: dict[str, Any], site: Site) -> Any:
        if isinstance(me, Super) and isinstance(me.me, Module):
            m = me.me
            if name == "__init__":
                self._base_init(m, m.cls.order[m.cls.order.index(me.after) + 1 :] if m.cls else [], args, kwargs, site)
                return Const(None)
            if name == "forward" and self._scopes:
                return self._layer_forward(m, args, kwargs, site)
            return Unknown(f"super().{name}() isn't followed")
        if isinstance(me, Module):
            return self._module_method(me, name, args, kwargs, site)
        if isinstance(me, TENSORS):
            if name == "clone" and isinstance(me, Tensor):
                return replace(me, outer=None)
            if name in _HANDS_ON or not self._scopes:
                return me
            if name in ("size", "shape"):
                sizes = self.attribute(me, "shape", site)
                return self.subscript(sizes, args[0], site) if args else sizes
            if name in _READS:
                return NUMBER
            return self.op(name, [me, *args], kwargs, site, method=True)
        if isinstance(me, InitTensor):
            return self._init_method(me, name, args or list(kwargs.values()))
        if isinstance(me, Sizes) and name == "numel":
            return Unknown("how many values a tensor holds isn't followed")
        return super().call_method(me, name, args, kwargs, site)

    def _init_method(self, t: InitTensor, name: str, args: list[Any]) -> Any:
        shape = t.shape
        if name in ("view", "reshape"):
            sizes = args[0] if args and isinstance(args[0], list | tuple) else args
            return InitTensor(None if any(known(s) and s.v == -1 for s in sizes) else list(sizes))
        if name == "unsqueeze" and shape is not None and known(args[0]):
            at = args[0].v if args[0].v >= 0 else len(shape) + 1 + args[0].v
            return InitTensor([*shape[:at], Const(1, "computed"), *shape[at:]])
        if name in ("t", "transpose") and shape is not None:
            a, b = (args[0].v, args[1].v) if len(args) == 2 and all(map(known, args)) else (0, 1)
            if max(abs(a), abs(b)) < len(shape) or -len(shape) in (a, b):
                shape = list(shape)
                shape[a], shape[b] = shape[b], shape[a]
                return InitTensor(shape)
        if name in ("numel", "item", "tolist", "size", "dim"):
            return Unknown("a tensor made while the model is built isn't followed")
        changes = {
            "permute",
            "expand",
            "repeat",
            "flatten",
            "squeeze",
            "sum",
            "mean",
            "matmul",
            "outer",
            "masked_select",
        }
        return InitTensor(None) if name in changes or name in ("t", "transpose", "unsqueeze") else t

    def _module_method(self, m: Module, name: str, args: list[Any], kwargs: dict[str, Any], site: Site) -> Any:
        first: Any = args[0] if args else None
        kids = [k for k in m.kids.values() if isinstance(k, Module)]
        match name:
            case "add_module" | "register_module" | "register_parameter" if len(args) == 2 and known(first):
                self.set_attribute(m, first.v, args[1])
                if isinstance(args[1], Const) and args[1].v is None:
                    m.kids[first.v] = None
                return Const(None)
            case "register_buffer" if known(first):
                tensor = args[1] if len(args) > 1 else kwargs.get("tensor")
                empty = isinstance(tensor, Const) and tensor.v is None
                m.kids[first.v] = None if empty else Param(getattr(tensor, "shape", None), buffer=True, at=site.at)
                return Const(None)
            case "children":
                return list(dict.fromkeys(kids))
            case "named_children":
                return [(Const(k), v) for k, v in m.kids.items() if isinstance(v, Module)]
            case "modules" | "named_modules":
                found: dict[Module, str] = {}
                self._walk(m, "", lambda path, part: found.setdefault(part, path) if isinstance(part, Module) else None)
                return [(Const(p), k) for k, p in found.items()] if name == "named_modules" else list(found)
            case "append" | "extend" | "insert" if m.op in CONTAINERS and (name != "insert" or known(first)):
                parts = self._spread(first) if name == "extend" else [args[-1]]
                at = first.v if name == "insert" else len(m.kids)
                rows = list(m.kids.values())
                rows[at:at] = [self._part(p, site) for p in parts]
                m.kids = {str(i): kid for i, kid in enumerate(rows)}
                return m
            case "apply" if args:
                parts = []
                self._walk(m, "", lambda path, part: parts.append(part) if isinstance(part, Module) else None)
                for part in reversed(parts):  # a module's parts come before it
                    self.call(first, [part], {}, site)
                return m
            case "keys" | "values" | "items" if m.op in CONTAINERS:
                pairs = [(Const(k), v) for k, v in m.kids.items()]
                return pairs if name == "items" else [p[name == "values"] for p in pairs]
            case "forward" | "__call__" if self._scopes:
                return self._layer_forward(m, args, kwargs, site)
            case "eval" | "train" | "to" | "cuda" | "cpu" | "float" | "half" | "double" | "requires_grad_":
                return m
        if name.startswith(("add_", "register_", "set_")) or (name in CHANGES and m.op in CONTAINERS):
            self.gap(site, f"changes the model in a way that isn't followed: `{site.file.text(site.node, 60)}`")
        return Unknown(f".{name}() isn't followed")

    # ── Running the model on stand-in tensors ──────────────────────────

    def call_module(self, m: Module, args: list[Any], kwargs: dict[str, Any], site: Site) -> Any:
        if not self._scopes:
            return Unknown("it comes from running the model while it's being built")
        scope = self._scopes[-1]
        forward = self.class_attribute(m.cls, "forward", m, site) if m.cls else MISSING
        if m.path is None:  # made inside forward, or kept in a plain list: PyTorch doesn't count it as a part
            return (
                self._layer_forward(m, args, kwargs, site)
                if forward is MISSING
                else self.call(forward, args, kwargs, site)
            )
        scope.used[m.path] = scope.used.get(m.path, 0) + 1
        node = m.path if scope.used[m.path] == 1 else f"{m.path}#{scope.used[m.path]}"
        inputs = self._tensors([args, kwargs])
        if not inputs or _has_unknown([args, kwargs]):
            self._lost(m, "Something passed to it couldn't be followed")
        if forward is MISSING and m.op != "Sequential":
            if not m.op or m.op in CONTAINERS:
                self._lost(m, "It has no forward")
            for key, value in kwargs.items():
                if not self._tensors(value):  # need_weights=False, given when the layer is called
                    m.args.setdefault(key, (value, None))
            made = self._connect(node, inputs)
            return self._outputs(m, self._overwrite(inputs, made) if self._is_in_place(m.args) else made)

        inner = Scope(m)
        numbers = {id(t): k for k, t in enumerate(inputs)}

        def enter(t: Any) -> Tensor:
            if not isinstance(t, Tensor):
                return Tensor(inner, f"@in:{numbers[id(t)]}", 0, self._new_step())
            return Tensor(inner, f"@in:{numbers[id(t)]}", 0, t.step, outer=t)

        for port, t in enumerate(inputs):
            self._link(scope, t, {"dst": node, "dst_port": port})
        inner_args, inner_kwargs = self._swap(args, enter), self._swap(kwargs, enter)
        result = self._inside(inner, m, forward, inner_args, inner_kwargs, site)

        outputs = iter(range(len(self._tensors(result))))

        def leave(t: Any) -> Tensor:
            port = next(outputs)
            self._link(inner, t, {"dst": f"@out:{port}"})
            return Tensor(scope, node, port, t.step if isinstance(t, Tensor) else self._new_step())

        return self._swap(result, leave)

    def _new_step(self) -> int:
        self._steps_into.append([])
        return len(self._steps_into) - 1

    def _inside(self, scope: Scope, m: Module, forward: Any, args: list, kwargs: dict, site: Site) -> Any:
        self._scopes.append(scope)
        try:
            if forward is not MISSING:
                result = self.call(forward, args, kwargs, site)
            else:
                result = self._in_order(m, args, site) if m.op == "Sequential" else Unknown("it has no forward")
        except RaisedError as e:
            if self.other_way:
                raise  # so the model isn't read this way
            m.notes.append(f"Its forward stops with an error for these settings: {e}")
            return Unknown("the code raises here")
        finally:
            self._scopes.pop()
        if m.flow is None:
            m.flow = scope
        if not self._tensors(result) or _has_unknown(result):
            self._lost(m, "What it returns couldn't be followed")
        return result

    def _in_order(self, m: Module, args: list[Any], site: Site) -> Any:
        value = args[0] if args else Unknown("it's called with nothing")
        for kid in m.kids.values():
            if isinstance(kid, Module):
                value = self.call_module(kid, [value], {}, site)
        return value

    def _layer_forward(self, m: Module, args: list[Any], kwargs: dict[str, Any], site: Site) -> Any:
        """What a torch layer does, as a step of the module that calls it."""
        if m.op == "Sequential":
            return self._in_order(m, args, site)
        name = _FUNCTION_OF.get(_plain(m.op or ""), m.op or "unknown")
        inputs = self._tensors([args, kwargs])
        made = self._step(name, inputs, m.args, site)
        return self._outputs(m, self._overwrite(inputs, made) if self._is_in_place(m.args) else made)

    @staticmethod
    def _outputs(m: Module, t: Tensor) -> Any:
        second = replace(t, port=1)
        if m.op == "LSTM":
            return t, (second, replace(t, port=2))
        return (t, second) if m.op in ("MultiheadAttention", "GRU", "RNN", "LSTMCell") else t

    def _swap(self, value: Any, fn: Callable[[Any], Any]) -> Any:
        if isinstance(value, TENSORS):
            return fn(value)
        if isinstance(value, list | tuple):
            return type(value)(self._swap(v, fn) for v in value)
        return {k: self._swap(v, fn) for k, v in value.items()} if isinstance(value, dict) else value

    def _walk(self, m: Module, path: str, visit: Callable[[str, Any], Any]) -> None:
        visit(path, m)
        for name, kid in m.kids.items():
            if isinstance(kid, Module):
                self._walk(kid, f"{path}.{name}" if path else name, visit)
            elif isinstance(kid, Param):
                visit(f"{path}.{name}" if path else name, kid)

    def trace(self, root: Module, site: Site) -> list[str]:
        """Follow forward once, from the model's inputs to its outputs. Returns the inputs' names."""

        def name(path: str, part: Any) -> None:
            if part.path is None and not (isinstance(part, Param) and part.owner):
                part.path = path

        self._walk(root, "", name)
        forward = self.class_attribute(root.cls, "forward", root, site) if root.cls else MISSING
        names = ["input"]
        plain: set[str] = set()  # `start: int` takes a number, not a tensor
        if isinstance(forward, Method) and forward.fn:
            spec = forward.fn.node.args
            required = [*spec.posonlyargs, *spec.args][1:]
            given = required[: len(required) - len(spec.defaults)] or ([spec.vararg] if spec.vararg else required[:1])
            names = [p.arg for p in given]
            plain = {p.arg for p in given if p.annotation is not None and ast.unparse(p.annotation) in _PLAIN}
        scope = Scope(root)
        tensors = [name for name in names if name not in plain]
        inputs: list[Any] = [
            NUMBER if name in plain else Tensor(scope, f"@in:{tensors.index(name)}", 0, self._new_step())
            for name in names
        ]
        result = self._inside(scope, root, forward, inputs, {}, site)
        for k, t in enumerate(self._tensors(result)):
            self._link(scope, t, {"dst": f"@out:{k}"})
        return tensors
