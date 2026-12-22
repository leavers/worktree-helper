"""Resolve a registered worktree without changing directories or starting a shell."""

import shutil
import subprocess
import sys

from ..git import Error, Repo, Tree


def _pick(trees: list[Tree]) -> Tree | None:
    """Select one registry entry with fzf or a numbered terminal prompt."""
    if not trees:
        raise Error("invalid-target", "No eligible worktrees")
    # Escape control characters and map exact rows back to registry entries.
    rows = {
        f"{i}) {tree.branch or '(detached)'}  {str(tree.path)!r}": tree
        for i, tree in enumerate(trees, 1)
    }
    menu = "\n".join(rows) + "\n"
    if fzf := shutil.which("fzf"):
        result = subprocess.run(
            [fzf, "--prompt=Worktree> ", "--height=40%", "--reverse", "--no-multi"],
            input=menu,
            stdout=subprocess.PIPE,
            text=True,
        )
        row = result.stdout.removesuffix("\n")
        if result.returncode in (1, 130) or (not result.returncode and not row):
            return None
        if result.returncode or row not in rows:
            raise Error("invalid-target", "fzf did not return a valid worktree")
        return rows[row]
    print(menu, file=sys.stderr, end="")
    print("Worktree number (Enter cancels): ", file=sys.stderr, end="", flush=True)
    answer = sys.stdin.readline().strip()
    if not answer:
        return None
    for number, tree in enumerate(trees, 1):
        if answer == str(number):
            return tree
    raise Error("invalid-target", f"Invalid worktree number {answer!r}")


def _match(repo: Repo, target: str, removing: bool) -> Tree:
    """Resolve a path, basename or branch only when it identifies a single tree."""
    if not target:
        raise Error("invalid-target", "Missing worktree target")
    try:
        path = (repo.cwd / target).resolve(strict=True)
    except OSError:
        path = None  # A branch name need not exist as a filesystem path.
    matches = [
        tree
        for tree in repo.trees()
        if tree.path == path
        or target in (tree.branch, tree.path.name)
        or (removing and tree.branch == f"dropped/{target}")
    ]
    if not matches:
        raise Error("invalid-target", f"No registered worktree matches {target!r}")
    if len(matches) > 1:
        raise Error("invalid-target", f"Ambiguous worktree {target!r}, use a full path")
    return matches[0]


def choose(repo: Repo, target: str | None, *, removing: bool = False) -> Tree | None:
    """Return one registered tree, or None for an interactive cancellation."""
    if target is not None:
        tree = _match(repo, target, removing)
    else:
        if not sys.stdin.isatty():
            raise Error("usage", "Pass a branch or path when stdin is not a terminal")
        trees = [t for t in repo.trees() if not t.prunable]
        if removing:
            trees = [t for t in trees if not t.main and not t.locked]
        else:
            trees = [t for t in trees if not t.pending]
        try:
            selected = _pick(trees)
        except KeyboardInterrupt:
            return None
        if selected is None:
            return None
        tree = repo.at(selected.path)
        if tree.identity != selected.identity:
            raise Error("invalid-target", "Worktree changed during selection")
    if tree.prunable:
        raise Error("invalid-target", f"Unavailable worktree: {tree.path}")
    if not removing and tree.pending:
        raise Error("invalid-target", f"Worktree pending removal: {tree.path}")
    return tree
