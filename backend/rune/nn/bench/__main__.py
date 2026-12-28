"""Records models for the frontend, where they're checked against PyTorch's answers.

python -m rune.nn.bench                          the fixtures, for the frontend's tests and dev page
python -m rune.nn.bench REPO FILE LABEL OUT      one model of a repo on disk: its file, and which configuration
    python -m rune.nn.bench format                   the record's format, after changing ir.py on purpose
"""

import json
import sys
from pathlib import Path
from typing import Any

from rune.nn import extract_models
from rune.nn.ir import NNModel

FIXTURES = Path(__file__).parent / "fixtures"
RECORDS = Path(__file__).parents[4] / "frontend" / "lib" / "nn" / "__fixtures__" / "bench"
FORMAT = RECORDS.parent / "format.json"
# folder: file, configuration
MODELS = {"nanogpt": ("model.py", "GPTConfig defaults"), "resnet18": ("torchvision/models/resnet.py", "resnet18")}


def read(files: dict[str, str], file: str, label: str) -> dict[str, Any]:
    found = {m["configuration"]["label"]: m for m in extract_models(files, only=file)}
    if label not in found:
        raise LookupError(f"{label} isn't among the models read from {file}: {sorted(found)}")
    return found[label]


def patterns() -> dict[str, dict[str, Any]]:
    """Every model in patterns.py.txt."""
    source = (FIXTURES / "patterns.py.txt").read_text(encoding="utf-8")
    return {m["configuration"]["label"]: m for m in extract_models({"patterns.py": source}, only="patterns.py")}


def fixture(name: str) -> dict[str, Any]:
    """A model read with the files of its repo that it needs, which are kept as .py.txt."""
    return read(sources(name), *MODELS[name])


def sources(name: str) -> dict[str, str]:
    kept = (FIXTURES / name).rglob("*.py.txt")
    return {p.relative_to(FIXTURES / name).as_posix().removesuffix(".txt"): p.read_text(encoding="utf-8") for p in kept}


def dump(record: dict[str, Any]) -> str:
    """One node a line, so a change in the extractor shows up as the lines it touched."""
    nodes = ",\n".join(f"  {json.dumps(k)}: {json.dumps(v, ensure_ascii=False)}" for k, v in record["nodes"].items())
    rest = [f" {json.dumps(k)}: {json.dumps(v, ensure_ascii=False)}" for k, v in record.items() if k != "nodes"]
    return "{\n" + ",\n".join([*rest, f' "nodes": {{\n{nodes}\n }}']) + "\n}\n"


def main(argv: list[str]) -> None:
    if argv == ["format"]:
        text = json.dumps(NNModel.model_json_schema(), indent=1, sort_keys=True)
        FORMAT.write_text(text + "\n", encoding="utf-8", newline="\n")
        return
    if argv:
        repo, file, label, out = argv
        files = {p.relative_to(repo).as_posix(): p.read_text(encoding="utf-8") for p in Path(repo).rglob("*.py")}
        Path(out).write_text(dump(read(files, file, label)), encoding="utf-8", newline="\n")
        return
    RECORDS.mkdir(parents=True, exist_ok=True)
    for name in MODELS:
        text = dump(fixture(name))
        (RECORDS / f"{name}.json").write_text(text, encoding="utf-8", newline="\n")
        print(f"{name}: {len(text):,} characters")
    rows = ",\n".join(f" {json.dumps(k)}: {json.dumps(v, ensure_ascii=False)}" for k, v in patterns().items())
    (RECORDS / "patterns.json").write_text(f"{{\n{rows}\n}}\n", encoding="utf-8", newline="\n")


if __name__ == "__main__":
    main(sys.argv[1:])
