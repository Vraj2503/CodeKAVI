"""Clone cleanup (T43): clones go entirely, git's read-only files included, and the count is honest.

And what the user is told when a repository can't be cloned.
"""

import io
import logging
import os
import stat
import time

import pytest

from rune import cloner
from rune.exceptions import CloneError
from rune.settings import settings


def _clone_folder(base, name: str, *, age_hours: float) -> str:
    """A clone as git leaves it: a working tree plus a read-only pack file under .git."""
    path = os.path.join(base, name)
    pack_dir = os.path.join(path, ".git", "objects", "pack")
    os.makedirs(pack_dir)
    with open(os.path.join(path, "README.md"), "w", encoding="utf-8") as f:
        f.write("# demo\n")
    pack = os.path.join(pack_dir, "pack-1.pack")
    with open(pack, "wb") as f:
        f.write(b"PACK")
    os.chmod(pack, stat.S_IREAD)  # git writes object and pack files read-only
    stamp = time.time() - age_hours * 3600
    os.utime(path, (stamp, stamp))
    return path


@pytest.fixture
def clone_base(tmp_path, monkeypatch):
    monkeypatch.setattr(cloner, "CLONE_BASE_DIR", str(tmp_path))
    return tmp_path


@pytest.mark.parametrize("legacy_rmtree", [False, True], ids=["native", "python311"])
def test_an_old_clone_goes_entirely_read_only_git_files_included(clone_base, caplog, monkeypatch, legacy_rmtree):
    if legacy_rmtree:
        monkeypatch.setattr(cloner, "version_info", (3, 11))
    old = _clone_folder(clone_base, "demo_aaaaaaaaaaaa", age_hours=48)
    fresh = _clone_folder(clone_base, "demo_bbbbbbbbbbbb", age_hours=1)

    with caplog.at_level(logging.INFO, logger="rune.cloner"):
        cloner.cleanup_old_repos(max_age_hours=24)

    assert not os.path.exists(old)  # on Windows the old rmtree left .git behind
    assert os.path.isdir(fresh)
    assert "removed 1 old cloned repos" in caplog.text


def test_a_folder_that_survives_is_not_counted_as_removed(clone_base, monkeypatch, caplog):
    stuck = _clone_folder(clone_base, "demo_cccccccccccc", age_hours=48)
    monkeypatch.setattr(cloner.shutil, "rmtree", lambda *args, **kwargs: None)  # a delete that does nothing

    with caplog.at_level(logging.INFO, logger="rune.cloner"):
        cloner.cleanup_old_repos(max_age_hours=24)

    assert os.path.isdir(stuck)
    assert "removed" not in caplog.text.replace("could not be removed", "")
    assert "1 old cloned repos could not be removed" in caplog.text


def test_a_failed_delete_is_logged_and_the_rest_still_go(clone_base, monkeypatch, caplog):
    first = _clone_folder(clone_base, "demo_dddddddddddd", age_hours=48)
    second = _clone_folder(clone_base, "demo_eeeeeeeeeeee", age_hours=48)
    real_remove_tree = cloner.remove_tree

    def refuse_the_first(path):
        if path == first:
            raise PermissionError(13, "Access is denied", path)
        real_remove_tree(path)

    monkeypatch.setattr(cloner, "remove_tree", refuse_the_first)
    with caplog.at_level(logging.INFO, logger="rune.cloner"):
        cloner.cleanup_old_repos(max_age_hours=24)

    assert os.path.isdir(first) and not os.path.exists(second)
    assert f"could not remove {first}" in caplog.text
    assert "removed 1 old cloned repos" in caplog.text
    assert "1 old cloned repos could not be removed" in caplog.text
    os.chmod(os.path.join(first, ".git", "objects", "pack", "pack-1.pack"), stat.S_IWRITE)


def test_cleanup_repo_removes_read_only_git_files(clone_base):
    path = _clone_folder(clone_base, "demo_ffffffffffff", age_hours=0)

    cloner.cleanup_repo(path)

    assert not os.path.exists(path)


def test_remove_tree_still_raises_what_it_cannot_fix(tmp_path):
    with pytest.raises(FileNotFoundError):
        cloner.remove_tree(str(tmp_path / "missing"))


class _FailedGit:
    """`git clone` after it gave up, with what it wrote."""

    returncode = 128

    def __init__(self, stderr: str) -> None:
        self.stderr = io.BytesIO(stderr.encode())

    def poll(self) -> int:
        return self.returncode


@pytest.mark.parametrize(
    ("git_wrote", "told"),
    [
        ("fatal: repository 'https://github.com/o/r.git/' not found", "Repository not found, or it is private."),
        ("fatal: could not read Username for 'https://github.com'", "Repository not found, or it is private."),
        ("fatal: Could not resolve host: github.com", "The repository could not be downloaded. Please try again."),
    ],
    ids=["missing", "private", "network"],
)
def test_a_failed_clone_tells_the_user_why_and_keeps_gits_words_for_the_log(clone_base, monkeypatch, git_wrote, told):
    monkeypatch.setattr(cloner.subprocess, "Popen", lambda *args, **kwargs: _FailedGit(git_wrote))

    with pytest.raises(CloneError) as failed:
        cloner.clone_repo("https://github.com/o/r")

    assert failed.value.message == told
    assert failed.value.detail == git_wrote


def test_a_repo_over_the_file_limit_is_refused_with_the_limit_and_removed(clone_base, monkeypatch):
    monkeypatch.setattr(settings, "repo_file_limit", 2)

    def clone(_url, path, _env):
        os.makedirs(path)
        for i in range(3):
            open(os.path.join(path, f"{i}.py"), "w").close()

    monkeypatch.setattr(cloner, "_clone_with_size_guard", clone)

    with pytest.raises(CloneError, match="more than 2 files"):
        cloner.clone_repo("https://github.com/o/r")

    assert os.listdir(clone_base) == []
