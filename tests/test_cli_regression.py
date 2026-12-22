"""Exercise the installed CLI in temporary repositories with an isolated PATH."""

import os
import shlex
import shutil
import subprocess
import sys
from pathlib import Path

import pytest


class Repository:
    def __init__(self, root):
        self.main = root / "main"
        self.pool = root / "tree pool"
        self.bin = root / "bin"
        self.bin.mkdir()
        (self.bin / "git").symlink_to(shutil.which("git"))
        self.env = {
            "HOME": str(root),
            "PATH": str(self.bin),
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_ALLOW_PROTOCOL": "",
            "GIT_NO_REPLACE_OBJECTS": "1",
            "LC_ALL": "C",
        }
        self.main.mkdir()
        self.git(self.main, "init", "-b", "main")
        self.git(self.main, "config", "user.name", "Fixture")
        self.git(self.main, "config", "user.email", "fixture@example.org")
        self.git(self.main, "config", "worktrees.dir", "../tree pool")
        self.git(self.main, "commit", "--allow-empty", "-m", "base")

    def git(self, cwd, *args):
        return subprocess.run(
            ["git", *args],
            cwd=cwd,
            env=self.env,
            check=True,
            capture_output=True,
            text=True,
            timeout=10,
        ).stdout.strip()

    def cli(self, cwd, *args, status=0):
        result = subprocess.run(
            [Path(sys.executable).with_name("worktree-helper"), *args],
            cwd=cwd,
            env=self.env,
            stdin=subprocess.DEVNULL,
            text=True,
            capture_output=True,
            timeout=10,
        )
        assert "Traceback" not in result.stderr, result.stderr
        assert result.returncode == status, result.stderr
        return result

    def child(self):
        child = self.main.parent / "outside pool"
        self.git(self.main, "worktree", "add", "-b", "feat/sidebar", child)
        return child

    def fake_agent(self, name="pi", branch="fix/task"):
        executable = self.bin / name
        executable.write_text(f"#!/bin/sh\necho {shlex.quote(branch)}\n")
        executable.chmod(0o755)

    def marker(self, tree):
        git_dir = self.git(tree, "rev-parse", "--absolute-git-dir")
        return Path(git_dir) / "drop-pending"


@pytest.fixture
def repo(tmp_path):
    return Repository(tmp_path)


def test_add_from_child_inherits_its_commit_and_local_files(repo):
    child = repo.child()
    repo.git(child, "commit", "--allow-empty", "-m", "child only")
    for source in (repo.main, child):
        (source / "config").mkdir()
        (source / "config/local").write_text(source.name)
        (source / ".kata.toml").write_text(source.name)
    (child / ".worktreeinclude").write_text("config/**\n.kata.toml\n")
    result = repo.cli(child, "add", "--shell", "--", "fix/two++more")
    target = repo.pool / "fix-two-more"
    assert result.stdout == f"{target}\n"
    assert repo.git(target, "rev-parse", "HEAD") == repo.git(child, "rev-parse", "HEAD")
    assert repo.git(target, "branch", "--show-current") == "fix/two++more"
    assert (target / "config/local").read_text() == child.name
    assert (target / ".kata.toml").readlink() == child / ".kata.toml"


def test_shell_with_explicit_branch_needs_no_agent(repo):
    result = repo.cli(repo.main, "add", "--shell", "fix/one")
    target = repo.pool / "fix-one"
    assert result.stdout == f"{target}\n"
    assert target.is_dir()


def test_add_uses_gtr_directory_when_worktrees_dir_is_unset(repo):
    repo.git(repo.main, "config", "--unset", "worktrees.dir")
    repo.git(repo.main, "config", "gtr.worktrees.dir", "../tree pool")
    result = repo.cli(repo.main, "add", "--shell", "fix/one")
    target = repo.pool / "fix-one"
    assert result.stdout == f"{target}\n"
    assert target.is_dir()


def test_copy_error_reports_retained_tree(repo):
    (repo.main / "local").mkdir()
    os.mkfifo(repo.main / "local/pipe")
    (repo.main / ".worktreeinclude").write_text("local/**\n")
    result = repo.cli(repo.main, "add", "--shell", "fix/pipe", status=1)
    target = repo.pool / "fix-pipe"
    assert "local/pipe" in result.stderr
    assert str(target) in result.stderr
    assert repo.git(target, "branch", "--show-current") == "fix/pipe"


