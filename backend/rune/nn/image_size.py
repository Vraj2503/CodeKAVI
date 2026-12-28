"""How big the images are that a model takes, going by the code around it.

A convolutional network rarely says: its layers take any size. What feeds it does. The nearest evidence wins, the
model's own file before its folder before the rest of the repo, and evidence that disagrees counts for nothing.
"""

import ast
import posixpath
from collections.abc import Iterable, Iterator

from rune.nn.project import Project, SourceFile

SETTINGS = ("image_size", "img_size", "input_size", "crop_size", "resolution")
MAX_FILES = 200  # a repo with more than this has no one size
_TENSORS = {"randn", "rand", "zeros", "ones"}
_CROPS = {"RandomCrop", "CenterCrop", "RandomResizedCrop"}
_DATASETS = {
    "CIFAR10": (3, 32), "CIFAR100": (3, 32), "SVHN": (3, 32), "STL10": (3, 96), "MNIST": (1, 28),
    "FashionMNIST": (1, 28), "KMNIST": (1, 28),
}  # fmt: skip

Size = tuple[int, int]  # height, width
Sign = tuple[int, int | None, Size, str, str, int]  # how telling (0 is most), channels, size, as written, file, line


def image_size(project: Project, file: SourceFile, channels: int | None) -> tuple[Size, str, str, int] | None:
    """The size, the code that says so, and where. None when nothing does, or when it's said in two ways."""
    folder = posixpath.dirname(file.path)
    beside = [path for path in project.listed if posixpath.dirname(path) == folder]
    everywhere = project.listed if len(project.listed) <= MAX_FILES else []
    for paths in ([file.path], beside, everywhere):
        signs = [s for s in _signs(project, paths) if channels is None or s[1] in (None, channels)]
        best = [s for s in signs if s[0] == min(s[0] for s in signs)]
        if best:
            _, _, size, text, path, line = best[0]
            return (size, text, path, line) if len({s[2] for s in best}) == 1 else None
    return None


def _signs(project: Project, paths: Iterable[str]) -> Iterator[Sign]:
    for path in paths:
        if path not in project.signs and not project.out_of_time():
            file = project.file(path)
            project.signs[path] = list(_read(file)) if file else []
        yield from project.signs.get(path, [])


def _read(file: SourceFile) -> Iterator[Sign]:
    for n in ast.walk(file.tree):
        if not isinstance(n, ast.Call):
            continue
        name = n.func.attr if isinstance(n.func, ast.Attribute) else n.func.id if isinstance(n.func, ast.Name) else ""
        text = file.text(n, 60)
        for k in n.keywords if name not in ("LSTM", "GRU", "RNN") else ():  # their input_size is a width
            if k.arg in SETTINGS and (size := _size([k.value])):
                yield 0, None, size, f"{k.arg}={file.text(k.value)}", file.path, k.value.lineno
        if name in _TENSORS:
            dims = n.args[0].elts if n.args and isinstance(n.args[0], ast.Tuple | ast.List) else n.args
            channels = _whole(dims[1]) if len(dims) == 4 else None
            if channels in (1, 3) and (size := _size(dims[2:])):
                yield 0, channels, size, text, file.path, n.lineno
        elif name in _CROPS and (size := _size(n.args[:1])):
            yield 1, None, size, text, file.path, n.lineno
        elif name == "Resize" and (size := _size(n.args[:1])):
            yield 2, None, size, text, file.path, n.lineno
        elif name in _DATASETS:
            channels, side = _DATASETS[name]
            yield 3, channels, (side, side), name, file.path, n.lineno


def _whole(node: ast.expr) -> int | None:
    return node.value if isinstance(node, ast.Constant) and type(node.value) is int else None


def _size(nodes: list[ast.expr]) -> Size | None:
    """32, (32, 32), (3, 32, 32) or two separate numbers, as a height and a width."""
    if len(nodes) == 1 and isinstance(nodes[0], ast.Tuple | ast.List):
        nodes = nodes[0].elts[-2:]
    sides = [_whole(n) for n in nodes]
    if len(sides) == 1:
        sides *= 2
    return (sides[0], sides[1]) if len(sides) == 2 and sides[0] and sides[1] else None
