import os
import subprocess
from pathlib import Path

import pytest


def run_git(root: Path, *args: str) -> str:
    return subprocess.check_output(["git", "-C", root, *args], text=True).strip()


def init_empty_repo(root: Path) -> None:
    root.mkdir()
    run_git(root, "init", "-b", "main")
    run_git(
        root,
        "-c",
        "user.name=test",
        "-c",
        "user.email=t@example.org",
        "commit",
        "--allow-empty",
        "-m",
        "initial",
    )


@pytest.fixture
def sandbox_repo(tmp_path, monkeypatch):
    for key in list(os.environ):
        if key.startswith(("GIT_", "AGENT_", "WORKTREE_HELPER_")):
            monkeypatch.delenv(key)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    root = tmp_path / "example repo"
    root.mkdir()
    run_git(root, "init", "-q", "-b", "main")
    run_git(root, "config", "user.name", "Fixture")
    run_git(root, "config", "user.email", "test@example.invalid")
    (root / "readme").write_text("one")
    run_git(root, "add", "readme")
    run_git(root, "commit", "-qm", "init")
    return root
