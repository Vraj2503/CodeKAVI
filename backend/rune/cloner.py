"""
cloner.py — Handles cloning GitHub repositories to a local directory.
"""

import contextlib
import logging
import os
import re
import shutil
import stat
import subprocess
import time
import uuid
from sys import version_info

from rune.config import CLONE_BASE_DIR
from rune.exceptions import CloneError
from rune.repo_source import RepoSourceInfo
from rune.settings import settings

logger = logging.getLogger(__name__)

# Clone timeout: kill git if it takes longer than this
CLONE_TIMEOUT_S = 120  # 2 minutes max

# Max age for old cloned repos (hours) — increased from 2h since analysis
# results are now persisted in Redis/Supabase and survive repo cleanup.
MAX_REPO_AGE_HOURS = 24

# How often to poll on-disk clone size while `git clone` is running (seconds).
CLONE_SIZE_POLL_INTERVAL_S = 0.5


def remove_tree(path: str) -> None:
    """Delete a directory tree, git's read-only files included. Raises OSError if it can't.

    Git writes its object and pack files read-only, and Windows refuses to delete a
    read-only file, so a plain rmtree stopped inside `.git`: the working tree went, the
    history stayed, and every clone folder survived as a `.git`-only shell.
    """

    def _clear_read_only_and_retry(func, target, exc):
        if func not in (os.unlink, os.remove, os.rmdir) or not isinstance(exc, PermissionError):
            raise exc
        os.chmod(target, stat.S_IWRITE)
        func(target)

    # The project targets 3.12 (onexc), but contributors still on 3.11 need the onerror path.
    if version_info >= (3, 12):  # noqa: UP036
        shutil.rmtree(path, onexc=_clear_read_only_and_retry)
        return

    def _handle_legacy_error(func, target, exc_info):
        _clear_read_only_and_retry(func, target, exc_info[1])

    shutil.rmtree(path, onerror=_handle_legacy_error)


def _discard_partial_clone(clone_path: str) -> None:
    """Best effort: a failed clone must not leave a folder behind, nor hide the real error."""
    if os.path.exists(clone_path):
        try:
            remove_tree(clone_path)
        except OSError as e:
            logger.warning(f"Could not remove the partial clone at {clone_path}: {e}")


def _dir_size_bytes(path: str) -> int:
    """Sum file sizes under path. Used to watch a clone grow in real time."""
    total = 0
    for root, _dirs, files in os.walk(path):
        for f in files:
            with contextlib.suppress(OSError):
                total += os.path.getsize(os.path.join(root, f))
    return total


def _too_large() -> CloneError:
    return CloneError(f"The repository is larger than the {settings.repo_size_limit_bytes // (1024 * 1024)} MB limit.")


# How GitHub, GitLab and Bitbucket answer for a repository that is missing or private.
_NO_ACCESS = re.compile(
    r"not found|could not be found|could not read Username|Authentication failed|Access denied|error: 403", re.I
)


