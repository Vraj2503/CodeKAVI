"""The neural-network record: what the extractor writes and the browser reads.

Mirrored by hand in frontend/lib/nn/ir.ts. The record holds facts from the code. Sizes and parameter counts are
worked out in the browser, so changing an input size or a setting costs no request.
"""

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict

# code: written where it's used · config: a constructor, dataclass or argument default in the repo · default: the
# framework's own default · computed: arithmetic on other values · inferred: indirect evidence, such as a crop size ·
# unknown: can't be told from the code. In every value, `v` is missing when it's unknown, and also when it's None;
# `src` tells the two apart.
Provenance = Literal["code", "config", "default", "computed", "inferred", "unknown"]

# A number the browser can work out again: a literal, {"sym": "config.n_embd"}, {"op": "*", "args": [...]},
# {"dim": [tensor, axis]} for one size of a tensor, or {"dims": [tensor, start, stop]} for several inside a list.
# A tensor is named as in Edge, with its module in front: "transformer.h.0.attn@in:0".
Expr = Any

Category = Literal[
    "conv", "pool", "norm", "act", "dense", "attention", "embedding", "recurrent", "dropout",
    "reshape", "math", "merge", "source", "param", "container", "unknown",
]  # fmt: skip


class _Record(BaseModel):
    model_config = ConfigDict(extra="forbid")


class CodeRef(_Record):
    file: str
    line: int
    end_line: int | None = None


class Val(_Record):
    v: Any = None
    src: Provenance
    text: str | None = None  # as written, when it isn't a plain literal
    expr: Expr = None
    at: CodeRef | None = None  # where the value was found, when that isn't where it's used
    candidates: list[Any] | None = None  # unknown, but one of these


class Symbol(_Record):
    """A setting the values depend on. `editable`: changing it changes numbers, not the structure."""

    label: str
    group: Literal["config", "arg", "input"]
    editable: bool
    value: Val


class Edge(_Record):
    """One tensor handed on. An end is a node id, "@in:k" or "@out:k"; "#2" marks a node's second call.

    A module's edges are in the order its code runs.
    """

    src: str
    dst: str
    src_port: int = 0  # which output, when a node gives several
    dst_port: int = 0  # which input
    residual: bool = False


class Repeat(_Record):
    """This node stands for `count` identical ones in a row, each fed by the one before."""

    count: Val
    names: list[str]  # the last part of each one's path; only the first when the count isn't known


class Node(_Record):
    """layer: a framework layer · module: a class in the repo, or a container · op: a call in forward ·
    param, buffer: a tensor the module holds itself."""

    id: str  # the path PyTorch gives it: "transformer.h.0.attn.c_attn"; the model itself is ""
    kind: Literal["module", "layer", "op", "param", "buffer"]
    category: Category
    op: str | None = None  # layer class or function name; on a module, the layer its class extends
    cls: str | None = None
    role: Literal["attention", "mlp", "block"] | None = None
    role_basis: str | None = None
    args: dict[str, Val] | None = None
    shape: list[Val] | None = None  # param and buffer only; missing when unknown
    children: list[str] | None = None
    flow: list[Edge] | None = None  # missing when forward couldn't be followed or was never called
    repeat: Repeat | None = None
    code: CodeRef | None = None
    call: str | None = None
    notes: list[str] | None = None


class InputSpec(_Record):
    name: str
    shape: list[Val] | None = None
    layout: Literal["NCHW", "NL", "NC", "unknown"]
    dtype: Literal["float", "long", "unknown"]
    basis: str


class Family(_Record):
    value: Literal["transformer", "convnet", "recurrent", "mlp", "unknown"]
    basis: str


class Configuration(_Record):
    """One way the repo builds this model."""

    label: str
    call: str | None = None
    code: CodeRef | None = None


class NNModel(_Record):
    ir_version: Literal[2]
    id: str  # "<file>::<class>::<configuration>"
    name: str
    framework: Literal["torch"]
    configuration: Configuration
    nodes: dict[str, Node]
    ties: list[list[str]]  # names that share one parameter; it counts once, under the first
    symbols: dict[str, Symbol]
    inputs: list[InputSpec]
    family: Family
    gaps: list[str]  # why this may not be the whole model; empty when it was read in full

    def dump(self) -> dict[str, Any]:
        """JSON-ready, with whatever is missing or default left out."""
        return self.model_dump(mode="json", exclude_defaults=True)
