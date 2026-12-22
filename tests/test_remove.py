"""Removal always acts on the worktree that was confirmed."""

from pathlib import Path

import pytest
from conftest import run_git

from worktree_helper.git import Error, Repo, Tree
from worktree_helper.remove import Cleanup, remove


@pytest.fixture
def repo(sandbox_repo: Path) -> Repo:
    run_git(sandbox_repo, "worktree", "add", "-qb", "feat/one", "../one tree")
    return Repo(sandbox_repo)


@pytest.mark.parametrize("inside", [False, True])
def test_queue_preserves_worktree_and_changes(repo: Repo, inside: bool) -> None:
    path = repo.main.parent / "one tree"
    if inside:
        repo = Repo(path)
    target = repo.at(path)
    untracked = path / "draft"
    untracked.write_text("unfinished")
    result = remove(repo, target, False, Cleanup(set(), None))
    assert result["queued"] and not result["alreadyQueued"]
    assert result["renamed"] == "dropped/feat/one" == repo.at(path).branch
    assert untracked.read_text() == "unfinished"
    assert (target.git_dir / "drop-pending").read_text() == (
        f"branch=feat/one\ncommit={target.head}\n"
    )


def test_repeat_requires_the_original_marker(repo: Repo) -> None:
    path = repo.main.parent / "one tree"
    remove(repo, repo.at(path), False, Cleanup(set(), None))
    queued = repo.at(path)
    marker = queued.git_dir / "drop-pending"
    before = marker.stat()
    assert remove(repo, queued, False, Cleanup(set(), None))["alreadyQueued"]
    assert before.st_mtime_ns == marker.stat().st_mtime_ns
    marker.write_text(f"branch=wrong\ncommit={queued.head}\n")
    with pytest.raises(Error, match="marker"):
        remove(repo, queued, False, Cleanup(set(), None))
    assert repo.at(path).branch == "dropped/feat/one"


@pytest.mark.parametrize("force", [False, True])
@pytest.mark.parametrize(
    "case", ["main", "locked", "protected", "nested", "drift", "duplicate"]
)
def test_refused_targets_remain_intact(repo: Repo, case: str, force: bool) -> None:
    path = repo.main if case == "main" else repo.main.parent / "one tree"
    target = repo.at(path)
    protected = set()
    if case == "locked":
        run_git(repo.main, "worktree", "lock", str(path))
    if case == "protected":
        protected.add(path / "child")
    if case == "nested":
        run_git(path, "worktree", "add", "-qb", "other", "nested")
    if case == "drift":
        run_git(path, "commit", "--allow-empty", "-m", "later")
    if case == "duplicate":
        run_git(repo.main, "worktree", "add", "-f", "../second", "feat/one")
    with pytest.raises(Error):
        remove(repo, target, force, Cleanup(protected, None))
    assert repo.at(path).branch == target.branch
    assert not (target.git_dir / "drop-pending").exists()


@pytest.mark.parametrize("case", ["existing-marker", "collision", "lock", "replaced"])
def test_rename_failure_preserves_foreign_markers(repo: Repo, case: str) -> None:
    path = repo.main.parent / "one tree"
    target = repo.at(path)
    marker = target.git_dir / "drop-pending"
    if case == "existing-marker":
        marker.write_text("owned elsewhere")
    if case == "collision":
        run_git(path, "branch", "dropped/feat/one")
    if case == "lock":
        (repo.common / "refs/heads/feat/one.lock").touch()
    if case == "replaced":
        hook = repo.common / "hooks/reference-transaction"
        hook.parent.mkdir(exist_ok=True)
        hook.write_text(
            '#!/bin/sh\n[ "$1" = prepared ] || exit 0\n'
            "marker=$(git rev-parse --git-path drop-pending)\n"
            'echo "owned elsewhere" > "$marker.new"\n'
            'mv "$marker.new" "$marker"\nexit 1\n'
        )
        hook.chmod(0o755)
    with pytest.raises(Error):
        remove(repo, target, False, Cleanup(set(), None))
    if case in ("existing-marker", "replaced"):
        assert marker.read_text().strip() == "owned elsewhere"
    else:
        assert not marker.exists()
    assert repo.at(path).branch == "feat/one"


