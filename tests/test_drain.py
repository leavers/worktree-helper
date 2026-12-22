"""Exercise cleanup against old-format queue entries in disposable Git repos."""

import os
import shutil
import subprocess
from pathlib import Path

import pytest
from conftest import run_git

from worktree_helper.drain import drain
from worktree_helper.git import Error, Repo, Tree


def queue(repo: Repo, name: str) -> Tree:
    path = repo.main.parent / name
    run_git(repo.main, "worktree", "add", "-qb", f"dropped/{name}", str(path))
    target = repo.at(path)
    (target.git_dir / "drop-pending").write_text(
        f"branch={name}\ncommit={target.head}\n"
    )
    return target


def supports_symrefs(repo: Repo) -> bool:
    probe = subprocess.run(
        ["git", "update-ref", "--stdin"],
        cwd=repo.root,
        text=True,
        input="start\noption no-deref\nsymref-verify HEAD refs/heads/main\nabort\n",
        capture_output=True,
    )
    return probe.returncode == 0


def test_only_clean_allowed_worktrees_are_removed(sandbox_repo: Path) -> None:
    repo = Repo(sandbox_repo)
    clean, protected, excluded, late, dirty, source = (
        queue(repo, name) for name in ("clean", "held", "skip", "late", "dirty", "cwd")
    )
    (dirty.path / "unfinished").write_text("draft")
    allow = {tree.identity for tree in repo.trees() if tree.path != late.path}
    result = drain(Repo(source.path), {excluded.path}, {protected.path}, allow)
    assert result["drained"] == [str(clean.path)]
    assert {item["path"] for item in result["kept"] if item["reason"]} == {
        str(tree.path) for tree in (protected, excluded, late, dirty, source)
    }
    assert not clean.path.exists()
    assert set(run_git(repo.main, "branch", "--format=%(refname:short)").split()) == {
        "main",
        "dropped/held",
        "dropped/skip",
        "dropped/late",
        "dropped/dirty",
        "dropped/cwd",
    }
    assert (dirty.path / "unfinished").read_text() == "draft"


def failed_or_restored(repo: Repo, tree: Tree, restored: bool) -> str:
    if restored:
        result = drain(repo, set(), set(), None)
        entry = result["kept"][0]
    else:
        with pytest.raises(Error) as caught:
            drain(repo, set(), set(), None)
        assert caught.value.code == "partial"
        assert not caught.value.data["kept"]
        entry = caught.value.data["failed"][0]
    assert entry["path"] == str(tree.path)
    return entry["reason"]


def test_ref_lock_keeps_the_branch_attached(sandbox_repo: Path) -> None:
    repo = Repo(sandbox_repo)
    tree = queue(repo, "locked-ref")
    (repo.common / "refs/heads/dropped/locked-ref.lock").touch()
    failed_or_restored(repo, tree, supports_symrefs(repo))
    assert repo.at(tree.path).head == tree.head
    assert repo.at(tree.path).branch == (
        tree.branch if supports_symrefs(repo) else None
    )


@pytest.mark.parametrize("recreate", [False, True])
def test_failed_removal_never_overwrites_a_recreated_branch(
    sandbox_repo: Path, recreate: bool
) -> None:
    repo = Repo(sandbox_repo)
    tree = queue(repo, "one")
    run_git(repo.root, "commit", "--allow-empty", "-m", "concurrent work")
    newer = run_git(repo.root, "rev-parse", "HEAD")
    hook = repo.common / "hooks/reference-transaction"
    hook.parent.mkdir(exist_ok=True)
    hook.write_text(
        '#!/bin/sh\n[ "$1" = committed ] || exit 0\n'
        "while read old new ref; do\n"
        '  [ "$ref" = refs/heads/dropped/one ] || continue\n'
        '  [ "$new" = "0000000000000000000000000000000000000000" ] || continue\n'
        "  echo late > ../one/draft\n"
        + (
            f'  git -c core.hooksPath=/dev/null update-ref "$ref" {newer}\n'
            if recreate
            else ""
        )
        + "done\n"
    )
    hook.chmod(0o755)
    failed_or_restored(repo, tree, not recreate and supports_symrefs(repo))
    assert (tree.path / "draft").read_text().strip() == "late"
    assert repo.at(tree.path).head == tree.head
    reattached = not recreate and supports_symrefs(repo)
    assert repo.at(tree.path).branch == ("dropped/one" if reattached else None)
    assert run_git(repo.root, "rev-parse", "refs/heads/dropped/one") == (
        newer if recreate else tree.head
    )


