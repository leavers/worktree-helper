"""Verify queued worktrees against both Git and their private markers."""

import os
import stat
from dataclasses import dataclass, replace
from pathlib import Path

from .git import Error, Repo, Tree, git


def check_tree(
    repo: Repo, tree: Tree, protected: set[Path], reserved: str | None = None
) -> None:
    """Revalidate the snapshot and all paths or refs a removal could affect."""
    if tree.path == repo.main or tree.main or tree.prunable or not tree.head.strip("0"):
        raise Error("invalid-target", f"Main or unavailable worktree: {tree.path}")
    if any(path.is_relative_to(tree.path) for path in protected):
        raise Error("protected", f"Protected worktree: {tree.path}")
    current = None
    for other in repo.trees():
        if other.path == tree.path:
            if current is not None:
                raise Error("invalid-target", f"Duplicate registration: {tree.path}")
            current = other
        elif other.path.is_relative_to(tree.path):
            raise Error("protected", f"Contains another worktree: {other.path}")
        elif other.branch and other.branch == (tree.branch or reserved):
            raise Error("protected", f"Branch is also checked out at {other.path}")
    if current is None or current.prunable or current.identity != tree.identity:
        raise Error("stale", f"Worktree changed: {tree.path}")
    if current.locked:
        raise Error("protected", f"Locked worktree: {tree.path}")
    if (tree.git_dir / "index.lock").exists(follow_symlinks=False):
        raise Error("busy", f"Index is locked at {tree.path}")
    sym = git(tree.path, "symbolic-ref", "--no-recurse", "-q", "HEAD", check=False)
    if tree.branch:
        ref = f"refs/heads/{tree.branch}"
        if sym.returncode or sym.stdout.rstrip("\n") != ref:
            raise Error("stale", f"Unexpected HEAD at {tree.path}")
    elif sym.returncode != 1:
        raise Error("stale", f"Expected detached HEAD at {tree.path}")
    if git(tree.path, "rev-parse", "--verify", "HEAD").stdout.strip() != tree.head:
        raise Error("stale", f"HEAD changed at {tree.path}")


def marker_content(branch: str, head: str) -> bytes:
    """Encode the original branch name and commit in the on-disk queue format."""
    return os.fsencode(f"branch={branch}\ncommit={head}\n")


