import os
import subprocess
import sys
from pathlib import Path

import pytest
from conftest import run_git


def cli(cwd, *args, ok=True):
    result = subprocess.run(
        ["worktree-helper", *args],
        cwd=cwd,
        capture_output=True,
        text=True,
        input="",
        timeout=10,
    )
    assert (result.returncode == 0) == ok, result
    assert "Traceback" not in result.stderr
    return result


def test_add_reuse_and_source(sandbox_repo):
    root = sandbox_repo
    old = run_git(root, "rev-parse", "HEAD")
    run_git(root, "branch", "existing")
    run_git(root, "commit", "--allow-empty", "-qm", "main")
    other = Path(cli(root, "add", "existing", "--shell").stdout.rstrip("\n"))
    assert run_git(other, "rev-parse", "HEAD") == old
    result = cli(other, "add", "fix/two++more", "--shell")
    target = root / ".agents/worktrees/fix-two-more"
    assert result.stdout == f"{target}\n"
    assert run_git(target, "rev-parse", "HEAD") == old
    assert cli(root, "switch", "fix/two++more").stdout == result.stdout
    assert "switch" in cli(root, "add", "existing", "--shell", ok=False).stderr
    cli(root, "add", "fix-two-more", "--shell", ok=False)
    cli(root, "add", "fix", "--shell", ok=False)


def test_copy_failure_keeps_checkout(sandbox_repo):
    (sandbox_repo / ".worktreeinclude").write_text("../unsafe\n")
    result = cli(sandbox_repo, "add", "topic", "--shell", ok=False)
    path = sandbox_repo / ".agents/worktrees/topic"
    assert str(path) in result.stderr and not result.stdout
    assert run_git(path, "branch", "--show-current") == "topic"


def test_preflight_and_drain(sandbox_repo):
    root = sandbox_repo
    path = Path(cli(root, "add", "old", "--shell").stdout.strip())
    cli(root, "remove", "old", "--yes")
    assert run_git(path, "branch", "--show-current") == "dropped/old"
    cli(path, "add", "new", "--shell", ok=False)
    for branch in ["dropped/new", "topic..wrong", "main", "-"]:
        cli(root, "add", "--shell", "--", branch, ok=False)
    cli(root, "remove", "--yes", "nonexistent", ok=False)
    cli(root, "add", "--help")
    assert path.exists()
    cli(root, "add", "new", "--shell")
    assert not path.exists()


def test_recheck_after_drain(sandbox_repo, monkeypatch):
    from worktree_helper import add
    from worktree_helper.git import Error, Repo

    def drift(*args, **kwargs):
        run_git(sandbox_repo, "branch", "topic")
        return {"drained": ["previous"], "kept": []}

    monkeypatch.setattr(add, "drain", drift)
    repo = Repo(sandbox_repo)
    with pytest.raises(Error) as exc:
        add.create(repo, repo.at(repo.root), "topic", add.CreateOptions(cleanup=True))
    assert exc.value.data["drained"] == ["previous"]
    assert not (sandbox_repo / ".agents/worktrees/topic").exists()


def test_cli_force_confirmation(sandbox_repo):
    root = sandbox_repo
    path = Path(cli(root, "add", "old", "--shell").stdout.strip())
    help_text = cli(root, "remove", "--help").stdout
    assert "--yes" in help_text and "--no-confirm" not in help_text
    assert cli(root, "remove", "--no-confirm", "old", ok=False).returncode == 2
    assert "--yes" in cli(root, "remove", "--force", "old", ok=False).stderr
    cli(path, "remove", "--force", "--yes", "old", ok=False)
    assert run_git(path, "branch", "--show-current") == "old"
    cli(root, "remove", "--force", "--yes", "old")
    assert not path.exists()


def test_dangling_branch_blocks_cleanup(sandbox_repo):
    root = sandbox_repo
    path = Path(cli(root, "add", "old", "--shell").stdout.strip())
    cli(root, "remove", "old", "--yes")
    run_git(root, "symbolic-ref", "refs/heads/topic", "refs/heads/missing")
    result = cli(root, "add", "topic", "--shell", ok=False)
    assert "symbolic" in result.stderr
    assert path.is_dir()
    assert run_git(root, "symbolic-ref", "refs/heads/topic") == "refs/heads/missing"