def test_queue_drains_older_work_only_after_validation(repo: Repo) -> None:
    path = repo.main.parent / "one tree"
    run_git(repo.root, "worktree", "add", "-qb", "next", "../next")
    other = repo.at(repo.main.parent / "next")
    remove(repo, repo.at(path), False, Cleanup(set(), None))
    with pytest.raises(Error):
        remove(repo, other, False, Cleanup({other.path}, None))
    assert path.exists()
    assert remove(repo, repo.at(path), False, Cleanup(set(), None))["drained"] == []
    result = remove(repo, other, False, Cleanup(set(), None))
    assert result["drained"] == [str(path)]
    assert not path.exists()
    assert other.path.exists()


@pytest.mark.parametrize("detached", [False, True])
def test_only_external_force_can_remove_immediately(repo: Repo, detached: bool) -> None:
    path = repo.main.parent / "one tree"
    (path / "draft").write_text("untracked")
    if detached:
        run_git(path, "switch", "--detach")
        with pytest.raises(Error):
            remove(repo, repo.at(path), False, Cleanup(set(), None))
    target = repo.at(path)
    with pytest.raises(Error):
        remove(Repo(path), target, True, Cleanup(set(), None))
    assert (path / "draft").read_text() == "untracked"
    assert not remove(repo, target, True, Cleanup(set(), None))["queued"]
    assert not path.exists()
    assert bool(run_git(repo.main, "branch", "--list", "feat/one")) == detached


def change_target_during_cleanup(repo: Repo, command: str) -> tuple[Path, Tree]:
    path = repo.main.parent / "one tree"
    remove(repo, repo.at(path), False, Cleanup(set(), None))
    run_git(repo.root, "worktree", "add", "-qb", "next", "../next")
    target = repo.at(repo.main.parent / "next")
    hook = repo.common / "hooks/reference-transaction"
    hook.parent.mkdir(exist_ok=True)
    hook.write_text(
        '#!/bin/sh\n[ "$1" = committed ] || exit 0\n'
        "while read old new ref; do\n"
        '  [ "$ref" = refs/heads/dropped/feat/one ] || continue\n'
        f"  {command}\n"
        "done\n"
    )
    hook.chmod(0o755)
    return path, target


def test_target_drift_reports_already_completed_cleanup(repo: Repo) -> None:
    path, target = change_target_during_cleanup(
        repo, "git -c core.hooksPath=/dev/null worktree lock ../next"
    )
    with pytest.raises(Error) as caught:
        remove(repo, target, False, Cleanup(set(), None))
    assert caught.value.code == "partial"
    assert caught.value.data["drained"] == [str(path)]
    assert not path.exists()
    assert repo.at(target.path).branch == "next"
    assert not (target.git_dir / "drop-pending").exists()


def test_queue_does_not_overwrite_a_dangling_symbolic_ref(repo: Repo) -> None:
    target = repo.at(repo.main.parent / "one tree")
    ref = "refs/heads/dropped/feat/one"
    run_git(repo.main, "symbolic-ref", ref, "refs/heads/missing")
    with pytest.raises(Error):
        remove(repo, target, False, Cleanup(set(), None))
    assert run_git(repo.main, "symbolic-ref", ref) == "refs/heads/missing"
    assert repo.at(target.path).identity == target.identity


@pytest.mark.parametrize("force", [False, True])
def test_target_status_changes_while_cleaning_older_tree(
    repo: Repo, force: bool
) -> None:
    path, target = change_target_during_cleanup(repo, "echo late > ../next/draft")
    allow = None if force else {repo.at(path).identity}
    with pytest.raises(Error) as caught:
        remove(repo, target, force, Cleanup(set(), allow))
    assert caught.value.data["drained"] == [str(path)]
    assert (target.path / "draft").read_text().strip() == "late"
    assert repo.at(target.path).identity == target.identity


def test_partial_rename_does_not_authorize_a_later_cleanup(repo: Repo) -> None:
    target = repo.at(repo.main.parent / "one tree")
    run_git(repo.root, "config", "branch.feat/one.description", "details")
    (repo.common / "config.lock").touch()
    with pytest.raises(Error) as caught:
        remove(repo, target, False, Cleanup(set(), None))
    assert caught.value.code == "partial"
    assert caught.value.data["renamed"] == "dropped/feat/one"
    assert caught.value.data["queued"] is False
    assert repo.at(target.path).branch == "dropped/feat/one"
    assert not (target.git_dir / "drop-pending").exists()
