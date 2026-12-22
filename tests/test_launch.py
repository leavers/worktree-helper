import json
import os
import shlex
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
from conftest import init_empty_repo, run_git

from worktree_helper.terminal.launch import Agent, choose_harness, start
from worktree_helper.terminal.naming import generate_branch


@pytest.fixture
def tools(tmp_path, monkeypatch):
    for key in list(os.environ):
        if key.startswith("GIT_"):
            monkeypatch.delenv(key)
    for key in ("AGENT_HARNESS", "AGENT_MODEL", "AGENT_EFFORT"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", os.devnull)
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    monkeypatch.setenv("LOG", str(tmp_path / "calls"))
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    git = shutil.which("git")
    assert git
    (bin_dir / "git").symlink_to(git)
    monkeypatch.setenv("PATH", str(bin_dir))
    return tmp_path


def launcher(tools: Path, name: str, *answers: str, concurrent_branch="") -> Path:
    executable = tools / "bin" / name
    executable.write_text(
        f"#!{sys.executable}\n"
        "import json, os, subprocess, sys\n"
        "from pathlib import Path\n"
        "log = Path(os.environ['LOG'])\n"
        f"branch = {concurrent_branch!r}\n"
        "if branch and not log.exists():\n"
        "    subprocess.run(['git', 'branch', branch], check=True)\n"
        "record = [os.getcwd(), Path(sys.argv[0]).name, *sys.argv[1:]]\n"
        "with log.open('a') as out: print(json.dumps(record), file=out)\n"
        f"answers = {answers!r}\n"
        "if answers: print(answers[len(log.read_text().splitlines()) - 1])\n"
    )
    executable.chmod(0o755)
    return executable


def test_choose_explicit_then_environment_then_first_installed(tools, monkeypatch):
    with pytest.raises(ValueError, match="no supported"):
        choose_harness("")
    launcher(tools, "pi")
    launcher(tools, "claude")
    assert choose_harness("") == "claude"
    monkeypatch.setenv("AGENT_HARNESS", " pi ")
    assert choose_harness("") == "pi"
    assert choose_harness("claude") == "claude"
    with pytest.raises(ValueError, match="agy not found"):
        choose_harness("agy")
    with pytest.raises(ValueError, match="unsupported"):
        choose_harness("git")


@pytest.fixture
def noninteractive_tools(tools, monkeypatch):
    monkeypatch.setenv("AGENT_MODEL", "my model")
    monkeypatch.setenv("AGENT_EFFORT", "off")
    return tools


@pytest.mark.parametrize(
    "harness, flags",
    [
        ("pi", ["--thinking", "off", "--"]),
        ("claude", ["--effort", "low", "--"]),
        ("agy", ["--effort", "low", "-i"]),
        ("codex", ["-c", 'model_reasoning_effort="minimal"', "--"]),
    ],
)
def test_print_copyable_command_only_when_noninteractive(
    noninteractive_tools, capsys, harness, flags
):
    launcher(noninteractive_tools, harness)
    directory = noninteractive_tools / "Jane's work tree"
    directory.mkdir()
    prompt = "--fix '" + '"a b" $(false)'
    assert start(directory, Agent(harness, prompt=prompt)) == 0
    output = capsys.readouterr()
    first, command = output.out.splitlines()
    assert first == str(directory)
    assert shlex.split(command) == [
        "cd",
        str(directory),
        "&&",
        harness,
        "--model",
        "my model",
        *flags,
        prompt,
    ]
    assert not (noninteractive_tools / "calls").exists()
    assert start(directory, None) == 0
    assert capsys.readouterr().out == f"{directory}\n"


@pytest.mark.parametrize(
    "agent, expected",
    [
        ("", ["fake-shell", "-i"]),
        ("agy", ["agy", "--model", "m1", "--effort", "high", "-i", "--go now"]),
        ("pi", ["pi", "--model", "m1", "--thinking", "high"]),
    ],
)
def test_tty_passes_argv_and_working_directory(tools, monkeypatch, agent, expected):
    executable = launcher(tools, agent or "fake-shell")
    monkeypatch.setenv("SHELL", str(executable))
    monkeypatch.setenv("AGENT_MODEL", "default")
    monkeypatch.setenv("AGENT_EFFORT", "off")
    program = (
        "import sys\nfrom pathlib import Path\n"
        "from worktree_helper.terminal.launch import Agent, start\n"
        "harness = sys.argv[1]\n"
        "prompt = '--go now' if harness == 'agy' else None\n"
        "agent = Agent(harness, 'm1', 'high', prompt) if harness else None\n"
        "sys.exit(start(Path(sys.argv[2]), agent))"
    )
    master, slave = os.openpty()
    try:
        subprocess.run(
            [sys.executable, "-c", program, agent, str(tools)],
            stdin=slave,
            stdout=slave,
            check=True,
            timeout=5,
        )
    finally:
        os.close(slave)
        os.close(master)
    assert json.loads((tools / "calls").read_text()) == [str(tools), *expected]


@pytest.fixture
def repo(tools):
    root = tools / "repo"
    init_empty_repo(root)
    for branch in ("refactor", "fix/taken", "docs/topic/details"):
        run_git(root, "branch", branch)
    run_git(root, "update-ref", "refs/remotes/origin/fix/taken-2", "HEAD")
    return root


@pytest.mark.parametrize(
    "agent, flags",
    [
        ("agy", ["--effort", "low", "-p"]),
        ("claude", ["-p", "--effort", "low", "--"]),
        ("codex", ["exec", "-c", 'model_reasoning_effort="minimal"', "--"]),
        ("pi", ["-p", "--thinking", "off", "--"]),
    ],
)
def test_name_branch_from_invoking_tree(repo, tools, agent, flags):
    launcher(tools, agent, "`rw/sidebar`")
    assert generate_branch(repo, agent, "改写侧栏") == "rw/sidebar"
    *command, prompt = json.loads((tools / "calls").read_text())
    assert command == [str(repo), agent, *flags]
    assert "rw" in prompt and "改写侧栏" in prompt


@pytest.mark.parametrize(
    "rejected",
    [
        "fix/taken",
        "fix/taken-2",
        "refactor/item",
        "docs/topic",
        "feat/bad_suffix",
        "feat/a/b",
        "dropped/foo",
        "fix/" + "a" * 47,
    ],
)
def test_reprompt_for_invalid_or_conflicting_name(repo, tools, rejected):
    launcher(tools, "pi", rejected, "feat/sidebar")
    assert generate_branch(repo, "pi", "task") == "feat/sidebar"
    first, second = [
        json.loads(line)[-1] for line in (tools / "calls").read_text().splitlines()
    ]
    assert "refactor/*" in first and "fix/taken-2" in first
    assert rejected in second


def test_number_repeated_name_without_reusing_origin_or_local_ref(repo, tools):
    launcher(tools, "pi", "fix/taken", "fix/taken")
    assert generate_branch(repo, "pi", "task") == "fix/taken-3"


def test_recheck_refs_after_agent_returns(repo, tools):
    launcher(tools, "pi", "feat/late", "feat/free", concurrent_branch="feat/late")
    assert generate_branch(repo, "pi", "task") == "feat/free"


@pytest.mark.parametrize("name", ["refactor/item", "fix/../bad", "not a branch"])
def test_stop_after_two_unusable_answers(repo, tools, name):
    launcher(tools, "pi", name, name)
    with pytest.raises(ValueError, match="no usable branch"):
        generate_branch(repo, "pi", "task")
