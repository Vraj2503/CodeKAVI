"""Turns a model the interpreter has built and followed into its record (ir.py)."""

import json
from collections.abc import Iterator
from itertools import pairwise
from typing import Any

from rune.nn import image_size
from rune.nn.ir import CodeRef, Configuration, Edge, Family, InputSpec, NNModel, Node, Repeat, Symbol, Val
from rune.nn.project import SourceFile
from rune.nn.torch_interp import CONTAINERS, TorchInterp, category
from rune.nn.values import (
    UNSET,
    Builtin,
    ClassVal,
    Const,
    Ext,
    Loop,
    Module,
    Param,
    Sizes,
    Unknown,
    symbols,
)

# Settings that say how long a sequence, or how big an image, the model takes.
_LENGTHS = ("block_size", "max_seq_len", "seq_len", "context_length", "n_ctx", "n_positions", "max_position_embeddings")


def _ref(at: tuple | None) -> CodeRef | None:
    return CodeRef(file=at[0], line=at[1], end_line=at[2] if len(at) > 2 and at[2] != at[1] else None) if at else None


class Assembler:
    def __init__(self, interp: TorchInterp, root: Module, file: SourceFile):
        self.interp = interp
        self.root = root
        self.file = file
        self.nodes: dict[str, Node] = {}
        self.loops: dict[str, Loop | None] = {}
        self.ties: list[list[str]] = []
        self.inputs: dict[str, Val] = {}
        self.lost: dict[str, list[str]] = {}  # what couldn't be followed inside each module

    def record(self, configuration: Configuration, input_names: list[str]) -> NNModel:
        self._module(self.root)
        self._fold()
        self._roles("")
        inputs = [self._input(k, name) for k, name in enumerate(input_names)]
        assert self.root.cls or self.root.op
        name = self.root.cls.name if self.root.cls else str(self.root.op)
        return NNModel(
            ir_version=2,
            id=f"{self.file.path}::{name}::{configuration.label}",
            name=name,
            framework="torch",
            configuration=configuration,
            nodes=self.nodes,
            ties=self.ties,
            symbols=self._symbols(inputs),
            inputs=inputs,
            family=self._family(inputs),
            gaps=self._gaps(name),
        )

    def _gaps(self, name: str) -> list[str]:
        """Everything that may keep the record from being the whole model."""
        gaps = list(self.interp.gaps)
        for path, node in self.nodes.items():
            lost = self.lost.get(path, [])
            gaps += [f"{path or name}: {what}" for what in lost]
            if node.category == "unknown" and node.kind != "module" and not lost:
                gaps.append(f"{path}: {node.op} isn't something this reader knows")
        return gaps

    def looks(self, record: NNModel) -> str:
        """Two readings that agree in this are the same model, wherever in the code they went."""
        inputs = [i.model_dump(exclude_defaults=True) for i in record.inputs]
        return self._alike("") + json.dumps([record.ties, inputs], sort_keys=True)

    # ── Values ─────────────────────────────────────────────────────────

    def val(self, value: Any, text: str | None = None, home: tuple | None = None) -> Val:
        """A value as the record keeps it. `home` is where it's used, so only another place is worth naming."""
        if isinstance(value, Const):
            v = None if value.v is UNSET or value.v is ... else value.v
            src: Any = "unknown" if value.v is UNSET and value.src == "unknown" else value.src
            at = value.at if value.at and home and value.at[:2] != home[:2] else None
            return Val(v=v, src=src, text=text, expr=value.expr, at=_ref(at))
        if isinstance(value, list | tuple):
            parts = [self.val(v) for v in value]
            sources = {p.src for p in parts}
            exprs = None
            if any(p.expr is not None for p in parts):
                exprs = [p.v if p.expr is None else p.expr for p in parts]
            src = sources.pop() if len(sources) == 1 else "unknown" if "unknown" in sources else "computed"
            return Val(v=[p.v for p in parts], src=src, text=text, expr=exprs)
        if isinstance(value, Sizes):
            return Val(src="computed", text=text, expr={"dims": [value.of.full, value.start, value.stop]})
        if isinstance(value, Module):
            return Val(v=value.cls.name if value.cls else value.op, src="code", text=text)
        if isinstance(value, ClassVal | Ext | Builtin):
            return Val(v=value.name.rpartition(".")[2], src="code", text=text)
        if isinstance(value, Unknown):
            return Val(src="unknown", text=text, candidates=value.candidates)
        return Val(src="unknown", text=text)

    def _symbols(self, inputs: list[InputSpec]) -> dict[str, Symbol]:
        """The settings the record's formulas use."""
        used: set[str] = set()
        vals = [v for n in self.nodes.values() for v in [*(n.args or {}).values(), *(n.shape or [])]]
        vals += [n.repeat.count for n in self.nodes.values() if n.repeat]
        vals += [v for spec in inputs for v in spec.shape or []]
        for val in [*vals, *self.inputs.values()]:
            used |= symbols(val.expr)
        found = {}
        for name in sorted(used):
            group, _, label = name.partition(".")
            value = self.inputs[name] if name in self.inputs else self.val(self.interp.settings[name], home=("", 0))
            found[name] = Symbol(
                label=label or name,
                group="input" if group == "input" else "arg" if group == "arg" else "config",
                editable=name not in self.interp.structural,
                value=value,
            )
        return found

    # ── Nodes ──────────────────────────────────────────────────────────

    def _module(self, m: Module) -> None:
        path = m.path or ""
        custom = m.cls is not None and any("forward" in c.names for c in m.cls.order if isinstance(c, ClassVal))
        layer = m.op is not None and m.op not in CONTAINERS and not custom
        node = Node(
            id=path,
            kind="layer" if layer else "module",
            category=category(m.op) if layer and m.op else "container",  # type: ignore[arg-type]
            op=m.op,
            cls=m.cls.name if m.cls else m.op,
            args={k: self.val(v, text, m.code) for k, (v, text) in m.args.items()} or None,
            code=_ref(m.code),
            call=m.call,
            notes=m.notes or None,
        )
        self.nodes[path] = node
        self.loops[path] = m.loop
        self.lost[path] = m.notes
        children: list[str] = []
        for name, kid in m.kids.items():
            inner = f"{path}.{name}" if path else name
            if isinstance(kid, Module) and kid.path == inner:
                children.append(inner)
                self._module(kid)
            elif isinstance(kid, Module):
                node.notes = [*(node.notes or []), f"{name} is the same part as {kid.path}."]
            elif isinstance(kid, Param) and (kid.owner or kid.path != inner):
                self._tie(inner, kid.full)
            elif isinstance(kid, Param):
                children.append(inner)
                self.nodes[inner] = Node(
                    id=inner,
                    kind="buffer" if kid.buffer else "param",
                    category="param",
                    shape=None if kid.shape is None else [self.val(s, home=kid.at) for s in kid.shape],
                    code=_ref(kid.at),
                )
        if m.flow is not None and not layer:
            for op in m.flow.ops:
                children.append(op["id"])
                self.nodes[op["id"]] = Node(
                    id=op["id"],
                    kind="op",
                    category=category(op["op"], op["inputs"]),  # type: ignore[arg-type]
                    op=op["op"],
                    args={k: self.val(v, text, op["at"]) for k, (v, text) in op["args"].items()} or None,
                    code=_ref(op["at"]),
                )
            node.flow = [Edge(**e) for e in m.flow.edges]
        node.children = children or None

    def _tie(self, a: str, b: str) -> None:
        for group in self.ties:
            if a in group or b in group:
                group.extend(n for n in (a, b) if n not in group)
                return
        self.ties.append([a, b])

    # ── Repeats ────────────────────────────────────────────────────────

    def _under(self, path: str) -> list[str]:
        return [n for n in self.nodes if not path or n == path or n.startswith(f"{path}.")]

    def _alike(self, path: str) -> str:
        """Everything that makes two parts the same: what they hold and how it's wired, but not where it's written."""
        parts = {
            n: self.nodes[n].model_dump(exclude={"code", "call"}, exclude_defaults=True) for n in self._under(path)
        }
        for part in parts.values():
            for value in [*(part.get("args") or {}).values(), *(part.get("shape") or [])]:
                for where in ("text", "at", "src"):
                    value.pop(where, None)
        text = json.dumps(parts, sort_keys=True)
        for end in (".", "@", "#", '"', ":"):
            text = text.replace(f'"{path}{end}', f'"~{end}')
        return text

    def _fold(self) -> None:
        """A run of identical parts, each feeding the next, becomes one that says how many it stands for."""
        for path in sorted(self.nodes, key=lambda p: -p.count(".")):  # inner stacks first
            node = self.nodes.get(path)
            if node is None or node.op not in CONTAINERS or not node.children:
                continue
            run: list[str] = []
            looks = {c: self._alike(c) for c in node.children}
            for child in [*node.children, ""]:
                if run and (not child or looks[child] != looks[run[0]]):
                    if len(run) > 1:
                        self._merge(node, run)
                    run = []
                if child:
                    run.append(child)
            if len(node.children) == 1 and (loop := self.loops.get(node.children[0])) and loop.count is None:
                self._merge(node, node.children)  # how many isn't known, but it is a stack

    def _merge(self, holder: Node, run: list[str]) -> None:
        caller = next((n for n in self.nodes.values() if any(e.dst == run[0] for e in n.flow or [])), None)
        if caller is None or not caller.flow or not self._chained(caller.flow, run):
            return
        first, last, gone = run[0], run[-1], set(run[1:])
        for path in [p for r in run[1:] for p in self._under(r)]:
            del self.nodes[path]
        holder.children = [c for c in holder.children or [] if c not in gone]
        caller.flow = [e for e in caller.flow if e.dst not in gone]
        for e in caller.flow:
            if e.src == last:
                e.src = first
        count = self._count(run)
        names = [r.rpartition(".")[2] for r in (run if count.v is not None else run[:1])]
        self.nodes[first].repeat = Repeat(count=count, names=names)

    @staticmethod
    def _chained(flow: list[Edge], run: list[str]) -> bool:
        """Each part's first input is the one before's only output, and any others come from the same place."""

        def rest(path: str) -> list[tuple]:
            return [(e.src, e.src_port, e.dst_port) for e in flow if e.dst == path and e.dst_port > 0]

        ends = {e.src.partition("#")[0] for e in flow} | {e.dst.partition("#")[0] for e in flow}
        again = {e.dst for e in flow if "#" in e.dst}
        if not set(run) <= ends or any(a.partition("#")[0] in run for a in again):
            return False
        for before, after in pairwise(run):
            handed = [e for e in flow if e.src == before]
            fed = [e for e in flow if e.dst == after and e.dst_port == 0]
            if [(e.dst, e.dst_port, e.src_port) for e in handed] != [(after, 0, 0)] or handed != fed:
                return False
            if rest(after) != rest(run[0]):
                return False
        return True

    def _count(self, run: list[str]) -> Val:
        """How many, as a formula when a loop over a setting made them."""
        parts: list[Any] = []
        by_loop: dict[int, int] = {}
        for path in run:
            loop = self.loops.get(path)
            if loop:
                by_loop[loop.key] = by_loop.get(loop.key, 0) + 1
        fixed = len(run)
        for key, made in by_loop.items():
            loop = next(found for p in run if (found := self.loops.get(p)) and found.key == key)
            if loop.expr is not None and loop.count in (made, None):
                parts.append(loop.expr)
                fixed -= made
                if loop.count is None:
                    return Val(src="unknown", expr=loop.expr)
        if not parts:
            return Val(v=len(run), src="code")
        expr = parts[0] if len(parts) == 1 else {"op": "+", "args": parts}
        expr = {"op": "+", "args": [expr, fixed]} if fixed else expr
        name = expr.get("sym") if isinstance(expr, dict) else None
        src = self.interp.settings[str(name)].src if name else "computed"
        return Val(v=len(run), src=src, expr=expr)  # type: ignore[arg-type]

    # ── What each part is ──────────────────────────────────────────────

    def _steps(self, path: str) -> Iterator[Node]:
        """The layers and functions a part runs, in order."""
        node = self.nodes[path]
        if node.kind in ("layer", "op"):
            yield node
            return
        for step in dict.fromkeys(e.dst.partition("#")[0] for e in node.flow or [] if not e.dst.startswith("@")):
            yield from self._steps(step)

    def _roles(self, path: str) -> None:
        node = self.nodes[path]
        for child in node.children or []:
            if self.nodes[child].kind == "module":
                self._roles(child)
        steps = [n for n in self._steps(path)] if node.flow else []
        kinds = [n.category for n in steps if n.category not in ("dropout", "reshape")]
        inner = (
            {self.nodes[n].role for n in self._under(path) if n != path}
            if path
            else {n.role for n in self.nodes.values()}
        )
        softmax = next((i for i, n in enumerate(steps) if (n.op or "").lower() == "softmax"), None)
        scores = softmax is not None and any(n.op in ("matmul", "bmm", "einsum") for n in steps[:softmax])
        if len(kinds) == 1:
            node.category = kinds[0]  # a class around one layer is that layer
        elif "attention" not in inner and (scores or "attention" in kinds) and "block" not in inner:
            node.role, node.category = "attention", "attention"
            node.role_basis = (
                "softmax over a matrix product"
                if scores
                else "runs " + next(str(n.op) for n in steps if n.category == "attention")
            )
        elif kinds == ["dense", "act", "dense"]:
            node.role, node.category, node.role_basis = "mlp", "dense", "linear, activation, linear"
        elif any(e.residual for e in node.flow or []) and (inner & {"attention", "mlp"} or "conv" in kinds):
            node.role, node.role_basis = "block", "adds its input back to its output"

    def _family(self, inputs: list[InputSpec]) -> Family:
        """What kind of network it is, from what it's made of. Layers inside attention count as attention."""
        score = dict.fromkeys(("transformer", "convnet", "recurrent", "mlp"), 0)

        def visit(path: str, times: int) -> None:
            node = self.nodes[path]
            times *= (node.repeat.count.v or 1) if node.repeat else 1
            kind = node.category
            if node.role == "attention" or (node.kind != "module" and kind == "attention"):
                score["transformer"] += 3 * times
                return
            if node.kind == "layer" or (node.kind == "op" and kind != "merge"):
                layer_norm = "layer" in (node.op or "").lower() or node.op == "RMSNorm"
                score["transformer"] += times * (kind == "embedding" or (kind == "norm" and layer_norm))
                score["convnet"] += times * (3 * (kind == "conv") + (kind == "pool"))
                score["recurrent"] += times * 3 * (kind == "recurrent")
                score["mlp"] += times * (kind == "dense")
            for child in node.children or []:
                visit(child, times)

        visit("", 1)
        score["convnet"] += 2 * any(i.layout == "NCHW" for i in inputs)
        total = sum(score.values()) or 1
        (best, top), (_, second) = sorted(score.items(), key=lambda s: -s[1])[:2]
        sure = top / total >= 0.5 and (top - second) / total >= 0.15
        shares = ", ".join(f"{name} {100 * s / total:.0f}%" for name, s in score.items() if s)
        return Family(value=best if sure else "unknown", basis=shares or "no layers")  # type: ignore[arg-type]

    # ── Inputs ─────────────────────────────────────────────────────────

    def _first_use(self, path: str, end: str) -> Node | None:
        """The first layer an input reaches."""
        for e in self.nodes[path].flow or []:
            if e.src == end and not e.dst.startswith("@"):
                node = self.nodes[e.dst.partition("#")[0]]
                return self._first_use(node.id, f"@in:{e.dst_port}") if node.kind == "module" and node.flow else node
        return None

    def _input(self, k: int, name: str) -> InputSpec:
        def size(axis: str, value: Val) -> Val:
            symbol = f"input.{axis}" if k == 0 else f"input{k}.{axis}"
            self.inputs[symbol] = value
            return Val(v=value.v, src=value.src, expr={"sym": symbol})

        use = self._first_use("", f"@in:{k}")
        args = (use.args if use else None) or {}
        batch = size("B", Val(v=1, src="default"))
        if use and use.category == "embedding":
            length, basis = self._setting(_LENGTHS)
            return InputSpec(
                name=name, layout="NL", dtype="long", shape=[batch, size("T", length)],
                basis=f"token ids, since {use.id or use.op} looks them up; {basis}",
            )  # fmt: skip
        if use and use.op in ("Conv2d", "conv2d") and "in_channels" in args:
            side, basis = self._setting(image_size.SETTINGS)
            height = width = side
            if side.v is None:
                height, width, basis = self._image_size(args["in_channels"].v)
            return InputSpec(
                name=name, layout="NCHW", dtype="float",
                shape=[batch, args["in_channels"], size("H", height), size("W", width)],
                basis=f"an image, since {use.id} takes {args['in_channels'].v} channels; {basis}",
            )  # fmt: skip
        if use and use.op == "Linear" and all(map(self._works_on_vectors, self._steps(""))):
            return InputSpec(
                name=name, layout="NC", dtype="float", shape=[batch, args["in_features"]],
                basis=f"{use.id} takes {args['in_features'].v} features",
            )  # fmt: skip
        return InputSpec(name=name, layout="unknown", dtype="unknown", basis="nothing in the code says what it is")

    @staticmethod
    def _works_on_vectors(step: Node) -> bool:
        """Whether a step treats every vector alike. A linear layer takes any dimensions in front of its features, so
        a model that starts with one takes plain vectors only if nothing in it would notice more."""
        return step.category in ("dense", "act", "dropout", "norm") or step.op in ("add", "sub", "mul", "div")

    def _setting(self, names: tuple[str, ...]) -> tuple[Val, str]:
        """A size the model's own settings give."""
        for wanted in names:
            for name, value in self.interp.settings.items():
                if name.rpartition(".")[2] == wanted and value.v is not UNSET:
                    found = self.val(value, home=("", 0))
                    return found.model_copy(update={"expr": {"sym": name}}), f"{wanted} = {value.v}"
        return Val(src="unknown"), "its size isn't in the code"

    def _image_size(self, channels: Any) -> tuple[Val, Val, str]:
        """Failing that, what the code around the model feeds it."""
        found = image_size.image_size(self.interp.project, self.file, channels)
        if found is None:
            return Val(src="unknown"), Val(src="unknown"), "its size isn't in the code"
        (height, width), text, path, line = found
        at = CodeRef(file=path, line=line)
        sides = [Val(v=v, src="inferred", at=at) for v in (height, width)]
        return sides[0], sides[1], f"{text} on line {line}"
