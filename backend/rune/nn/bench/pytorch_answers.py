"""PyTorch's own answers, which the extractor and the browser engine are checked against.

The only file here that needs PyTorch. It runs real models, so it stays out of the app and out of the
test suite: run it by hand, in a throwaway environment, when a fixture or the PyTorch version changes.

    uv run --no-project --python 3.12 --index https://download.pytorch.org/whl/cpu \
        --with torch==2.16.0 --with torchvision==0.29.2 python backend/rune/nn/bench/pytorch_answers.py all

    all, or any of: nanogpt resnet18 patterns catalog layers
    torchvision NAME DIR     one torchvision model, into DIR/NAME.json
"""

import inspect
import json
import math
import random
import struct
import sys
import urllib.request
from collections import deque
from importlib import machinery, util
from pathlib import Path
from typing import Any

import torch
import torch.nn.functional as F  # noqa: N812
from torch import nn

sys.dont_write_bytecode = True  # no __pycache__ beside the vendored source

HERE = Path(__file__).parent
FIXTURES = HERE / "fixtures"
ANSWERS = HERE.parents[3] / "frontend" / "lib" / "nn" / "__fixtures__" / "pytorch"
CATALOG = HERE.parent / "torch_catalog.json"

# Exported nodes that aren't steps of the model: metadata checks, then casts and copies, which hand their input on.
_NOT_AN_OP = {"_assert_tensor_metadata", "lift_fresh_copy"}
_HANDS_ON = {"to", "contiguous", "clone", "detach", "detach_", "alias", "type_as"}


def _load(path: Path, name: str) -> Any:
    """Import a vendored file. A dotted name puts it inside that package, so its relative imports work."""
    loader = machinery.SourceFileLoader(name, str(path))
    spec = util.spec_from_loader(name, loader)
    assert spec
    module = util.module_from_spec(spec)
    sys.modules[name] = module
    loader.exec_module(module)
    return module


# ── One model ──────────────────────────────────────────────────────────


def answers(model: nn.Module, *inputs: torch.Tensor) -> dict[str, Any]:
    """Every parameter, every module output shape and every link, as PyTorch reports them."""
    model.eval()
    outputs: dict[str, list] = {}

    def record(name: str):
        def hook(_module, _args, out):
            leaves = torch.utils._pytree.tree_leaves(out)
            outputs.setdefault(name, []).append([list(t.shape) for t in leaves if isinstance(t, torch.Tensor)])

        return hook

    handles = [m.register_forward_hook(record(name)) for name, m in model.named_modules()]
    with torch.no_grad():
        model(*inputs)
    for handle in handles:
        handle.remove()

    tensors = {name: list(p.shape) for name, p in model.named_parameters()}
    scalars = (int, float, bool, str, tuple)
    attrs = {
        name: {k: v for k, v in vars(m).items() if isinstance(v, scalars) and not k.startswith("_") and k != "training"}
        for name, m in model.named_modules()
    }
    return {
        "torch": torch.__version__,
        "inputs": [list(t.shape) for t in inputs],
        "total": sum(math.prod(s) for s in tensors.values()),
        "tensors": tensors,
        "ties": _ties(model),
        "outputs": outputs,
        "attrs": {name: a for name, a in attrs.items() if a},
        **_links(torch.export.export(model, inputs), model, outputs),
    }


def _ties(model: nn.Module) -> list[list[str]]:
    """Names that share one parameter."""
    names: dict[int, list[str]] = {}
    for name, p in model.named_parameters(remove_duplicate=False):
        names.setdefault(id(p), []).append(name)
    return [group for group in names.values() if len(group) > 1]


