"""Resolve the worktree pool relative to the main checkout."""

import os
from pathlib import Path

from .git import Error, Repo, git


def _pool(repo: Repo, value: str) -> Path:
    """Resolve existing ancestors even if the pool has yet to be created."""
    if not isinstance(value, str) or not value.strip():
        raise Error("config", "Expected a nonempty worktree directory")
    # Permit missing components, but never swallow ENOTDIR, EACCES or ELOOP.
    pool = Path(
        os.path.realpath(
            repo.main / Path(value).expanduser(), strict=os.path.ALLOW_MISSING
        )
    )
    if pool.is_relative_to(repo.common):
        raise Error("config", "Worktree pool must be outside Git metadata")
    return pool


def worktrees_dir(repo: Repo) -> Path:
    """Prefer the current Git key, then the legacy key, then the main checkout."""
    for key in ("worktrees.dir", "gtr.worktrees.dir"):
        setting = git(repo.root, "config", "--get", key, check=False)
        if setting.returncode == 0:
            return _pool(repo, setting.stdout.removesuffix("\n"))
        if setting.returncode != 1 or setting.stderr:
            raise Error("config", setting.stderr.strip() or f"Cannot read {key}")
    default = repo.main / ".agents/worktrees"
    if _pool(repo, str(default)) != default:
        raise Error("protected", "Default worktree pool redirected by symlink")
    return default