def check_marker(tree: Tree) -> str:
    """Return the original branch only for a private, matching regular file."""
    branch = (tree.branch or "").removeprefix("dropped/")
    marker = tree.git_dir / "drop-pending"
    expected = marker_content(branch, tree.head)
    if tree.queued and branch and not branch.startswith("dropped/"):
        try:
            fd = os.open(marker, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            with os.fdopen(fd, "rb") as stream:
                info = os.fstat(fd)
                if (
                    stat.S_ISREG(info.st_mode)
                    and info.st_nlink == 1
                    and stream.read(len(expected) + 1) == expected
                ):
                    return branch
        except OSError as exc:
            raise Error("invalid-target", f"Unreadable marker {marker}: {exc}") from exc
    raise Error("stale", f"Drop marker does not match branch and HEAD at {tree.path}")


def _check_clean(repo: Repo, tree: Tree, expected_main: str | None) -> None:
    """Require a queue marker or a verified merge into the previewed main commit."""
    if expected_main is not None:
        main = repo.at(repo.main)
        if main.prunable or main.head != expected_main:
            raise Error("stale", "Main worktree changed. Preview again.")
    if expected_main is None or tree.queued:
        check_marker(tree)
    else:
        if not tree.branch or tree.pending:
            raise Error("protected", "Expected a branch without a pending removal")
        if git(
            repo.root,
            "merge-base",
            "--is-ancestor",
            tree.head,
            expected_main,
            check=False,
        ).returncode:
            raise Error("protected", "Branch is not known to be merged")
    check_clean_checkout(tree)


def check_clean_checkout(tree: Tree) -> None:
    """Reject visible changes and index flags that could conceal tracked edits."""
    if tree.status():
        raise Error("protected", f"Uncommitted or untracked files in {tree.path}")
    # Both status and worktree remove can miss tracked edits when the index
    # marks a file assume-unchanged (lowercase) or skip-worktree (S).
    entries = git(tree.path, "ls-files", "-v", "-z").stdout.split("\0")
    if any(entry and not entry.startswith("H ") for entry in entries):
        raise Error("protected", f"Index flags may hide changes in {tree.path}")


def _check_ref(repo: Repo, ref: str, head: str) -> None:
    """Require a direct ref still pointing at the expected commit."""
    sym = git(repo.root, "symbolic-ref", "-q", ref, check=False)
    if (
        sym.returncode != 1
        or git(repo.root, "rev-parse", "--verify", ref).stdout.strip() != head
    ):
        raise Error("stale", f"Reference changed: {ref}")


def _recover(repo: Repo, tree: Tree, protected: set[Path], deleted: bool) -> None:
    """Restore a deleted branch and reattach HEAD only if ownership still matches."""
    ref = f"refs/heads/{tree.branch}"
    if deleted:
        # Empty old value is Git's atomic create. Never replace a new branch,
        # even one pointing to the same commit.
        git(repo.root, "update-ref", "--no-deref", ref, tree.head, "")
    check_tree(repo, replace(tree, branch=None), protected, tree.branch)
    _check_ref(repo, ref, tree.head)
    try:
        git(
            tree.path,
            "update-ref",
            "--stdin",
            input=f"option no-deref\nsymref-update HEAD {ref} oid {tree.head}\n",
        )
    except Error as exc:
        raise Error(
            "partial", f"Cannot reattach HEAD (requires Git symref-update): {exc}"
        ) from exc


def _check_permissions(path: Path) -> None:
    """Check directory access before Git can unregister a partly removed tree."""

    def inaccessible(exc: OSError) -> None:
        """Abort the walk if any directory cannot be inspected."""
        raise Error("protected", f"Cannot inspect {path}: {exc}") from exc

    if not os.access(path.parent, os.W_OK | os.X_OK):
        raise Error("protected", f"Cannot remove {path} from its parent")
    for directory, _, _ in path.walk(on_error=inaccessible):
        if not os.access(directory, os.R_OK | os.W_OK | os.X_OK):
            raise Error("protected", f"Cannot safely remove directory {directory}")


def _remove_checkout(repo: Repo, tree: Tree, args: tuple[str, ...]) -> None:
    """Treat Git removal errors as partial because files may already be gone."""
    try:
        git(repo.root, *args)
    except (Error, OSError) as exc:
        raise Error(
            "partial",
            f"Git removal failed at {tree.path}: {exc}. "
            "Check git worktree list and remaining files",
        ) from exc


@dataclass(frozen=True, kw_only=True)
class DeleteChecks:
    """By default only a clean, marked worktree can be deleted."""

    force_status: bytes | None = None
    expected_main: str | None = None

    def verify(self, repo: Repo, tree: Tree) -> None:
        """Recheck the confirmed status or the clean deletion requirements."""
        if self.force_status is None:
            _check_clean(repo, tree, self.expected_main)
        elif tree.status() != self.force_status:
            raise Error("stale", f"Status changed at {tree.path}")


def delete(
    repo: Repo, tree: Tree, protected: set[Path], checks: DeleteChecks = DeleteChecks()
) -> None:
    """Delete one checkout and attempt ref recovery if removal fails after detach."""
    check_tree(repo, tree, protected)
    checks.verify(repo, tree)
    _check_permissions(tree.path)
    flags = ["--force"] if checks.force_status is not None else []
    args = ("worktree", "remove", *flags, "--", str(tree.path))
    if not tree.branch:
        _remove_checkout(repo, tree, args)
        return
    detached = replace(tree, branch=None)
    ref = f"refs/heads/{tree.branch}"
    deleted = False
    # Detach without a checkout: never update the index or working files.
    git(tree.path, "update-ref", "--no-deref", "HEAD", tree.head, tree.head)
    try:
        check_tree(repo, detached, protected, tree.branch)
        _check_ref(repo, ref, tree.head)
        git(repo.root, "update-ref", "--no-deref", "-d", ref, tree.head)
        deleted = True
        check_tree(repo, detached, protected, tree.branch)
        checks.verify(repo, tree)
        exists = git(repo.root, "show-ref", "--verify", "--quiet", ref, check=False)
        if exists.returncode != 1:
            raise Error("stale", f"Reference reappeared: {ref}")
        _remove_checkout(repo, tree, args)
    except (Error, OSError) as exc:
        try:
            _recover(repo, tree, protected, deleted)
        except (Error, OSError) as recovery:
            raise Error(
                "partial",
                f"{exc}. Recovery failed: {recovery}. Inspect {tree.path} "
                "with git worktree list. Preserve remaining files and compare "
                f"{ref} to {tree.head}. "
                "Only if still registered, check git status before reattaching HEAD",
            ) from exc
        # Restoring the reference says nothing about files Git may have removed.
        code = "partial" if isinstance(exc, Error) and exc.code == "partial" else "git"
        raise Error(code, f"{exc}. Restored {tree.branch} at {tree.path}") from exc


def _unmatched_marker(tree: Tree) -> dict[str, str] | None:
    """Flag an interrupted removal or manual branch switch for inspection."""
    if tree.prunable or not (tree.git_dir / "drop-pending").exists(
        follow_symlinks=False
    ):
        return None
    return {
        "path": str(tree.path),
        "reason": "Unmatched marker. Inspect git status, HEAD and "
        "drop-pending before reattaching the queued branch",
    }


def drain(
    repo: Repo,
    exclude: set[Path],
    protected: set[Path],
    allow: set[tuple[str, ...]] | None,
) -> dict:
    """Process eligible queue entries in order, stopping on a partial removal."""
    drained, kept = [], []
    blocked = exclude | protected | {repo.root, repo.cwd}
    trees = repo.trees()
    for index, tree in enumerate(trees):
        if not tree.queued:
            if warning := _unmatched_marker(tree):
                kept.append(warning)
            continue
        try:
            if allow is not None and tree.identity not in allow:
                raise Error("protected", "Not on this operation's cleanup allowlist")
            delete(repo, tree, blocked)
            drained.append(str(tree.path))
        except (Error, OSError) as exc:
            entry = {"path": str(tree.path), "reason": str(exc)}
            if isinstance(exc, Error) and exc.code == "partial":
                kept.extend(
                    {"path": str(later.path), "reason": "Stopped after cleanup failure"}
                    for later in trees[index + 1 :]
                    if later.pending
                )
                raise Error(
                    "partial",
                    f"Cleanup stopped at {tree.path}: {exc}",
                    drained=drained,
                    kept=kept,
                    failed=[entry],
                ) from exc
            kept.append(entry)
    return {"drained": drained, "kept": kept}
