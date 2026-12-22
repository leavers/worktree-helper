"""Terminal interface. Interactive decisions always happen outside the writer lock."""

import argparse
import json
import re
import sys
from pathlib import Path

from .git import Error, Repo, Tree
from .terminal.launch import HARNESSES

RISK = "Cleanup may discard ignored files and unmerged commits in queued worktrees."


def parser() -> argparse.ArgumentParser:
    """Define the terminal commands and both one-request JSON entry points."""
    root = argparse.ArgumentParser(prog="worktree-helper", allow_abbrev=False)
    actions = root.add_subparsers(dest="action", required=True)
    add = actions.add_parser(
        "add", help="Create a worktree from a branch or task", allow_abbrev=False
    )
    add.add_argument(
        "subject", nargs="+", help="Branch or task. Use -- before task options."
    )
    add.add_argument("--harness", choices=HARNESSES, default="")
    add.add_argument("--model", default="")
    add.add_argument("--effort", default="")
    mode = add.add_mutually_exclusive_group()
    mode.add_argument(
        "--shell", action="store_true", help="Open a shell or print only the path"
    )
    mode.add_argument("--go", action="store_true", help="Send the task to the agent")
    for name, help_text in [
        ("switch", "Select and enter a worktree"),
        ("remove", "Queue a worktree for deletion"),
    ]:
        sub = actions.add_parser(name, help=help_text, allow_abbrev=False)
        sub.add_argument(
            "target", nargs="?", help="Branch or path. Interactive picker if omitted."
        )
        if name == "remove":
            sub.add_argument(
                "--force",
                action="store_true",
                help="Delete immediately from outside, losing local changes",
            )
            sub.add_argument(
                "--yes",
                action="store_true",
                help="Skip confirmation. Alone, this only queues removal.",
            )
    actions.add_parser("drain", help="Process pending removals. " + RISK)
    actions.add_parser("rpc", help="Process one JSON request on stdin")
    actions.add_parser("provider", help="Process one worktree-provider request")
    return root


def report(data: dict) -> None:
    """Keep operation details on stderr so scripts can consume paths on stdout."""
    if data:
        print(json.dumps(data, ensure_ascii=True), file=sys.stderr)


def _add(repo: Repo, args: argparse.Namespace) -> int:
    """Resolve the branch before locking and launch only after releasing the lock."""
    from . import add
    from .terminal import launch

    subject = " ".join(args.subject)
    task = bool(re.search(r"[^!-~]", subject))
    if not subject.strip() or (args.go and not task):
        raise Error("usage", "Provide a branch or task. --go requires a task.")
    source = repo.at(repo.root)
    if source.pending or source.prunable:
        raise Error("invalid-target", "Source unavailable or queued for removal")
    harness = launch.choose_harness(args.harness) if task or not args.shell else None
    branch = subject
    if task and harness:
        from .terminal.naming import generate_branch

        branch = generate_branch(repo.root, harness, subject)
    print(RISK, file=sys.stderr)
    options = add.CreateOptions(cleanup=True, require_new=task)
    with repo.lock():
        result = add.create(repo, source, branch, options)
    report(result)
    agent = None
    if not args.shell and harness is not None:
        agent = launch.Agent(
            harness, args.model, args.effort, subject if args.go else None
        )
    return launch.start(Path(result["path"]), agent)


def _confirm_removal(target: Tree, args: argparse.Namespace) -> bool:
    """Warn before cleanup and require explicit consent for unattended deletion."""
    print(RISK, file=sys.stderr)
    if args.force:
        print(
            "Immediate removal destroys uncommitted, untracked and ignored files "
            "and may lose unmerged commits.",
            file=sys.stderr,
        )
    if args.yes:
        return True
    if not sys.stdin.isatty():
        if args.force:
            raise Error("usage", "Non-interactive --force requires --yes")
        return True
    verb = "Delete now" if args.force else "Queue for removal"
    print(
        f"{verb} {str(target.path)!r} ({target.branch})? [y/N] ",
        end="",
        file=sys.stderr,
        flush=True,
    )
    return sys.stdin.readline().strip().lower() in ("y", "yes")


def _run(repo: Repo, args: argparse.Namespace) -> int:
    """Run a terminal action and recheck selections after interactive prompts."""
    from . import drain, remove
    from .terminal import launch, switch

    if args.action == "add":
        return _add(repo, args)
    if args.action == "drain":
        print(RISK, file=sys.stderr)
        with repo.lock():
            report(drain.drain(repo, {repo.root}, set(), None))
        return 0
    target = switch.choose(repo, args.target, removing=args.action == "remove")
    if not target:
        return 0
    if args.action == "switch":
        fresh = repo.at(target.path)
        if fresh.identity != target.identity or fresh.pending or fresh.prunable:
            raise Error("stale", "Selection changed")
        return launch.start(target.path)
    cleanup = remove.Cleanup(set(), None)
    remove.validate(repo, target, args.force, cleanup.protected)
    before = target.status()
    if not _confirm_removal(target, args):
        return 0
    with repo.lock():
        if target.status() != before:
            raise Error("stale", "Worktree status changed during confirmation")
        report(remove.remove(repo, target, args.force, cleanup))
    return 0


def main() -> int:
    """Route protocol requests directly and map terminal errors to exit codes."""
    args = parser().parse_args()
    if args.action == "provider":
        from .provider import serve

        return serve()
    if args.action == "rpc":
        from .rpc import serve

        return serve()
    try:
        return _run(Repo(Path.cwd()), args)
    except (Error, ValueError, OSError, RuntimeError) as exc:
        print(f"worktree-helper: {exc}", file=sys.stderr)
        if isinstance(exc, Error):
            report(exc.data)
            if exc.code == "usage":
                return 2
        return 1