def _clone_with_size_guard(clone_url: str, clone_path: str, env: dict) -> None:
    """Run `git clone` while polling on-disk size, killing it early if the repo
    exceeds ``repo_size_limit_bytes`` — IMPL-11: reject oversized repos during
    the transfer instead of after a full download completes.
    """
    proc = subprocess.Popen(
        ["git", "clone", "--depth", "1", clone_url, clone_path],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    start = time.monotonic()
    limit = settings.repo_size_limit_bytes
    while proc.poll() is None:
        elapsed = time.monotonic() - start
        if elapsed > CLONE_TIMEOUT_S:
            proc.kill()
            proc.wait()
            raise CloneError(f"Downloading the repository took longer than {CLONE_TIMEOUT_S // 60} minutes.")
        if os.path.isdir(clone_path) and _dir_size_bytes(clone_path) > limit:
            proc.kill()
            proc.wait()
            raise _too_large()
        time.sleep(CLONE_SIZE_POLL_INTERVAL_S)

    if proc.returncode != 0:
        stderr = proc.stderr.read().decode("utf-8", errors="ignore") if proc.stderr else ""
        if _NO_ACCESS.search(stderr):
            raise CloneError("Repository not found, or it is private.", detail=stderr)
        raise CloneError("The repository could not be downloaded. Please try again.", detail=stderr)


def parse_repo_url(url: str) -> RepoSourceInfo:
    """
    Parse a repository URL (GitHub, GitLab, or Bitbucket) and extract metadata.
    Supports subgroups for GitLab.
    """
    from rune.repo_source import detect_source

    return detect_source(url).parse(url)


def clone_repo(github_url: str) -> dict:
    """
    Clone a repository (GitHub, GitLab, or Bitbucket) into CLONE_BASE_DIR and return metadata.
    Enforces repo size and file limits.

    Returns:
        dict with keys: repo_id, repo_name, owner, clone_path, commit_sha, repo_signature.
        ``repo_signature`` is ``f"{owner}/{repo_name}@{commit_sha}"`` — a stable key for
        cross-user cache deduplication (T4.4). Two users probing the same repo at the
        same commit get the same repo_signature and share a single analysis result.
    """
    parsed = parse_repo_url(github_url)
    repo_id = uuid.uuid4().hex[:12]
    # Replace directory separators in repo name to ensure safety (e.g. GitLab subgroups)
    safe_repo_name = parsed["repo"].replace("/", "_")
    clone_dir_name = f"{safe_repo_name}_{repo_id}"
    clone_path = os.path.join(CLONE_BASE_DIR, clone_dir_name)

    # Ensure base directory exists
    os.makedirs(CLONE_BASE_DIR, exist_ok=True)

    # Clean up if path already exists
    if os.path.exists(clone_path):
        remove_tree(clone_path)

    try:
        # Clone via a raw subprocess, so the timeout is enforced uniformly on every
        # platform and a stuck clone can't hang the worker forever.
        clone_env = os.environ.copy()
        clone_env["GIT_HTTP_LOW_SPEED_LIMIT"] = "1000"  # bytes/sec min
        clone_env["GIT_HTTP_LOW_SPEED_TIME"] = "30"  # seconds before timeout
        # Nobody is there to type a password: a private or missing repo must fail, not wait for one.
        clone_env.update(GIT_TERMINAL_PROMPT="0", GIT_ASKPASS="", GCM_INTERACTIVE="never")

        _clone_with_size_guard(parsed["clone_url"], clone_path, clone_env)

        # Enforce file count and size limits
        total_size = 0
        total_files = 0
        for root, dirs, files in os.walk(clone_path):
            # Exclude .git folder from sizing checks
            if ".git" in dirs:
                dirs.remove(".git")
            for f in files:
                total_files += 1
                fp = os.path.join(root, f)
                with contextlib.suppress(OSError):
                    total_size += os.path.getsize(fp)
                if total_files > settings.repo_file_limit:
                    raise CloneError(f"The repository has more than {settings.repo_file_limit:,} files, the limit.")
                if total_size > settings.repo_size_limit_bytes:
                    raise _too_large()

    except Exception as e:
        _discard_partial_clone(clone_path)
        if isinstance(e, CloneError):
            raise
        raise CloneError("The repository could not be downloaded. Please try again.", detail=str(e)) from e

    # T4.4 — Read HEAD commit SHA for cross-user cache deduplication. Use the
    # absolute path with forward slashes to avoid platform-specific issues.
    commit_sha = _read_head_sha(clone_path)
    repo_signature = f"{parsed['owner']}/{parsed['repo']}@{commit_sha}"

    return {
        "repo_id": repo_id,
        "repo_name": parsed["repo"],
        "owner": parsed["owner"],
        "clone_path": clone_path,
        "commit_sha": commit_sha,
        "repo_signature": repo_signature,
    }


def _read_head_sha(clone_path: str) -> str:
    """
    Read the HEAD commit SHA from a freshly cloned repo.

    Falls back to the mtime-encoded fallback ("unknown-<mtime>") if git's
    plumbing command is unavailable (e.g. the clone corrupted on disk).
    """
    try:
        sha = (
            subprocess.check_output(
                ["git", "rev-parse", "HEAD"],
                cwd=clone_path,
                stderr=subprocess.PIPE,
            )
            .decode("utf-8", errors="ignore")
            .strip()
        )
        if sha:
            return sha
    except Exception as e:
        logger.debug(f"Failed to read HEAD SHA from {clone_path}: {e}")
    # Fallback: include mtime so two distinct clones yield different sigs.
    try:
        mtime = int(os.path.getmtime(clone_path))
    except OSError:
        mtime = 0
    return f"unknown-{mtime}"


def cleanup_repo(clone_path: str) -> None:
    """Remove a previously cloned repository.

    L-06: raises on deletion failure instead of silently swallowing it via
    ignore_errors=True — a leaked clone directory should be observable. Both
    callers (routes/analyze.py's safe_cleanup() and session.delete_analysis)
    already catch and log a warning, so this can't surface as a 500.
    """
    if os.path.exists(clone_path):
        remove_tree(clone_path)


def cleanup_old_repos(max_age_hours: int = MAX_REPO_AGE_HOURS) -> None:
    """Remove cloned repos older than max_age_hours. Called at startup and every hour (main.py).

    Only folders that are actually gone count as removed; the rest are logged.
    """
    if not os.path.isdir(CLONE_BASE_DIR):
        return
    cutoff = time.time() - (max_age_hours * 3600)
    removed, failed = 0, 0
    for entry in os.listdir(CLONE_BASE_DIR):
        full_path = os.path.join(CLONE_BASE_DIR, entry)
        if not os.path.isdir(full_path):
            continue
        try:
            if os.path.getmtime(full_path) >= cutoff:
                continue
        except OSError:
            continue
        try:
            remove_tree(full_path)
        except OSError as e:
            logger.warning(f"Clone cleanup could not remove {full_path}: {e}")
        if os.path.exists(full_path):
            failed += 1
        else:
            removed += 1
    if removed:
        logger.info(f"Clone cleanup: removed {removed} old cloned repos")
    if failed:
        logger.warning(f"Clone cleanup: {failed} old cloned repos could not be removed")
