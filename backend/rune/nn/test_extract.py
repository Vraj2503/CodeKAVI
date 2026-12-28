"""The reader of neural networks. That its records are right is checked against PyTorch, in frontend/lib/nn/__tests__:
the records there come from here, and the first test below keeps them current."""

import json
import time

import pytest

from rune.nn import RepoFiles, extract, extract_models, models_to_draw
from rune.nn.bench.__main__ import FIXTURES, FORMAT, MODELS, RECORDS, fixture, patterns, sources
from rune.nn.ir import NNModel

HEAD = "import torch\nimport torch.nn as nn\nimport torch.nn.functional as F\n"


def read(source: str, **others: str) -> list[dict]:
    """The models in one file, `model.py`, with other files beside it."""
    files = {"model.py": HEAD + source} | {f"{name}.py": text for name, text in others.items()}
    return extract_models(files, only="model.py")


@pytest.mark.parametrize("name", MODELS)
def test_the_frontends_records_are_current(name):
    """After a change here: python -m rune.nn.bench, then run the frontend's lib/nn tests."""
    assert json.loads((RECORDS / f"{name}.json").read_text(encoding="utf-8")) == json.loads(json.dumps(fixture(name)))


def test_the_frontends_pattern_records_are_current():
    saved = json.loads((RECORDS / "patterns.json").read_text(encoding="utf-8"))
    assert saved == json.loads(json.dumps(patterns()))


def test_the_format_is_locked():
    """Saved analyses and the browser both read it. To change it, change ir.py and frontend/lib/nn/ir.ts together,
    raise ir_version if older records can't be read any more, then run python -m rune.nn.bench format."""
    assert json.loads(FORMAT.read_text(encoding="utf-8")) == NNModel.model_json_schema()


# ── Where values come from ─────────────────────────────────────────────


def test_every_value_says_where_it_came_from():
    nodes = fixture("nanogpt")["nodes"]
    source = (FIXTURES / "nanogpt" / "model.py.txt").read_text(encoding="utf-8").splitlines()

    width = nodes["transformer.wte"]["args"]["embedding_dim"]
    assert (width["v"], width["src"], width["text"]) == (768, "config", "config.n_embd")
    assert "n_embd: int = 768" in source[width["at"]["line"] - 1]

    mlp = nodes["transformer.h.0.mlp.c_fc"]["args"]
    assert mlp["out_features"] == {
        "v": 3072,
        "src": "computed",
        "text": "4 * config.n_embd",
        "expr": {"op": "*", "args": [4, {"sym": "config.n_embd"}]},
    }
    # Given nowhere in the repo, so PyTorch's own default.
    assert nodes["transformer.h.0.mlp.gelu"]["args"]["approximate"] == {"v": "none", "src": "default"}
    assert nodes["transformer.h.0"]["repeat"]["count"] == {"v": 12, "src": "config", "expr": {"sym": "config.n_layer"}}


def test_an_input_size_from_a_crop_is_called_inferred():
    spec = fixture("resnet18")["inputs"][0]
    assert spec["shape"][1] == {"v": 3, "src": "code"}
    assert spec["shape"][2]["src"] == "inferred"
    assert "crop_size=224" in spec["basis"]


def test_a_setting_that_picks_the_structure_cant_be_edited():
    settings = fixture("nanogpt")["symbols"]
    assert settings["config.vocab_size"]["editable"] and settings["config.n_layer"]["editable"]
    assert not settings["config.bias"]["editable"]  # it decides whether a parameter exists


# ── What can't be known ────────────────────────────────────────────────


def test_a_size_given_only_when_the_code_runs_stays_unknown():
    (model,) = read("""
class Net(nn.Module):
    def __init__(self, vocab, width=8):
        super().__init__()
        self.emb = nn.Embedding(vocab, width)
        self.out = nn.Linear(width, vocab * 2)
    def forward(self, ids):
        return self.out(self.emb(ids))
""")
    assert model["nodes"]["emb"]["args"]["num_embeddings"] == {
        "src": "unknown",
        "text": "vocab",
        "expr": {"sym": "arg.vocab"},
    }
    assert model["nodes"]["out"]["args"]["out_features"]["expr"] == {"op": "*", "args": [{"sym": "arg.vocab"}, 2]}
    assert model["symbols"]["arg.vocab"]["value"] == {"src": "unknown"}
    assert model["nodes"]["out"]["args"]["in_features"]["v"] == 8