def test_generated_name_never_reuses_an_existing_branch(sandbox_repo, monkeypatch):
    from worktree_helper import cli as terminal
    from worktree_helper.terminal import naming

    def race(source, harness, prompt):
        run_git(source, "branch", "fix/agent")
        return "fix/agent"

    monkeypatch.setattr(naming, "generate_branch", race)
    monkeypatch.chdir(sandbox_repo)
    monkeypatch.setattr(
        sys, "argv", ["worktree-helper", "add", "--shell", "agent task"]
    )
    agent = sandbox_repo / "pi"
    agent.write_text("#!/bin/sh\nexit 1\n")
    agent.chmod(0o755)
    monkeypatch.setenv("PATH", str(sandbox_repo) + os.pathsep + os.environ["PATH"])
    assert terminal.main() == 1
    assert not (sandbox_repo / ".agents/worktrees/fix-agent").exists()


def test_changed_during_confirmation_preserves_files(sandbox_repo, monkeypatch):
    from worktree_helper import cli as terminal

    path = Path(cli(sandbox_repo, "add", "old", "--shell").stdout.strip())

    class Terminal:
        def isatty(self):
            return True

        def readline(self):
            (path / "draft").write_text("changed after prompt")
            return "y\n"

    monkeypatch.chdir(sandbox_repo)
    monkeypatch.setattr(sys, "argv", ["worktree-helper", "remove", "--force", "old"])
    monkeypatch.setattr(sys, "stdin", Terminal())
    assert terminal.main() == 1
    assert (path / "draft").is_file()


@pytest.mark.parametrize(
    "case", ["empty", "redirect", "file", "child", "parent", "reserved"]
)
def test_conflicts_never_consume_queue(sandbox_repo, case):
    r = sandbox_repo
    run_git(r, "config", "gtr.worktrees.dir", "../original")
    old = Path(cli(r, "add", "--shell", "old").stdout.strip())
    run_git(r, "config", "--unset", "gtr.worktrees.dir")
    cli(r, "remove", "old", "--yes")
    branch = "topic"
    if case == "empty":
        run_git(r, "config", "gtr.worktrees.dir", "../unassociated")
        run_git(r, "config", "worktrees.dir", "")
    elif case == "redirect":
        (r / ".agents").mkdir(exist_ok=True)
        (r / ".agents/worktrees").symlink_to(r.parent / "unassociated")
    elif case == "file":
        run_git(r, "config", "worktrees.dir", "readme/subdir")
    elif case in ("child", "parent"):
        run_git(r, "symbolic-ref", "refs/heads/topic/child", "refs/heads/missing")
        if case == "parent":
            branch = "topic/child/leaf"
    else:
        branch = "dropped"
    cli(r, "add", "--shell", branch, ok=False)
    assert not (r.parent / "unassociated").exists()
    assert run_git(old, "branch", "--show-current") == "dropped/old"


def test_reserved_root_without_pending_branches(sandbox_repo):
    cli(sandbox_repo, "add", "--shell", "dropped", ok=False)
    assert not run_git(sandbox_repo, "branch", "--list", "dropped")


@pytest.mark.parametrize("case", ["slug", "missing-parent", "metadata-suffix"])
def test_path_limits_are_checked_before_drain(sandbox_repo, case):
    root = sandbox_repo
    old = Path(cli(root, "add", "--shell", "old").stdout.strip())
    cli(root, "remove", "old", "--yes")
    limit = os.pathconf(root, "PC_NAME_MAX")
    branch = "a" * 130 + "/" + "b" * (limit - 130)
    if case == "missing-parent":
        branch = "topic"
        run_git(root, "config", "worktrees.dir", "missing/" + "x" * (limit + 1))
    elif case == "metadata-suffix":
        branch = branch[:-1]
        other = root.parent / branch.replace("/", "-")
        run_git(root, "worktree", "add", "-qb", "existing", str(other))
    before = run_git(root, "worktree", "list", "--porcelain")
    cli(root, "add", "--shell", branch, ok=False)
    assert old.is_dir()
    assert not run_git(root, "branch", "--list", branch)
    assert run_git(root, "worktree", "list", "--porcelain") == before
