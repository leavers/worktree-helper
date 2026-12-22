"""Select and run a supported agent, or enter an interactive shell."""

import json
import os
import shlex
import shutil
import sys
from dataclasses import dataclass
from pathlib import Path

HARNESSES = ("claude", "codex", "pi", "agy")


@dataclass(frozen=True)
class Agent:
    """Selected CLI and optional overrides for the user's agent defaults."""

    harness: str
    model: str = ""
    effort: str = ""
    prompt: str | None = None


def choose_harness(requested: str) -> str:
    """Prefer the explicit CLI, the user's default, then the first available CLI."""
    name = requested or os.environ.get("AGENT_HARNESS", "").strip()
    if not name:
        for candidate in HARNESSES:
            if shutil.which(candidate):
                return candidate
        raise ValueError(f"no supported agent CLI found ({', '.join(HARNESSES)})")
    if name not in HARNESSES:
        raise ValueError(f"unsupported harness {name!r} ({', '.join(HARNESSES)})")
    if not shutil.which(name):
        raise ValueError(f"{name} not found")
    return name


def _command(harness: str, model: str, effort: str, prompt: str | None) -> list[str]:
    """Translate shared model and effort settings into harness-specific arguments."""
    if harness not in HARNESSES:
        raise ValueError(f"unsupported harness {harness!r}")
    command = [harness]
    model = model or os.environ.get("AGENT_MODEL", "").strip()
    effort = effort or os.environ.get("AGENT_EFFORT", "").strip()
    if model:
        command.extend(["--model", model])
    if effort:
        if harness == "pi":
            command.extend(["--thinking", effort])
        elif harness == "codex":
            level = "minimal" if effort == "off" else effort
            command.extend(["-c", f"model_reasoning_effort={json.dumps(level)}"])
        else:
            command.extend(["--effort", "low" if effort == "off" else effort])
    if prompt is not None:
        command.extend(["-i" if harness == "agy" else "--", prompt])
    return command


def start(directory: Path, agent: Agent | None = None) -> int:
    """Run the selection at a terminal or print a pasteable command for scripts."""
    if agent is None:
        command = [os.environ.get("SHELL") or "sh", "-i"]
    else:
        command = _command(agent.harness, agent.model, agent.effort, agent.prompt)
    if sys.stdin.isatty() and sys.stdout.isatty():
        os.chdir(directory)
        os.execvp(command[0], command)
    print(directory)
    if agent is not None:
        print(f"cd {shlex.quote(str(directory))} && {shlex.join(command)}")
    return 0