def _links(program: Any, model: nn.Module, outputs: dict[str, list]) -> dict[str, Any]:
    """The exported graph as ops [module, op, shapes], and links between them.

    A link is [from, output, to, input]: `from` and `to` index `ops`, or read "in:0" / "out:0" at the model's
    edges. Parameters and buffers feed ops too; those go in `weights` as [tensor name, op]. A torch.nn layer is
    one op under its class name, however many calls it makes inside.
    """
    layers = {
        name: type(m).__name__
        for name, m in model.named_modules()
        if (type(m).__module__.startswith("torch.nn.modules") and not list(m.children()))
        or isinstance(m, nn.MultiheadAttention)
    }
    # A part kept under two names is one part, by its first name, as in named_modules().
    first: dict[int, str] = {}
    same = {name: first.setdefault(id(m), name) for name, m in model.named_modules(remove_duplicate=False)}
    held = {s.arg.name: s for s in program.graph_signature.input_specs if s.kind.name in ("PARAMETER", "BUFFER")}
    # A layer's own buffers, such as BatchNorm's running averages, are its business: nothing else can use them.
    private = {n for n, s in held.items() if s.kind.name == "BUFFER" and s.target.rpartition(".")[0] in layers}
    lifted = {s.arg.name for s in program.graph_signature.input_specs if s.kind.name == "CONSTANT_TENSOR"}
    ops: list[list] = []
    links: list[list] = []
    weights: list[list] = []
    where: dict[Any, tuple[Any, int]] = {}  # graph node → (op index or "in:k", output)
    open_layer: tuple[str, int] | None = None  # the layer call being merged, and its op
    n_inputs = 0

    def tensors_in(args: Any) -> list:
        return [n for n in torch.utils._pytree.tree_leaves(args) if isinstance(n, torch.fx.Node)]

    for node in program.graph.nodes:
        if node.op == "placeholder":
            if node.name not in held and node.name not in lifted:
                where[node] = (f"in:{n_inputs}", 0)
                n_inputs += 1
        elif node.op == "output":
            for k, source in enumerate(tensors_in(node.args)):
                if source in where:
                    links.append([*where[source], f"out:{k}", 0])
        elif node.op == "call_function":
            name = str(node.target).removeprefix("aten.").split(".")[0]
            if "getitem" in str(node.target):
                source, index = node.args
                where[node] = (where[source][0], index)
                continue
            if name in _NOT_AN_OP:
                continue
            if name in _HANDS_ON:
                source = node.args[0]
                if source in where:
                    where[node] = where[source]
                elif source.name in held:
                    held[node.name] = held[source.name]
                    private |= {node.name} if source.name in private else set()
                continue
            stack = list((node.meta.get("nn_module_stack") or {}).items())
            call, module = (stack[-1][0], stack[-1][1][0]) if stack else ("", "")  # the key tells repeat calls apart
            for key, (path, _cls) in stack:
                if same.get(path, path) in layers:
                    call, module = key, path
                    break
            module = same.get(module, module)
            value = node.meta["val"]
            shapes = [list(v.shape) for v in (value if isinstance(value, tuple | list) else [value]) if v is not None]
            merging = module in layers and open_layer is not None and open_layer[0] == call
            index = open_layer[1] if merging and open_layer else len(ops)
            open_layer = (call, index) if module in layers else None
            where[node] = (index, 0)
            for source in tensors_in((node.args, node.kwargs)):
                if source.name in held:
                    if source.name not in private:
                        weights.append([held[source.name].target, index])
                elif source in where and where[source][0] != index:
                    links.append([*where[source], index, sum(1 for link in links if link[2] == index)])
            if not merging:
                if module in layers:  # what the layer returns, not what its first call inside does
                    turn = sum(1 for op in ops if op[0] == module)
                    shapes = outputs[module][turn]
                ops.append([module, layers.get(module, name), shapes])
    return {"ops": ops, "links": links, "weights": weights, "residual": _residual(ops, links)}


