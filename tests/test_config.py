from conftest import run_git

from worktree_helper.config import worktrees_dir
from worktree_helper.git import Repo


def test_priority_and_relative_base(sandbox_repo, monkeypatch):
    src = sandbox_repo.parent / "src"
    run_git(sandbox_repo, "worktree", "add", "-qb", "topic", str(src))
    repo = Repo(src)
    (src / "worktree-helper.toml").write_text('directory="../toml-pool"')
    monkeypatch.setenv("WORKTREE_HELPER_DIR", "~/env-pool")
    assert worktrees_dir(repo) == sandbox_repo / ".agents/worktrees"
    run_git(src, "config", "gtr.worktrees.dir", "../old-pool")
    assert worktrees_dir(repo) == sandbox_repo.parent / "old-pool"
    run_git(src, "config", "worktrees.dir", "../git-pool")
    assert worktrees_dir(repo) == sandbox_repo.parent / "git-pool"
