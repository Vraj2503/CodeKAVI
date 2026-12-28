"""Neural networks from an analysis to the NN view: both readers get whole files, and the view gets what they found."""

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from rune import limiter
from rune.auth import verify_supabase_token
from rune.cache import AnalysisCache
from rune.routes import analyze, visualize
from rune.routes.dependencies import get_cache
from rune.traverser import traverse_repo

# The class starts past the first 4KB, which is all the analysis keeps of a file by the time models are read.
NET = (
    "import torch.nn as nn\n"
    + ("# " + "-" * 77 + "\n") * 60
    + """
class Net(nn.Module):
    def __init__(self, classes=10):
        super().__init__()
        self.conv = nn.Conv2d(3, 8, 3, padding=1)
        self.pool = nn.AdaptiveAvgPool2d(1)
        self.fc = nn.Linear(8, classes)

    def forward(self, x):
        return self.fc(self.pool(self.conv(x)).flatten(1))
"""
)
TRAIN = "from torchvision import transforms\nfrom net import Net\n\ncrop = transforms.RandomCrop(32, padding=4)\n"


@pytest.fixture
def cache():
    made = AnalysisCache()
    made._redis_available = made._supabase_available = False
    return made


@pytest.mark.asyncio
@pytest.mark.parametrize("loaded", [True, False], ids=["in memory", "on disk"])
async def test_an_analysis_reads_networks_from_whole_files(tmp_path, monkeypatch, cache, loaded):
    (tmp_path / "net.py").write_text(NET, encoding="utf-8")
    (tmp_path / "train.py").write_text(TRAIN, encoding="utf-8")
    monkeypatch.setattr(analyze, "save_fingerprints", lambda *_: None)
    repo = traverse_repo(str(tmp_path))
    contents = {f.path: f.content for f in repo.files if f.content is not None} if loaded else {}
    for f in repo.files:
        f.content = None  # as the analyze route leaves them

    clone = {"clone_path": str(tmp_path), "commit_sha": "abc123"}
    async for stage, _, _, data in analyze._run_pipeline("repo", clone, repo, contents, {}, cache):
        if stage == "__result__":
            result = data

    assert "Net" in [m["name"] for m in result.nn_models]
    (record,) = result.nn_records
    assert (record["name"], record["gaps"]) == ("Net", [])
    height = record["inputs"][0]["shape"][2]
    assert (height["v"], height["src"]) == (32, "inferred")  # from the crop in train.py


def test_the_view_gets_the_records(cache):
    def answer(record: dict, query: str = "") -> dict:
        cache.set("repo", {"repo_name": "r", "owner": "o", "owner_user_id": "me", "repo_data": {}, **record})
        limiter._local_buckets.clear()
        app = FastAPI()
        app.include_router(visualize.router, prefix="/api")
        app.dependency_overrides[get_cache] = lambda: cache
        app.dependency_overrides[verify_supabase_token] = lambda: "me"
        response = TestClient(app).get(f"/api/visualize/nn/repo{query}")
        assert response.status_code == 200
        return response.json()["data"]

    saved = {"nn_models": [{"name": "Net"}, {"name": "Part"}], "nn_records": [{"name": "Net", "gaps": []}]}
    assert answer(saved) == {"models": saved["nn_models"], "records": saved["nn_records"], "count": 2}
    assert answer(saved, "?model=Part") == {"models": [{"name": "Part"}], "records": [], "count": 1}
    # an analysis from before there were records
    assert answer({"nn_models": saved["nn_models"]})["records"] == []