def _residual(ops: list[list], links: list[list]) -> list[list]:
    """Links that carry a skip into an add: both operands come from one earlier tensor, and this one got there
    through fewer operations. Written apart from the extractor's version on purpose, so the two can disagree."""
    into: dict[Any, list[list]] = {}
    for link in links:
        into.setdefault(link[2], []).append(link)

    def distances(start: Any) -> dict[Any, int]:
        seen, queue = {start: 0}, deque([start])
        while queue:
            at = queue.popleft()
            for link in into.get(at, []):
                if link[0] not in seen:
                    seen[link[0]] = seen[at] + 1
                    queue.append(link[0])
        return seen

    skips = []
    for index, (_module, name, _shapes) in enumerate(ops):
        operands = into.get(index, [])
        if name.strip("_") != "add" or len(operands) != 2:
            continue
        near, far = (distances(link[0]) for link in operands)
        shared = near.keys() & far.keys()
        if not shared:
            continue
        meet = min(shared, key=lambda n: near[n] + far[n])
        if near[meet] != far[meet]:
            skips.append(operands[0] if near[meet] < far[meet] else operands[1])
    return skips


def _published(repo: str) -> dict[str, list[int]]:
    """Tensor names and shapes from the header of a published weight file; the weights are not downloaded."""
    url = f"https://huggingface.co/{repo}/resolve/main/model.safetensors"

    def read(start: int, end: int) -> bytes:
        with urllib.request.urlopen(urllib.request.Request(url, headers={"Range": f"bytes={start}-{end}"})) as r:
            return r.read()

    size = struct.unpack("<Q", read(0, 7))[0]
    header = json.loads(read(8, 7 + size))
    buffers = (".attn.bias", ".attn.masked_bias", "running_mean", "running_var", "num_batches_tracked")
    return {k: v["shape"] for k, v in header.items() if k != "__metadata__" and not k.endswith(buffers)}


def _match(repo: str, ours: dict[str, list[int]], theirs: dict[str, list[int]]) -> dict[str, Any]:
    assert ours == theirs, f"{repo}: published tensors differ: {set(ours.items() ^ theirs.items())}"
    return {"weights": repo, "tensors": len(theirs), "total": sum(math.prod(s) for s in theirs.values())}


def nanogpt() -> dict[str, Any]:
    source = _load(FIXTURES / "nanogpt" / "model.py.txt", "nanogpt_model")
    found = answers(source.GPT(source.GPTConfig()), torch.zeros(1, 1024, dtype=torch.long))
    # OpenAI published 50,257 tokens and stores these three as Conv1D, the transpose of Linear (model.py says so too).
    with torch.device("meta"):
        gpt2 = source.GPT(source.GPTConfig(vocab_size=50257))
    ours = {n.removeprefix("transformer."): list(p.shape) for n, p in gpt2.named_parameters()}
    flip = ("c_attn.weight", "c_proj.weight", "c_fc.weight")
    theirs = {k: v[::-1] if k.endswith(flip) else v for k, v in _published("openai-community/gpt2").items()}
    # The bigger ones, with the settings model.py's from_pretrained gives them.
    sizes = {"gpt2-medium": (24, 16, 1024), "gpt2-large": (36, 20, 1280), "gpt2-xl": (48, 25, 1600)}
    larger = {
        name: {
            "settings": {"config.n_layer": n, "config.n_head": h, "config.n_embd": d, "config.vocab_size": 50257},
            "total": sum(math.prod(shape) for shape in _published(f"openai-community/{name}").values()),
        }
        for name, (n, h, d) in sizes.items()
    }
    return {"published": _match("openai-community/gpt2", ours, theirs), "larger": larger, **found}


def resnet18() -> dict[str, Any]:
    from torchvision.models import _api

    _api.BUILTIN_MODELS.clear()  # the installed copy holds the names the pinned file registers
    source = _load(
        FIXTURES / "resnet18" / "torchvision" / "models" / "resnet.py.txt", "torchvision.models.resnet_pinned"
    )
    found = answers(source.resnet18(), torch.zeros(1, 3, 224, 224))
    return {
        "published": _match("timm/resnet18.tv_in1k", found["tensors"], _published("timm/resnet18.tv_in1k")),
        **found,
    }