def test_a_choice_made_when_the_code_runs_keeps_its_options():
    (model,) = read("""
import sys
class Net(nn.Module):
    def __init__(self):
        super().__init__()
        if sys.argv[1] == "gray":
            channels = 1
        else:
            channels = 3
        self.conv = nn.Conv2d(channels, 8, 3)
    def forward(self, x):
        return self.conv(x)
""")
    channels = model["nodes"]["conv"]["args"]["in_channels"]
    assert channels == {"src": "unknown", "text": "channels", "candidates": [1, 3]}


def net(init: str = "pass", forward: str = "return self.a(x)", above: str = "", bases: str = "nn.Module") -> dict:
    """One small model: extra lines for its __init__ and its forward, and code above the class."""
    (model,) = read(f"""
import os
from elsewhere import load, Loss, Base, wrap
{above}
class Net({bases}):
    def __init__(self):
        super().__init__()
        self.a = nn.Linear(4, 4)
        self.b = nn.ModuleList([nn.Linear(4, 4)])
        {init}
    def forward(self, x):
        {forward}
""")
    return model


# Each leaves something out that could be part of the model.
LOST = {
    "a loop over something unknown": {"init": "for d in load(): self.b.append(nn.Linear(4, d))"},
    "a loop that skips some, over something unknown": {
        "init": "for d in load():\n            if d.skip: continue\n            self.b.append(nn.Linear(4, 4))"
    },
    "a list made from something unknown": {"init": "self.c = nn.ModuleList([nn.Linear(4, 4) for d in load()])"},
    "a list kept by an unknown test": {
        "init": "self.c = nn.ModuleList([nn.Linear(4, d) for d in (1, 2) if load(d)])",
    },
    "a list extended by something unknown": {"init": "self.b.extend(load())"},
    "a list added to something unknown": {"init": "m = []; m += load(); self.c = nn.Sequential(*m)"},
    "a while loop with an unknown test": {"init": "while load(): self.b.append(nn.Linear(4, 4))"},
    "an unknown test": {"forward": "return self.a(x) if x is None else self.f(x)", "init": "self.f = load()"},
    "a test on the environment": {
        "forward": "if os.environ['FAST']:\n            return self.a(x)\n        return self.b[0](self.a(x))",
    },
    "a test on the input's size": {
        "forward": "if x.shape[1] > 4:\n            x = self.a(x)\n        return self.a(x)"
    },
    "a loop as long as the input": {
        "forward": "for t in range(x.shape[1]):\n            x = self.a(x)\n        return x",
    },
    "a loop over the input": {"forward": "out = [self.a(row) for row in x]\n        return torch.stack(out)"},
    "unknown settings": {"init": "self.c = nn.Linear(4, 4, **load())"},
    "a layer with an unknown name": {"init": "setattr(self, load(), nn.Linear(4, 4))"},
    "a layer added under an unknown name": {"init": "self.add_module(load(), nn.Linear(4, 4))"},
    "a layer in an unknown place": {"init": "self.b[load()] = nn.Linear(4, 9)"},
    "a layer changed by code outside the repo": {"init": "wrap(self.a)"},
    "torch changing a layer": {"init": "nn.utils.weight_norm(self.a)"},
    "something from outside that may have weights": {"init": "self.loss = Loss()"},
    "a base class from outside": {"bases": "Base, nn.Module"},
    "a layer from outside": {"init": "self.f = Loss()", "forward": "return self.f(x)"},
    "writing into a tensor": {"forward": "y = self.a(x)\n        x[:, 0] = y[:, 0]\n        return x"},
    "an unknown number of pieces": {"forward": "return torch.cat(self.a(x).split(2, dim=1), dim=1)"},
    "adding something unknown": {"init": "self.f = load()", "forward": "return self.a(x) + self.f"},
    "an input changed in place by a part, then used again": {
        "init": "self.c = nn.Sequential(nn.ReLU(inplace=True), nn.Linear(4, 4))",
        "forward": "return self.c(x) + x",
    },
    "a match statement": {"init": "match load():\n            case 1: self.c = nn.Linear(4, 4)"},
    "an answer that isn't followed": {"forward": "return load(self.a(x)).last"},
}


