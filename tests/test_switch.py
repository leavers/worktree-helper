import os
import shutil
import subprocess
import sys

import pytest
from conftest import run_git

from worktree_helper.git import Error, Repo
from worktree_helper.terminal.switch import choose


def test_branch_and_relative_path_from_nested_directory(sandbox_repo):
    root = sandbox_repo
    cwd = root / "subdir"
    cwd.mkdir()
    linked = root.parent / "outside pool"
    run_git(root, "worktree", "add", "-b", "feature/a", str(linked))
    repo = Repo(cwd)
    assert choose(repo, "feature/a").path == linked
    assert choose(repo, "../../outside pool").path == linked


@pytest.mark.parametrize("target", ["", "missing", "missing/.."])
def test_invalid_target_never_selects_current_worktree(sandbox_repo, target):
    with pytest.raises(Error) as exc:
        choose(Repo(sandbox_repo), target, removing=True)
    assert exc.value.code == "invalid-target"


@pytest.mark.parametrize("removing", [False, True])
def test_ambiguous_branch_and_directory_even_when_one_is_locked(sandbox_repo, removing):
    root = sandbox_repo
    other = root.parent / "main"
    run_git(root, "worktree", "add", "--lock", "-b", "topic", str(other))
    repo = Repo(root)
    with pytest.raises(Error, match="[Aa]mbiguous") as exc:
        choose(repo, "main", removing=removing)
    assert exc.value.code == "invalid-target"
    assert choose(repo, str(other)).locked


@pytest.mark.parametrize("state", ["marker", "dropped", "missing"])
def test_cannot_enter_pending_or_unavailable_worktree(sandbox_repo, state):
    root = sandbox_repo
    linked = root.parent / "linked"
    run_git(root, "worktree", "add", "-b", "topic", str(linked))
    repo = Repo(root)
    if state == "marker":
        (repo.at(linked).git_dir / "drop-pending").touch()
    elif state == "dropped":
        run_git(linked, "branch", "-m", "dropped/topic")
    else:
        linked.rename(root.parent / "moved")
    with pytest.raises(Error) as exc:
        choose(repo, str(linked))
    assert exc.value.code == "invalid-target"


def test_remove_resolves_original_branch_and_detects_reuse(sandbox_repo):
    root = sandbox_repo
    linked = root.parent / "linked"
    run_git(root, "worktree", "add", "-b", "dropped/topic", str(linked))
    repo = Repo(root)
    tree = repo.at(linked)
    (tree.git_dir / "drop-pending").write_text(f"branch=topic\ncommit={tree.head}\n")
    assert choose(repo, "topic", removing=True).path == linked
    run_git(root, "worktree", "add", "-b", "topic", str(root.parent / "another"))
    with pytest.raises(Error, match="[Aa]mbiguous"):
        choose(repo, "topic", removing=True)


@pytest.mark.parametrize("removing", [False, True])
def test_non_interactive_requires_a_target(sandbox_repo, monkeypatch, removing):
    repo = Repo(sandbox_repo)
    with open(os.devnull) as stream:
        monkeypatch.setattr(sys, "stdin", stream)
        with pytest.raises(Error) as exc:
            choose(repo, None, removing=removing)
    assert exc.value.code == "usage"


def terminal(root, answer="", *, removing=False, fzf=None):
    tools = root.parent / "bin"
    tools.mkdir()
    (tools / "git").symlink_to(shutil.which("git"))
    if fzf:
        (tools / "fzf").write_text(f"#!/bin/sh\n{fzf}\n")
        (tools / "fzf").chmod(0o755)
    script = f"""
from pathlib import Path
from worktree_helper.git import Error, Repo
from worktree_helper.terminal.switch import choose

try:
    tree = choose(Repo(Path.cwd()), None, removing={removing})
except Error as exc:
    raise SystemExit(exc.code)
if tree is not None:
    print(tree.path)
"""
    master, slave = os.openpty()
    try:
        os.write(master, (answer + "\n").encode())
        return subprocess.run(
            [sys.executable, "-c", script],
            cwd=root,
            env={**os.environ, "PATH": str(tools)},
            stdin=slave,
            text=True,
            capture_output=True,
            timeout=5,
        )
    finally:
        os.close(slave)
        os.close(master)


@pytest.mark.parametrize("answer", ["2", ""])
def test_numbered_choice_or_cancellation_without_fzf(sandbox_repo, answer):
    root = sandbox_repo
    linked = root.parent / "locked tree"
    run_git(root, "worktree", "add", "--lock", "-b", "topic", str(linked))
    run_git(root, "worktree", "add", "-b", "dropped/old", str(root.parent / "gone"))
    result = terminal(root, answer)
    assert result.returncode == 0, result.stderr
    assert "topic" in result.stderr and "dropped/old" not in result.stderr
    assert result.stdout == (f"{linked}\n" if answer else "")


@pytest.mark.parametrize("cancel", [False, True])
def test_fzf_takes_priority_and_never_falls_back_after_cancel(sandbox_repo, cancel):
    root = sandbox_repo
    linked = root.parent / "linked tree"
    run_git(root, "worktree", "add", "-b", "topic", str(linked))
    fzf = """
while IFS= read -r row; do
    case "$row" in
        *topic*) printf '%s\\n' "$row"; exit 0;;
    esac
done
exit 1
"""
    result = terminal(root, "1", fzf="exit 130" if cancel else fzf)
    assert result.returncode == 0, result.stderr
    assert result.stdout == ("" if cancel else f"{linked}\n")


def test_remove_hides_main_and_locked_but_can_select_current(sandbox_repo):
    root = sandbox_repo
    linked = root.parent / "current"
    run_git(root, "worktree", "add", "-b", "topic", str(linked))
    run_git(root, "worktree", "add", "--lock", "-b", "hold", str(root.parent / "kept"))
    result = terminal(linked, "1", removing=True)
    assert result.returncode == 0, result.stderr
    assert result.stdout == f"{linked}\n"
    assert str(root) not in result.stderr and "hold" not in result.stderr


def test_pending_marker_appears_during_selection(sandbox_repo):
    fzf = 'IFS= read -r row && : > .git/drop-pending && printf "%s\\n" "$row"'
    result = terminal(sandbox_repo, fzf=fzf)
    assert result.returncode == 1 and "invalid-target" in result.stderr
    assert not result.stdout