def patterns() -> dict[str, Any]:
    """The models in patterns.py.txt. Token ids go in as whole numbers, everything else as floats."""
    source = _load(FIXTURES / "patterns.py.txt", "patterns")

    def inputs(sizes: list[list[int]], model: nn.Module) -> list[torch.Tensor]:
        ids = any(isinstance(m, nn.Embedding) for m in model.modules())
        return [torch.zeros(s, dtype=torch.long if ids else torch.float) for s in sizes]

    models = {name: getattr(source, name)() for name in source.INPUTS}
    return {name: answers(model, *inputs(source.INPUTS[name], model)) for name, model in models.items()}


# ── Layer catalog: argument names, defaults and groups, read off PyTorch ─


# Functions outside torch.nn.functional that models call on tensors, or call to make them.
_FUNCTIONS = [
    "add", "sub", "mul", "div", "pow", "matmul", "bmm", "mm", "cat", "concat", "stack", "split", "chunk",
    "unbind", "flatten", "unflatten", "reshape", "permute", "transpose", "squeeze", "unsqueeze", "mean", "sum",
    "amax", "amin", "max", "min", "softmax", "sigmoid", "tanh", "relu", "exp", "sqrt", "roll", "flip", "einsum",
    "where", "masked_fill", "topk", "cumsum", "norm", "abs", "clamp", "square", "rsqrt", "sin", "cos", "log",
    "movedim", "swapaxes", "repeat_interleave", "gather", "index_select", "tile", "tril", "triu", "argmax",
    "sort", "var", "std", "prod",
]  # fmt: skip


def catalog() -> dict[str, Any]:
    """Every torch.nn layer and the functions above: arguments in order, with defaults."""

    def args(fn: Any) -> list[list]:
        out: list[list] = []
        for p in inspect.signature(fn).parameters.values():
            if p.name in ("self", "device", "dtype", "out") or p.kind in (p.VAR_POSITIONAL, p.VAR_KEYWORD):
                continue
            default = p.default
            if not isinstance(default, bool | int | float | str | tuple | None):
                default = getattr(default, "__name__", str(default))  # a function's own text has its address in it
            out.append([p.name] if p.default is p.empty else [p.name, default])
        return out

    layers = {
        name: {"group": cls.__module__.split(".")[-1], "args": args(cls.__init__)}
        for name, cls in vars(nn).items()
        if inspect.isclass(cls) and issubclass(cls, nn.Module) and cls is not nn.Module
    }
    # These three take *args and leave the names to their base class, whose first argument picks between them.
    shared = args(nn.RNNBase.__init__)[1:]
    layers["LSTM"]["args"] = layers["GRU"]["args"] = shared
    layers["RNN"]["args"] = [*shared[:3], ["nonlinearity", "tanh"], *shared[3:]]
    known = torch.overrides.get_testing_overrides()
    functions: dict[str, list] = {}
    for space, names in ((F, dir(F)), (torch, _FUNCTIONS)):
        for name in names:
            fn = getattr(space, name, None)
            if name.startswith("_") or name in functions or not callable(fn) or inspect.isclass(fn):
                continue
            try:
                spec = args(known.get(fn, fn))
            except ValueError:  # a builtin nobody described
                continue
            if spec and len(spec[0]) == 1:  # takes a tensor first; the rest of the namespace is helpers
                functions[name] = spec
    kinds = [
        getattr(nn, name)
        for name in ("Module", "Sequential", "ModuleList", "ModuleDict", "ParameterList", "ParameterDict")
    ]
    methods = {n for kind in kinds for n in dir(kind) if not n.startswith("__") and callable(getattr(kind, n))}
    return {
        "torch": torch.__version__,
        "layers": layers,
        "functions": {n: functions[n] for n in sorted(functions)},
        "methods": sorted(methods),
    }