@pytest.mark.parametrize("what", LOST)
def test_a_model_that_may_not_be_whole_says_so(what):
    assert net(**LOST[what])["gaps"], what


# None of these can change the model, though the reader can't tell which way they go.
HARMLESS = {
    "starting the weights": {
        "init": "for n, p in self.named_parameters():\n            if n.endswith('w'): nn.init.ones_(p)"
    },
    "starting the weights with apply": {
        "init": "self.apply(self.start)",
        "above": "",
        "forward": "return self.a(x)\n    def start(self, m):\n        if load(): nn.init.ones_(m.weight)",
    },
    "stopping on a bad input": {"forward": "if x.shape[1] != 4: raise ValueError('size')\n        return self.a(x)"},
    "stopping on a bad setting": {"init": "if load() > 3: raise ValueError('too big')"},
    "printing": {"init": "if load(): print('hello', self.a)"},
    "counting the weights": {"init": "self.size = sum(p.numel() for p in self.parameters())"},
    "the same layers either way": {"init": "if load(): self.c = nn.ReLU()\n        else: self.c = nn.ReLU()"},
    "how the model is run": {"forward": "if torch.jit.is_scripting(): return x\n        return self.a(x)"},
}


@pytest.mark.parametrize("what", HARMLESS)
def test_a_question_that_doesnt_matter_isnt_a_gap(what):
    assert net(**HARMLESS[what])["gaps"] == [], what


def test_a_gap_says_where():
    (gap,) = net(init="for d in load(): self.b.append(nn.Linear(4, d))")["gaps"]
    assert gap == "model.py:13: the code doesn't say what `load()` holds"


def test_a_model_with_no_forward_isnt_taken_for_a_sequence():
    (model,) = read("""
class Net(nn.Module):
    def __init__(self):
        super().__init__()
        self.a, self.b = nn.Linear(4, 4), nn.Linear(4, 4)
    def encode(self, x):
        return self.a(x)
""")
    assert model["gaps"] and not model["nodes"][""].get("flow")


def test_a_layer_from_outside_the_repo_is_a_step_with_nothing_claimed():
    (model,) = read("""
from fancy import SparseAttention
class Net(nn.Module):
    def __init__(self):
        super().__init__()
        self.att = SparseAttention(8)
        self.out = nn.Linear(8, 8)
    def forward(self, x):
        return x + self.out(self.att(x))
""")
    step = model["nodes"]["att_1"]
    assert (step["category"], step.get("args")) == ("unknown", None)
    assert [e["dst"] for e in model["nodes"][""]["flow"]] == ["att_1", "out", "add_1", "add_1", "@out:0"]


def test_a_stack_of_unknown_height_is_still_a_stack():
    (model,) = read("""
class Net(nn.Module):
    def __init__(self, depth):
        super().__init__()
        self.layers = nn.ModuleList([nn.Linear(8, 8) for _ in range(depth)])
    def forward(self, x):
        for layer in self.layers:
            x = layer(x)
        return x
""")
    assert model["nodes"]["layers.0"]["repeat"] == {
        "count": {"src": "unknown", "expr": {"sym": "arg.depth"}},
        "names": ["0"],
    }


# ── Links ──────────────────────────────────────────────────────────────


def test_two_branches_of_equal_length_are_not_a_residual():
    (model,) = read("""
class Net(nn.Module):
    def __init__(self):
        super().__init__()
        self.a, self.b = nn.Linear(4, 4), nn.Linear(4, 4)
    def forward(self, x):
        y = self.a(x) + self.b(x)
        return y + x
""")
    marks = [(e["src"], e["dst"]) for e in model["nodes"][""]["flow"] if e.get("residual")]
    assert marks == [("@in:0", "add_2")]


