"""The interpreter against Python itself: each snippet is run by both, and must return the same thing."""

import textwrap

import pytest

from rune.nn.interp import Interp
from rune.nn.project import Project
from rune.nn.values import raw

HEAD = """
import copy, itertools, math, operator
from collections import OrderedDict
from dataclasses import dataclass, field
from functools import partial, reduce
"""

# Each is the body of a function.
SNIPPETS = {
    "loops": """
        out = []
        for i in range(10):
            if i == 2:
                continue
            if i > 5:
                break
            out.append(i)
        else:
            out.append("never")
        for i in range(8, 0, -3):
            out.append(i)
        else:
            out.append("done")
        n = 0
        while True:
            n += 1
            if n % 2:
                continue
            if n > 6:
                break
            out.append(-n)
        return out""",
    "returning from inside loops": """
        def find(rows, want):
            for row in rows:
                for cell in row:
                    if cell == want:
                        return row
            while rows:
                return "nothing"
        return find([[1, 2], [3, 4]], 3), find([[1]], 9)""",
    "try, with and del": """
        out = {"a": 1, "b": 2}
        try:
            raise ValueError("no")
        except ValueError:
            out["caught"] = True
        finally:
            out["last"] = 1
        try:
            out["fine"] = 2
        except KeyError:
            out["fine"] = 3
        else:
            out["else"] = 4
        del out["a"]
        x = [1, 2, 3]
        del x[0]
        return out, x""",
    "lists are shared, not copied": """
        a = [1]
        b = a
        b += [2]
        b.append(3)
        c = a + [4]
        c.insert(0, 0)
        d = list(c)
        d.reverse()
        d.pop()
        d.extend((7, 8))
        return a, b, c, d, d.pop(0), d.index(7), (1, 1, 2).count(1), a.copy() is a""",
    "unpacking": """
        a, (b, *c), d = 1, (2, 3, 4), 5
        first, *middle, last = range(6)
        x = y = [0]
        y.append(1)
        (m, n), k = (1, 2), [3]
        return a, b, c, d, first, middle, last, x, m, n, k, [*c, *middle], (*c,), {**{"p": 1}, "q": 2}""",
    "comprehensions": """
        grid = [[i * j for j in range(3)] for i in range(3)]
        flat = [v for row in grid for v in row if v if v % 2 == 0]
        table = {k: len(k) for k in ("a", "bb", "ccc")}
        return grid, flat, table, sum(i * i for i in range(5)), sorted({1, 2, 2, 3})""",
    "dictionaries": """
        d = dict(a=1, b=2)
        d.update({"c": 3}, e=5)
        d.setdefault("f", []).append(6)
        d2 = OrderedDict([("x", 1), ("y", 2)])
        d2["z"] = d.pop("a")
        return d, d2, d.get("no"), d.get("no", 7), d.pop("no", 8), list(d.keys()), list(d2.values()), \
            [(k, v) for k, v in d2.items()], "b" in d, "q" not in d, {"m": 1} | {"n": 2}, len(d), d.copy() == d""",
    "strings": """
        name = "block"
        return (
            "%s_%d" % (name, 3), "{}-{:02d}".format(name, 7), f"{name}{1 + 1}", f"{0.5:.2f} {name!r}", name.upper(),
            "a.b.c".split("."), "/".join(["x", "y"]), name.replace("b", "c"), name[1:3], name[-1], "lo" in name,
            name.startswith("bl"), "  x ".strip(), [c for c in "ab"], "a" * 3, "n" + str(4), "conv2d".endswith("2d"))""",
    "numbers": """
        return (
            7 // 2, -7 // 2, -7 % 3, 7 / 2, 2**5, int(3.9), int("12"), float(2), round(2.567, 1), abs(-3), divmod(17, 5),
            pow(2, 3), min(3, 1, 2), max([4, 9, 2]), sum([1, 2, 3]), sum([[1], [2]], []), math.sqrt(16), math.ceil(2.1),
            math.floor(-2.1), math.prod([2, 3, 4]), math.pi > 3, 5 & 3, 5 | 3, 1 << 4, ~5, -(-2), 10 >> 1, 6 ^ 3)""",
    "truth": """
        a = None
        b = [] or "empty"
        c = 0 and 1 / 0
        d = "yes" if a is None else "no"
        return (b, c, d, not a, 1 < 2 < 3, 1 < 2 > 5, a is not None, a == None, bool([0]), bool({}), all([1, 2]),
            any([0, ""]), all([]), any([0, 3]), 1 == 1.0, "a" != "b", (n := 4) + n)""",
    "functions": """
        def f(a, b=2, *rest, c, d=4, **more):
            return a, b, rest, c, d, more
        def outer(k):
            def inner(x):
                return x * k
            return inner
        double = outer(2)
        add = lambda x, y=10: x + y
        def fact(n):
            return 1 if n < 2 else n * fact(n - 1)
        args, kw = (1, 2, 3), {"c": 5, "z": 6}
        return f(*args, **kw), f(1, c=0), double(21), add(1), add(1, y=2), fact(5), partial(add, y=1)(5), partial(f, 1, c=2)(9)""",
    "iterating": """
        pairs = list(zip([1, 2, 3], "ab"))
        return (pairs, list(enumerate("xy", 1)), list(reversed([1, 2])), sorted([3, 1, 2]), list(map(str, [1, 2])),
            list(filter(None, [0, 1, 2])), next(iter([5, 6])), list(itertools.chain([1], (2,), [3])), tuple([1, 2]),
            reduce(operator.mul, [2, 3, 4], 1), reduce(lambda a, b: a + b, [1, 2]), [x for x in {"a": 1}], len(range(5)))""",
    "generators": """
        def up_to(n):
            i = 0
            while i < n:
                yield i
                i += 1
        def pairs(xs):
            for a in xs:
                for b in xs:
                    if a < b:
                        yield a, b
        return list(up_to(4)), [p for p in pairs([1, 2, 3])], sum(up_to(5))""",
    "slices": """
        x = list(range(10))
        k = slice(1, 7, 2)
        return x[2:5], x[:-2], x[-3:], x[::3], x[::-1], x[k], (1, 2, 3)[1:], x[1], x[-1]""",
    "classes": """
        class Base:
            kind = "base"
            sizes = [1, 2]
            def __init__(self, n=1):
                self.n = n
                self.setup()
            def setup(self):
                self.made = [self.kind] * self.n
            @property
            def double(self):
                return self.n * 2
            @classmethod
            def of(cls, n):
                return cls(n + 1)
            @staticmethod
            def plain(x):
                return x + 1
            def __call__(self, x):
                return x * self.n
        class Child(Base):
            kind = "child"
            def __init__(self, *args, extra=0, **kwargs):
                super().__init__(*args, **kwargs)
                self.extra = extra
            def setup(self):
                super(Child, self).setup()
                self.made.append("more")
        c = Child(2, extra=5)
        d = Child.of(2)
        return (c.made, c.double, c.extra, c(10), d.n, d.kind, Base.plain(1), c.plain(2), Base.kind, isinstance(c, Base),
            isinstance(Base(), Child), issubclass(Child, Base), type(c) is Child, c.__class__.__name__, hasattr(c, "extra"),
            hasattr(c, "nope"), getattr(c, "nope", 3), getattr(c, "n"), callable(c.setup), Child.sizes is Base.sizes)""",
    "the order bases are searched": """
        class A:
            def who(self): return ["A"]
        class B(A):
            def who(self): return ["B"] + super().who()
        class C(A):
            def who(self): return ["C"] + super().who()
        class D(B, C):
            def who(self): return ["D"] + super().who()
        return D().who()""",
    "dataclasses": """
        @dataclass
        class Inner:
            act: str = "relu"
        @dataclass
        class Config:
            n: int
            width: int = 4
            layers: list = field(default_factory=lambda: [1, 2])
            inner: Inner = field(default_factory=Inner)
            rate: float = field(default=0.5)
            def __post_init__(self):
                self.hidden = self.width * self.n
        @dataclass
        class Wide(Config):
            width: int = 8
        a, b = Config(3), Wide(n=2, layers=[])
        a.layers.append(3)
        return a.hidden, a.layers, a.inner.act, a.rate, b.width, b.hidden, b.layers, Config(1).layers""",
    "attributes by name": """
        class Box:
            pass
        b = Box()
        for i, name in enumerate(["x", "y"]):
            setattr(b, f"at_{name}", i)
        b.d = {}
        b.d["k"] = b.at_y
        b.at_x += 5
        c = copy.deepcopy(b)
        c.d["k"] = 9
        del b.at_y
        return b.at_x, b.d, c.d, hasattr(b, "at_y"), c.at_y, getattr(b, "at_" + "x")""",
    "types": """
        def kind(v):
            if isinstance(v, bool):
                return "bool"
            if isinstance(v, (int, float)):
                return "number"
            if isinstance(v, (list, tuple)):
                return "list"
            return "other"
        return [kind(v) for v in (True, 3, 2.5, [1], (1,), "s", None, {})]""",
}


def by_python(body: str):
    scope: dict = {}
    exec(HEAD + "def snippet():" + textwrap.indent(textwrap.dedent(body), "    ") + "\nout = snippet()\n", scope)
    return scope["out"]


def by_us(body: str):
    project = Project(
        {"m.py": HEAD + "def snippet():" + textwrap.indent(textwrap.dedent(body), "    ") + "\nout = snippet()\n"}
    )
    file = project.file("m.py")
    assert file
    interp = Interp(project)
    value = interp.top_level(file, "out")
    assert (interp.gaps, interp.unsettled) == ([], {})
    return raw(value)


@pytest.mark.parametrize("what", SNIPPETS)
def test_same_as_python(what):
    assert by_us(SNIPPETS[what]) == by_python(SNIPPETS[what])