# ── Layer rules: random settings, and what PyTorch does with them ──────


def layer_cases(per_op: int = 8) -> list[dict[str, Any]]:
    """[{op, args, in, out, params}]: the browser's size and parameter rules must reproduce every one."""
    rng = random.Random(7)
    pick, some = rng.choice, rng.randint
    cases: list[dict[str, Any]] = []

    def add(op: str, args: dict, inputs: list[list[int]], run: Any, layer: nn.Module | None = None) -> None:
        long = op == "Embedding"
        tensors = [torch.zeros(s, dtype=torch.long if long else torch.float) for s in inputs]
        try:
            with torch.no_grad():
                out = run(*tensors)
        except (RuntimeError, ValueError, AssertionError):
            return  # a setting PyTorch itself refuses
        flat: list[torch.Tensor] = []
        torch.utils._pytree.tree_map_only(torch.Tensor, flat.append, out)
        params = {n: list(p.shape) for n, p in layer.named_parameters()} if layer else {}
        cases.append({"op": op, "args": args, "in": inputs, "out": [list(t.shape) for t in flat], "params": params})

    def layer(op: str, args: dict, *inputs: list[int]) -> None:
        try:
            made = getattr(nn, op)(**args).eval()
        except (RuntimeError, ValueError, AssertionError):
            return
        add(op, args, list(inputs), made, made)

    for _ in range(per_op):
        for d in (1, 2, 3):
            groups, size = pick([1, 1, 2]), [some(9, 21) for _ in range(d)]
            conv = {
                "in_channels": 4,
                "out_channels": 2 * some(1, 6),
                "kernel_size": pick([1, 3, 5, [pick([1, 3]) for _ in range(d)]]),
                "stride": pick([1, 2, 3]),
                "padding": pick([0, 1, 2]),
                "dilation": pick([1, 1, 2]),
                "groups": groups,
                "bias": pick([True, False]),
            }
            layer(f"Conv{d}d", conv, [2, 4, *size])
            layer(f"Conv{d}d", {**conv, "stride": 1, "padding": pick(["same", "valid"])}, [2, 4, *size])
            layer(f"ConvTranspose{d}d", {**conv, "output_padding": pick([0, 1])}, [2, 4, *size])
            pool = {"kernel_size": pick([2, 3]), "stride": pick([None, 1, 2]), "padding": pick([0, 1])}
            layer(f"MaxPool{d}d", {**pool, "ceil_mode": pick([True, False])}, [2, 4, *size])
            layer(f"AvgPool{d}d", {**pool, "ceil_mode": pick([True, False])}, [2, 4, *size])
            layer(f"AdaptiveAvgPool{d}d", {"output_size": pick([1, 3, [some(1, 5) for _ in range(d)]])}, [2, 4, *size])
            layer(f"AdaptiveMaxPool{d}d", {"output_size": pick([1, 4])}, [2, 4, *size])
            layer(f"BatchNorm{d}d", {"num_features": 4, "affine": pick([True, False])}, [2, 4, *size])
            layer(f"InstanceNorm{d}d", {"num_features": 4, "affine": pick([True, False])}, [2, 4, *size])
        h, w = some(6, 20), some(6, 20)
        layer("Linear", {"in_features": 6, "out_features": some(1, 9), "bias": pick([True, False])}, [2, h, 6])
        layer("Embedding", {"num_embeddings": some(5, 50), "embedding_dim": some(2, 9)}, [2, h])
        layer("LayerNorm", {"normalized_shape": pick([6, [h, 6]]), "bias": pick([True, False])}, [2, h, 6])
        layer("LayerNorm", {"normalized_shape": [6], "elementwise_affine": False}, [2, h, 6])
        layer("RMSNorm", {"normalized_shape": 6}, [2, h, 6])
        layer("GroupNorm", {"num_groups": 2, "num_channels": 4, "affine": pick([True, False])}, [2, 4, h, w])
        layer("PReLU", {"num_parameters": pick([1, 4])}, [2, 4, h])
        layer("Flatten", {"start_dim": pick([0, 1, 2]), "end_dim": pick([-1, -2])}, [2, 4, h, w])
        layer("Unflatten", {"dim": 1, "unflattened_size": [2, 2]}, [2, 4, h])
        layer("Upsample", pick([{"scale_factor": 2}, {"size": [h, 9]}, {"scale_factor": [2, 3]}]), [2, 4, h, w])
        layer("PixelShuffle", {"upscale_factor": 2}, [2, 8, h, w])
        layer("PixelUnshuffle", {"downscale_factor": 2}, [2, 4, 2 * h, 2 * w])
        layer("ZeroPad2d", {"padding": pick([1, [1, 2, 0, 3]])}, [2, 4, h, w])
        layer("ReflectionPad2d", {"padding": pick([1, [1, 2, 0, 3]])}, [2, 4, h, w])
        layer("Softmax", {"dim": -1}, [2, 4, h])
        batch_first = pick([True, False])
        attention = {
            "embed_dim": 8,
            "num_heads": pick([1, 2, 4]),
            "bias": pick([True, False]),
            "add_bias_kv": pick([True, False]),
            "kdim": pick([None, 5]),
            "vdim": pick([None, 7]),
            "batch_first": batch_first,
        }
        q, k = ([2, 5], [2, 6]) if batch_first else ([5, 2], [6, 2])
        kdim, vdim = attention["kdim"] or 8, attention["vdim"] or 8
        layer("MultiheadAttention", attention, [*q, 8], [*k, kdim], [*k, vdim])
        for op in ("LSTM", "GRU", "RNN"):
            recurrent = {
                "input_size": 5,
                "hidden_size": some(2, 7),
                "num_layers": pick([1, 2]),
                "bias": pick([True, False]),
                "batch_first": batch_first,
                "bidirectional": pick([True, False]),
            }
            layer(op, recurrent, [*q, 5])

        x = [2, 4, h, w]
        dim, keep = pick([-1, 1, 2]), pick([True, False])
        add("view", {"shape": [2, 4, -1]}, [x], lambda t: t.view(2, 4, -1))
        add("reshape", {"shape": [-1, h * w]}, [x], lambda t, n=h * w: t.reshape(-1, n))
        add("transpose", {"dim0": 1, "dim1": dim}, [x], lambda t, d=dim: t.transpose(1, d))
        add("permute", {"dims": [0, 2, 3, 1]}, [x], lambda t: t.permute(0, 2, 3, 1))
        add("unsqueeze", {"dim": dim}, [x], lambda t, d=dim: t.unsqueeze(d))
        add("squeeze", {"dim": 1}, [[2, 1, h]], lambda t: t.squeeze(1))
        add("squeeze", {}, [[2, 1, h, 1]], lambda t: t.squeeze())
        add("mean", {"dim": [2, 3], "keepdim": keep}, [x], lambda t, k=keep: t.mean([2, 3], keepdim=k))
        add("mean", {"dim": dim, "keepdim": keep}, [x], lambda t, d=dim, k=keep: t.mean(d, k))
        add("split", {"split_size_or_sections": 3, "dim": -1}, [x], lambda t: t.split(3, -1))
        add("split", {"split_size_or_sections": [1, 3], "dim": 1}, [x], lambda t: t.split([1, 3], 1))
        add("chunk", {"chunks": 3, "dim": dim}, [x], lambda t, d=dim: t.chunk(3, d))
        add("unbind", {"dim": 1}, [x], lambda t: t.unbind(1))
        add("select", {"dim": 1, "index": 0}, [x], lambda t: t[:, 0])
        add("slice", {"dim": 2, "start": 1, "end": -2, "step": 2}, [x], lambda t: t[:, :, 1:-2:2])
        add("index", {"dim": 1, "count": 1}, [[2, h, 6]], lambda t: t[:, [-1], :])
        add("expand", {"size": [3, -1, h]}, [[1, 4, h]], lambda t, n=h: t.expand(3, -1, n))
        add("repeat", {"repeats": [2, 1, 3]}, [[1, 4, h]], lambda t: t.repeat(2, 1, 3))
        add("roll", {"shifts": 1, "dims": 1}, [x], lambda t: t.roll(1, 1))
        add("pad", {"pad": [1, 2, 0, 1]}, [x], lambda t: F.pad(t, [1, 2, 0, 1]))
        add("interpolate", {"scale_factor": 2}, [x], lambda t: F.interpolate(t, scale_factor=2))
        add("add", {}, [x, pick([[4, h, w], [1, 4, 1, 1], [w]])], lambda a, b: a + b)
        add("mul", {}, [x, pick([[2, 1, 1, 1], [1, 4, 1, 1]])], lambda a, b: a * b)
        add("matmul", {}, [[2, 4, h, w], [4, w, 5]], lambda a, b: a @ b)
        add("cat", {"dim": 1}, [x, [2, some(1, 5), h, w]], lambda a, b: torch.cat([a, b], 1))
        add("stack", {"dim": dim}, [x, x], lambda a, b, d=dim: torch.stack([a, b], d))
        add(
            "scaled_dot_product_attention",
            {},
            [[2, 4, h, 6], [2, 4, w, 6], [2, 4, w, 3]],
            F.scaled_dot_product_attention,
        )
        add("max", {"dim": dim}, [x], lambda t, d=dim: tuple(t.max(d)))
    unique = {json.dumps(c, sort_keys=True): c for c in cases}
    return sorted(unique.values(), key=lambda c: c["op"])


