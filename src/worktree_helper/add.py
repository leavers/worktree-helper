"""Create a linked checkout and preserve it on post-checkout failures."""

import os
import re
from dataclasses import dataclass
from pathlib import Path

from .config import worktrees_dir
from .drain import drain
from .git import Error, Repo, Tree, check_new_branch, git
from .include import copy_local


@dataclass(frozen=True, kw_only=True)
class CreateOptions:
    """Creation constraints supplied by the terminal, RPC or provider caller."""

    roots: set[Path] | None = None
    cleanup: bool = False
    require_new: bool = False
    base: str | None = None
    destination: Path | None = None


def _check_limits(parent: Path, name: str, child: str) -> None:
    """Check the full path and each new component on the destination filesystem."""
    # A missing prefix masks ENAMETOOLONG for later components. Ask the
    # filesystem that will actually hold the new directories, in bytes.
    ancestor = parent
    while True:
        try:
            ancestor.stat()
            break
        except FileNotFoundError:
            ancestor = ancestor.parent
    if not ancestor.is_dir() or not os.access(ancestor, os.W_OK | os.X_OK):
        raise Error("invalid-target", f"Invalid worktree parent: {ancestor}")
    limit = os.pathconf(ancestor, "PC_NAME_MAX")
    path_limit = os.pathconf(ancestor, "PC_PATH_MAX")
    target = parent / name / child
    if (
        limit >= 0
        and any(
            len(os.fsencode(part)) > limit
            for part in target.relative_to(ancestor).parts
        )
    ) or (path_limit >= 0 and len(os.fsencode(target)) >= path_limit):
        raise Error(
            "invalid-target", f"Worktree path exceeds filesystem limits: {target}"
        )


def _check_paths(repo: Repo, path: Path) -> None:
    """Check space for both the checkout name and Git's private metadata paths."""
    _check_limits(path.parent, path.name, ".git")
    try:
        path.lstat()
    except FileNotFoundError:
        pass
    else:
        raise Error("invalid-target", f"Path already exists: {path}")
    # Git disambiguates equal basenames in different pools by appending a
    # decimal sequence number to the private worktree directory.
    metadata = repo.common / "worktrees"
    suffix = 0
    while True:
        name = path.name + (str(suffix) if suffix else "")
        _check_limits(metadata, name, "logs/HEAD")
        try:
            (metadata / name).lstat()
        except FileNotFoundError:
            return
        suffix += 1


def _branch_tip(repo: Repo, ref: str) -> str | None:
    """Read the exact local ref without resolving a similarly named tag."""
    existing = git(repo.root, "show-ref", "--verify", "--hash", ref, check=False)
    return existing.stdout.strip() if existing.returncode == 0 else None


@dataclass(frozen=True)
class _Checkout:
    """A preflight snapshot to compare across cleanup and verify after checkout."""

    path: Path
    branch: str
    tip: str | None
    start: str

    def run(self, repo: Repo, result: dict) -> None:
        """Record any surviving checkout or branch, including after a hook failure."""
        self.path.parent.mkdir(parents=True, exist_ok=True)
        if self.path.resolve() != self.path:
            raise Error("stale", "Worktree pool changed")
        if self.tip:
            args = [str(self.path), self.branch]
        else:
            args = ["-b", self.branch, str(self.path), self.start]
        process = git(repo.root, "worktree", "add", *args, check=False)
        tree = next((t for t in repo.trees() if t.path == self.path), None)
        result["created"] = tree is not None
        if process.returncode:
            message = process.stderr.strip() or "Git checkout failed"
            # Another writer could own this ref. Only report its observed tip.
            if self.tip is None and (
                tip := _branch_tip(repo, f"refs/heads/{self.branch}")
            ):
                result["observedBranchTip"] = tip
                raise Error("partial", message)
            raise Error("git", message)
        if (
            not tree
            or tree.prunable
            or tree.branch != self.branch
            or tree.head != (self.tip or self.start)
        ):
            raise Error("partial", "Unexpected worktree identity after checkout")


def _destination(
    repo: Repo, source: Tree, branch: str, options: CreateOptions
) -> _Checkout:
    """Resolve a permitted destination and validate the source and branch together."""
    current = repo.at(repo.root)
    if current.identity != source.identity or current.prunable:
        raise Error("stale", "Source worktree changed")
    if current.pending:
        raise Error(
            "invalid-target", "Cannot create from a worktree queued for removal"
        )
    if not current.head.strip("0"):
        raise Error("invalid-target", "Make a commit before adding a worktree")
    if (
        not branch
        or branch == "dropped"
        or branch.startswith(("dropped/", "-"))
        or git(repo.root, "check-ref-format", "--branch", branch, check=False).stdout
        != branch + "\n"
    ):
        raise Error("invalid-target", f"Invalid or reserved branch: {branch}")
    slug = re.sub(r"[^A-Za-z0-9._-]+", "-", branch).strip("-") or "worktree"
    pool = worktrees_dir(repo)
    path = options.destination or pool / slug
    roots = options.roots
    if (
        path.parent != pool
        or path.name in {".", "..", ".git"}
        or (
            roots is not None
            and not any(path.is_relative_to(p) and path != p for p in roots)
        )
    ):
        raise Error("protected", f"Invalid or unauthorized destination: {path}")
    for other in repo.trees():
        if other.branch == branch:
            raise Error(
                "invalid-target", f"Already checked out, use switch: {other.path}"
            )
        if path == other.path or (other.pending and path.is_relative_to(other.path)):
            raise Error("invalid-target", f"Conflicting worktree: {other.path}")
    _check_paths(repo, path)
    ref = "refs/heads/" + branch
    symbolic = git(repo.root, "symbolic-ref", "--no-recurse", "-q", ref, check=False)
    if symbolic.returncode != 1:
        raise Error("invalid-target", f"Refusing symbolic branch: {ref}")
    tip = _branch_tip(repo, ref)
    if not tip:
        check_new_branch(repo, branch, source.head)
    return _Checkout(path, branch, tip, options.base or source.head)


def create(
    repo: Repo, source: Tree, branch: str, options: CreateOptions = CreateOptions()
) -> dict:
    """Create under the writer lock and report durable changes on partial failure."""
    checkout = _destination(repo, source, branch, options)
    path = checkout.path
    if options.require_new and checkout.tip:
        raise Error("stale", f"Generated branch is already in use: {branch}")
    result = dict(branch=branch, path=str(path), created=False)
    verified = False
    try:
        if options.cleanup:
            result.update(drain(repo, {repo.root}, set(), None))
            if _destination(repo, source, branch, options) != checkout:
                raise Error("stale", "Branch or pool changed while cleaning up")
        checkout.run(repo, result)
        verified = True
        copy_local(repo.root, path)
    except (Error, ValueError, OSError, RuntimeError) as exc:
        if verified and options.destination is not None:
            result["verified"] = True
        if isinstance(exc, Error) and not result["created"]:
            exc.data.update(result)
            raise
        raise Error("partial", f"{path}: {exc}", **result) from exc
    return result
