import pytest
from conftest import run_git

from worktree_helper.git import Error, Repo


def test_states_are_independent(sandbox_repo):
    path = sandbox_repo.parent / "other tree\nline"
    run_git(sandbox_repo, "worktree", "add", "-qb", "topic", str(path))
    run_git(sandbox_repo, "worktree", "lock", "--reason", "keep for release", str(path))
    (path / "extra").write_text("two")
    (path / "readme").write_text("modified")
    (path / "src").mkdir()
    repo = Repo(path / "src")
    assert repo.main == sandbox_repo and repo.root == path
    tree = repo.at(path)
    assert tree.locked and tree.lock_reason == "keep for release"
    assert tree.status().split(b"\0") == [b" M readme", b"?? extra", b""]
    with repo.lock(), pytest.raises(Error, match="busy"):
        with Repo(sandbox_repo).lock():
            pytest.fail("nested writer")


def test_missing_registered_directory_does_not_resolve_to_parent(sandbox_repo):
    path = sandbox_repo / "other"
    run_git(sandbox_repo, "worktree", "add", "-qb", "topic", str(path))
    path.rename(sandbox_repo / "moved")
    stale = Repo(sandbox_repo).at(path)
    assert stale.prunable
    with pytest.raises(Error):
        stale.status()


def test_git_does_not_normalize_cr_in_names(sandbox_repo):
    path = sandbox_repo.parent / "review\rbranch"
    run_git(sandbox_repo, "worktree", "add", "-qb", "branch", str(path))
    assert not Repo(path).at(path).prunable


def test_overridden_git_context_refused(sandbox_repo, monkeypatch):
    monkeypatch.setenv("GIT_INDEX_FILE", str(sandbox_repo.parent / "fake-index"))
    with pytest.raises(Error, match="GIT_INDEX_FILE"):
        Repo(sandbox_repo)