@pytest.mark.parametrize(
    "agent, branch, directory",
    [("agy", "feat/agent", "feat-agent"), ("pi", "rw/note", "rw-note")],
)
def test_add_uses_branch_from_selected_agent(repo, agent, branch, directory):
    repo.fake_agent(agent, branch)
    result = repo.cli(repo.main, "add", "--harness", agent, "--shell", "new task")
    target = repo.pool / directory
    assert result.stdout == f"{target}\n"
    assert repo.git(target, "branch", "--show-current") == branch


def test_go_preserves_options_in_prompt_and_prints_launch_command(repo):
    repo.fake_agent()
    repo.env.update(AGENT_MODEL="my model", AGENT_EFFORT="off")
    result = repo.cli(repo.main, "add", "--go", "--", "fix", "--login", "redirect")
    target = repo.pool / "fix-task"
    lines = result.stdout.splitlines()
    assert lines[:-1] == [str(target)]
    assert shlex.split(lines[-1]) == [
        "cd",
        str(target),
        "&&",
        "pi",
        "--model",
        "my model",
        "--thinking",
        "off",
        "--",
        "fix --login redirect",
    ]


def test_switch_requires_an_explicit_target_without_a_terminal(repo):
    child = repo.child()
    missing = repo.cli(repo.main, "switch", status=2)
    assert missing.stderr
    selected = repo.cli(repo.main, "switch", "feat/sidebar")
    assert selected.stdout == f"{child}\n"


@pytest.mark.parametrize("inside", [True, False], ids=["inside", "outside"])
def test_remove_without_force_preserves_directory_until_drain(repo, inside):
    child = repo.child()
    tip = repo.git(child, "rev-parse", "HEAD")
    repo.cli(child if inside else repo.main, "remove", "--yes", "feat/sidebar")
    assert (
        repo.marker(child).read_bytes()
        == f"branch=feat/sidebar\ncommit={tip}\n".encode()
    )
    assert repo.git(child, "branch", "--show-current") == "dropped/feat/sidebar"
    repo.cli(repo.main, "drain")
    assert not child.exists()
    assert not repo.git(repo.main, "branch", "--list", "dropped/feat/sidebar")


@pytest.fixture
def queued_tree(repo):
    # Reproduce the on-disk contract without using the removal code under test.
    child = repo.child()
    tip = repo.git(child, "rev-parse", "HEAD")
    repo.marker(child).write_bytes(f"branch=feat/sidebar\ncommit={tip}\n".encode())
    repo.git(child, "branch", "-m", "dropped/feat/sidebar")
    return child


def test_queue_survives_help_and_invalid_arguments(repo, queued_tree):
    for action in ("add", "remove", "switch", "drain"):
        assert "usage:" in repo.cli(repo.main, action, "--help").stdout
    repo.cli(repo.main, "add", "--go", "fix/one", status=2)
    repo.cli(repo.main, "remove", "--invalid", status=2)
    assert repo.git(queued_tree, "branch", "--show-current") == "dropped/feat/sidebar"
    assert repo.marker(queued_tree).is_file()


@pytest.mark.parametrize("repeat, status", [(False, 2), (True, 0)])
def test_missing_or_repeated_remove_does_not_drain_target(
    repo, queued_tree, repeat, status
):
    before = repo.marker(queued_tree).read_bytes()
    args = ("--yes", "feat/sidebar") if repeat else ()
    repo.cli(repo.main, "remove", *args, status=status)
    assert repo.marker(queued_tree).read_bytes() == before
    assert repo.git(queued_tree, "branch", "--show-current") == "dropped/feat/sidebar"


def test_drain_removes_queued_tree_only_from_outside(repo, queued_tree):
    repo.cli(queued_tree, "drain")
    assert queued_tree.is_dir()
    repo.cli(repo.main, "drain")
    assert not queued_tree.exists()
    assert not repo.git(repo.main, "branch", "--list", "dropped/feat/sidebar")


def test_drain_keeps_untracked_work_in_queued_tree(repo, queued_tree):
    note = queued_tree / "draft"
    note.write_text("keep me")
    repo.cli(repo.main, "drain")
    assert note.read_text() == "keep me"
    assert repo.git(queued_tree, "branch", "--show-current") == "dropped/feat/sidebar"