def test_the_code_is_what_decides():
    """The record follows the source: take the shortcut out of ResNet's block and it's gone from every block."""
    path, _ = MODELS["resnet18"]
    repo = sources("resnet18")
    without = repo | {path: repo[path].replace("        out += identity\n", "", 1)}
    before, after = (extract_models(files, only=path)[0]["nodes"] for files in (repo, without))
    assert sum(e.get("residual", False) for n in before.values() for e in n.get("flow", [])) == 7  # one stands for two
    assert not any(e.get("residual") for n in after.values() for e in n.get("flow", []))


# ── Across files, and files that can't be read ─────────────────────────


def test_imports_reach_the_repos_other_files():
    (model,) = read(
        "from blocks import Block as B, WIDTH\n"
        "class Net(nn.Module):\n"
        "    def __init__(self):\n"
        "        super().__init__()\n"
        "        self.b = B(WIDTH)\n"
        "    def forward(self, x):\n"
        "        return self.b(x)\n",
        blocks=HEAD + "from sizes import *\n"
        "class Block(nn.Module):\n"
        "    def __init__(self, w):\n"
        "        super().__init__()\n"
        "        self.lin = nn.Linear(w, w)\n"
        "    def forward(self, x):\n"
        "        return self.lin(x)\n",
        sizes="WIDTH = 2 ** 5\n",
    )
    assert model["nodes"]["b.lin"]["args"]["in_features"]["v"] == 32


def test_a_file_that_isnt_python_costs_only_itself():
    good = (
        "class Net(nn.Module):\n    def __init__(self):\n        super().__init__()\n        self.l = nn.Linear(2, 2)\n"
    )
    models = extract_models({"broken.py": "def (:\n", "null.py": "\0", "good.py": HEAD + good})
    assert [m["name"] for m in models] == ["Net"]


HOSTILE = {
    "a loop with no end": "n = 1\n        while True:\n            n += 1",
    "a huge range": "for i in range(10 ** 9):\n            self.x = i",
    "loops in loops": "for a in range(4000):\n            for b in range(4000):\n                self.x = a * b",
    "a huge power": "self.x = 10 ** 10 ** 10",
    "a huge string": "self.x = 'a' * 10 ** 10",
    "a huge list": "self.x = [0] * 10 ** 10",
    "a wide format": "self.x = '%1000000000d' % 1, f'{1:1000000000}', '{:{}}'.format(1, 10 ** 9)",
    "a function calling itself": "f = lambda g: g(g)\n        self.x = f(f)",
    "a huge shift": "self.x = 1 << 10 ** 10",
    "numbers that keep growing": "n = 3\n        for i in range(1000):\n            n = n * n",
    "strings that keep growing": "s = 'ab'\n        for i in range(1000):\n            s = s + s",
    "lists that keep growing": "s = [1]\n        for i in range(1000):\n            s = s + s",
    "layers without number": "self.m = nn.ModuleList([nn.ModuleList([nn.ReLU() for _ in range(4000)]) for _ in range(4000)])",
}


@pytest.mark.parametrize("what", HOSTILE)
def test_code_meant_to_hang_or_fill_memory_is_given_up_on(what):
    started = time.perf_counter()
    read(f"""
class Net(nn.Module):
    def __init__(self):
        super().__init__()
        self.lin = nn.Linear(2, 2)
        {HOSTILE[what]}
    def forward(self, x):
        return self.lin(x)
""")
    assert time.perf_counter() - started < 4


