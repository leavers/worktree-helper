"""Ask an agent for a short, available project branch name."""

import os
import re
import subprocess
import sys
from pathlib import Path

_COMMANDS = {
    "claude": ["-p", "--effort", "low", "--"],
    "codex": ["exec", "-c", 'model_reasoning_effort="minimal"', "--"],
    "pi": ["-p", "--thinking", "off", "--"],
    "agy": ["--effort", "low", "-p"],
}
_CATEGORIES = ("feat", "fix", "perf", "chore", "docs", "refactor", "rw", "test")
_INSTRUCTION = (
    "Create a git branch name for this task. Reply with only the name. "
    f"Use <category>/<slug> with category one of {', '.join(_CATEGORIES)}. "
    "Use lowercase ASCII letters, digits and hyphens only. At most 50 characters."
)


def _ask(source: Path, harness: str, prompt: str) -> str:
    """Run the selected harness in the invoking tree with no interactive input."""
    if harness not in _COMMANDS:
        raise ValueError(f"unsupported harness {harness!r}")
    result = subprocess.run(
        [harness, *_COMMANDS[harness], prompt],
        cwd=source,
        text=True,
        capture_output=True,
        stdin=subprocess.DEVNULL,
    )
    sys.stderr.write(result.stderr)
    if result.returncode:
        raise ValueError(f"{harness} could not generate a branch name")
    return result.stdout.strip()


def _occupied(source: Path) -> set[str]:
    """Collect local and origin names that would conflict with a two-part ref."""
    result = subprocess.run(
        [
            "git",
            "for-each-ref",
            "--format=%(refname)",
            "refs/heads",
            "refs/remotes/origin",
        ],
        cwd=source,
        capture_output=True,
    )
    if result.returncode:
        raise ValueError(f"cannot list branch names: {os.fsdecode(result.stderr)}")
    names = set()
    for ref in result.stdout.splitlines():
        prefix = (
            b"refs/heads/"
            if ref.startswith(b"refs/heads/")
            else b"refs/remotes/origin/"
        )
        name = os.fsdecode(ref.removeprefix(prefix))
        # All candidates have two components. A deeper ref blocks its parent.
        names.add("/".join(name.split("/", 2)[:2]))
        if "/" not in name:
            names.add(f"{name}/*")
    return names


def _candidate(answer: str) -> str:
    """Return the first short category/slug token, or an empty string to retry."""
    for token in answer.split():
        name = token.strip("`'\"")
        category, _, slug = name.partition("/")
        if (
            len(name) <= 50
            and category in _CATEGORIES
            and re.fullmatch(r"[a-z0-9][a-z0-9-]*", slug)
        ):
            return name
    return ""


def generate_branch(source: Path, harness: str, prompt: str) -> str:
    """Generate a branch name relative to the invoking checkout."""
    occupied = _occupied(source)
    feedback = ""
    for _ in range(2):
        # Bound the argv hint for large repos. Validation uses the full ref set.
        note = ", ".join(sorted(occupied))[:16000]
        question = f"{_INSTRUCTION} Unusable names: {note}. Task: {prompt}{feedback}"
        answer = _ask(source, harness, question)
        name = _candidate(answer)
        occupied = _occupied(source)
        if name and name not in occupied and name.partition("/")[0] not in occupied:
            return name
        feedback = (
            f" Previous answer rejected: {answer[:200]}. Return a different valid name."
        )
    if not name or name.partition("/")[0] in occupied:
        raise ValueError(f"no usable branch name from {harness}")
    suffix = 2
    while f"{name}-{suffix}" in occupied:
        suffix += 1
    numbered = f"{name}-{suffix}"
    if len(numbered) > 50:
        raise ValueError(f"generated name exceeds 50 characters: {numbered}")
    return numbered