# ── Writing ────────────────────────────────────────────────────────────


def _save(path: Path, data: Any) -> None:
    """One entry a line, so a change shows up as the lines it touched."""
    path.parent.mkdir(parents=True, exist_ok=True)

    def block(value: Any) -> str:
        if isinstance(value, dict) and value:
            return "{\n" + ",\n".join(f"  {json.dumps(k)}: {json.dumps(v)}" for k, v in value.items()) + "\n }"
        if isinstance(value, list) and value and isinstance(value[0], list | dict):
            return "[\n" + ",\n".join(f"  {json.dumps(v)}" for v in value) + "\n ]"
        return json.dumps(value)

    if isinstance(data, dict):
        text = "{\n" + ",\n".join(f" {json.dumps(k)}: {block(v)}" for k, v in data.items()) + "\n}\n"
    else:
        text = block(data) + "\n"
    path.write_text(text, encoding="utf-8", newline="\n")
    print(f"{path.name}: {path.stat().st_size:,} bytes")


def main(argv: list[str]) -> None:
    if argv[:1] == ["torchvision"]:
        import torchvision  # noqa: F401  (registers the builders)
        from torchvision.models import get_model

        name, folder = argv[1:]
        extra = {"init_weights": False} if name in ("googlenet", "inception_v3") else {}
        size = 299 if name == "inception_v3" else 224
        _save(Path(folder) / f"{name}.json", answers(get_model(name, **extra), torch.zeros(1, 3, size, size)))
        return
    jobs = {
        "nanogpt": lambda: _save(ANSWERS / "nanogpt.json", nanogpt()),
        "resnet18": lambda: _save(ANSWERS / "resnet18.json", resnet18()),
        "patterns": lambda: _save(ANSWERS / "patterns.json", patterns()),
        "catalog": lambda: _save(CATALOG, catalog()),
        "layers": lambda: _save(ANSWERS / "layers.json", layer_cases()),
    }
    for name in jobs if argv == ["all"] else argv:
        jobs[name]()


if __name__ == "__main__":
    main(sys.argv[1:])