def test_nothing_in_the_repo_is_run(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    read("""
open("touched", "w").write("x")
__import__("os").system("echo > touched")
class Net(nn.Module):
    def __init__(self):
        super().__init__()
        exec("open('touched', 'w')")
        self.lin = nn.Linear(2, 2)
    def forward(self, x):
        open("touched", "w")
        return self.lin(x)
""")
    assert not (tmp_path / "touched").exists()


# ── How big the input is ───────────────────────────────────────────────

CONV = """
class Net(nn.Module):
    def __init__(self):
        super().__init__()
        self.conv = nn.Conv2d(3, 8, 3)
    def forward(self, x):
        return self.conv(x)
"""


def side(source: str = "", **others: str) -> int | None:
    """The image height a model is given, going by the rest of its file and the files beside it."""
    (model,) = read(CONV + source, **others)
    return model["inputs"][0]["shape"][2].get("v")


def test_the_size_of_images_comes_from_what_the_code_feeds_the_model():
    assert side() is None
    assert side("Net()(torch.randn(1, 3, 32, 32))") == 32
    assert side("Net()(torch.zeros((2, 3, 64, 64)))") == 64
    assert side("summary(Net(), input_size=(3, 48, 48))") == 48
    assert side("crop = T.Compose([T.Resize(256), T.RandomResizedCrop(224)])") == 224  # the crop comes last
    assert side(train="data = datasets.CIFAR10('.')") == 32


def test_evidence_about_images_that_doesnt_fit_or_agree_is_no_evidence():
    assert side("Net()(torch.randn(1, 1, 28, 28))") is None  # one channel, and the model takes three
    assert side("rnn = nn.LSTM(input_size=28, hidden_size=8)") is None
    assert side("a = T.CenterCrop(224)", train="b = T.CenterCrop(32)") == 224  # its own file knows better
    assert side(train="a = T.CenterCrop(224)", test="b = T.CenterCrop(32)") is None


def test_a_linear_layer_first_means_plain_vectors_only_if_nothing_could_tell():
    layers = "self.a, self.b = nn.Linear(4, 4), nn.Linear(4, 2)"
    for forward, layout in [
        ("return self.b(F.relu(self.a(x)))", "NC"),
        ("return self.b(self.a(x) @ self.a(x).transpose(-1, -2))", "unknown"),  # there may be tokens too
    ]:
        assert net(init=layers, forward=forward)["inputs"][0]["layout"] == layout


# ── What the app keeps ─────────────────────────────────────────────────


def test_the_app_keeps_models_it_can_size_each_classs_first_one_first():
    many = HEAD + CONV.replace("self):", "self, width=8):").replace("3, 8, 3", "3, width, 3")
    many += "def small():\n    return Net(4)\ndef large():\n    return Net(16)\nx = torch.randn(1, 3, 32, 32)\n"
    other = HEAD + CONV.replace("Net", "Other") + "x = torch.randn(1, 3, 32, 32)\n"
    unsized = HEAD + CONV.replace("Net", "Unsized").replace("self):", "self, width):").replace("3, 8, 3", "3, width, 3")
    partly = HEAD + CONV.replace("Net", "Partly").replace("super().__init__()", "super().__init__(); exec(load())")
    partly = partly.replace("return self.conv(x)", "return mystery(self.conv(x))") + "x = torch.randn(1, 3, 32, 32)\n"
    files = {
        "a/many.py": many,
        "b/other.py": other,
        "c/unsized.py": unsized,
        "d/partly.py": partly,
        "e/notes.py": "x =",
    }
    kept = models_to_draw(files, list(files))
    assert [(m["name"], m["configuration"]["label"]) for m in kept] == [
        ("Net", "small"),
        ("Other", "Other"),
        ("Net", "large"),
    ]


def test_the_app_stops_reading_when_its_time_is_up(monkeypatch):
    monkeypatch.setattr(extract, "MAX_REPO_SECONDS", -1)
    assert models_to_draw({"net.py": HEAD + CONV + "x = torch.randn(1, 3, 32, 32)\n"}, ["net.py"]) == []


def test_a_repos_files_come_from_memory_or_disk(tmp_path):
    (tmp_path / "a.py").write_text("on disk", encoding="utf-8")
    files = RepoFiles(str(tmp_path), ["a.py", "b.py"], {"b.py": "in memory", "secret.py": "not listed"})
    assert dict(files) == {"a.py": "on disk", "b.py": "in memory"}
    assert "secret.py" not in files


def test_a_formula_that_keeps_doubling_is_dropped_and_its_value_kept():
    (model,) = read("""
class Net(nn.Module):
    def __init__(self, n=1):
        super().__init__()
        for _ in range(60):
            n = n + n
        self.lin = nn.Linear(n, 2)
    def forward(self, x):
        return self.lin(x)
""")
    assert model["nodes"]["lin"]["args"]["in_features"] == {"v": 2**60, "src": "computed", "text": "n"}
    assert len(json.dumps(model)) < 3000