@pytest.mark.parametrize(
    "case",
    ["locked", "symlink", "extra", "wrong", "detached", "moved", "status", "empty"],
)
def test_uncertain_or_changed_entries_are_kept(sandbox_repo: Path, case: str) -> None:
    repo = Repo(sandbox_repo)
    tree = queue(repo, "one")
    marker = tree.git_dir / "drop-pending"
    if case == "locked":
        run_git(repo.root, "worktree", "lock", str(tree.path))
    if case == "symlink":
        marker.rename(repo.common / "foreign")
        marker.symlink_to(repo.common / "foreign")
    if case == "extra":
        marker.write_text(marker.read_text() + "branch=other\n")
    if case == "wrong":
        marker.write_text(f"branch=other\ncommit={tree.head}\n")
    if case == "detached":
        run_git(tree.path, "switch", "--detach")
    if case == "moved":
        run_git(tree.path, "commit", "--allow-empty", "-m", "new")
    if case == "status":
        (tree.git_dir / "index").write_text("invalid")
    before = repo.at(tree.path)
    result = drain(repo, set(), set(), set() if case == "empty" else None)
    assert not result["drained"]
    assert result["kept"][0]["path"] == str(tree.path)
    assert result["kept"][0]["reason"]
    assert repo.at(tree.path).identity == before.identity


@pytest.mark.parametrize("legacy", [False, True])
def test_git_refuses_directory_removal(
    sandbox_repo: Path, monkeypatch: pytest.MonkeyPatch, legacy: bool
) -> None:
    repo = Repo(sandbox_repo)
    tree = queue(repo, "one")
    can_reattach = not legacy and supports_symrefs(repo)
    shim = repo.root.parent / "git"
    shim.write_text(
        '#!/bin/sh\ncase " $* " in\n'
        '  *" worktree remove "*) exit 1 ;;\n'
        + ('  *" update-ref --stdin "*) exit 128 ;;\n' if legacy else "")
        + f'esac\nexec "{shutil.which("git")}" "$@"\n'
    )
    shim.chmod(0o755)
    monkeypatch.setenv("PATH", f"{shim.parent}:{os.environ['PATH']}")
    reason = failed_or_restored(repo, tree, False)
    assert run_git(repo.root, "rev-parse", "refs/heads/dropped/one") == tree.head
    assert repo.at(tree.path).branch == (tree.branch if can_reattach else None)
    assert (tree.git_dir / "drop-pending").exists()
    if not can_reattach:
        assert "symref-update" in reason
        assert "git status" in reason


@pytest.mark.parametrize("flag", ["--assume-unchanged", "--skip-worktree"])
def test_index_flags_cannot_hide_uncommitted_work(
    sandbox_repo: Path, flag: str
) -> None:
    repo = Repo(sandbox_repo)
    tree = queue(repo, "hidden")
    run_git(tree.path, "update-index", flag, "readme")
    (tree.path / "readme").write_text("unfinished work")
    assert not run_git(tree.path, "status", "--porcelain")
    result = drain(repo, set(), set(), None)
    assert not result["drained"]
    assert (tree.path / "readme").read_text() == "unfinished work"
    assert repo.at(tree.path).branch == tree.branch


def test_drain_leaves_active_index_and_stale_registrations(sandbox_repo: Path) -> None:
    repo = Repo(sandbox_repo)
    active = queue(repo, "active")
    stale = queue(repo, "missing")
    stale.path.rename(repo.main.parent / "moved")
    (active.git_dir / "index.lock").write_text("pending")
    result = drain(repo, set(), set(), None)
    assert not result["drained"]
    assert {entry["path"] for entry in result["kept"]} == {
        str(active.path),
        str(stale.path),
    }
    assert repo.at(stale.path).prunable
    assert (active.git_dir / "index.lock").read_text() == "pending"


def test_non_writable_subdir_does_not_lose_registration(sandbox_repo):
    repo = Repo(sandbox_repo)
    sub = repo.root / "sub"
    sub.mkdir()
    (sub / "file").write_text("tracked")
    run_git(repo.root, "add", "sub")
    run_git(repo.root, "commit", "-qm", "nested")
    tree = queue(repo, "queued")
    restricted = tree.path / "sub"
    restricted.chmod(0o555)
    try:
        if os.access(restricted, os.W_OK):
            pytest.skip("requires unprivileged user")
        result = drain(repo, set(), set(), None)
        assert result["kept"][0]["path"] == str(tree.path)
        assert repo.at(tree.path).identity == tree.identity
        assert (restricted / "file").read_text() == "tracked"
    finally:
        restricted.chmod(0o755)
