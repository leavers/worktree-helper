"""Queue a worktree or explicitly remove it from outside the target."""

import os
from dataclasses import dataclass, replace
from pathlib import Path

from .drain import (
    DeleteChecks,
    check_clean_checkout,
    check_marker,
    check_tree,
    delete,
    drain,
    marker_content,
)
from .git import Error, Repo, Tree, check_new_branch, git


@dataclass(frozen=True)
class Cleanup:
    """Paths to preserve and identities approved for draining earlier requests.

    An empty allowlist forbids all earlier removals. Only the CLI passes None
    to consider every queued worktree.
    """

    protected: set[Path]
    allow: set[tuple[str, ...]] | None


def validate(repo: Repo, target: Tree, force: bool, protected: set[Path]) -> None:
    """Check whether the target can be removed now or renamed into the queue."""
    check_tree(repo, target, protected)
    if force:
        if repo.cwd.is_relative_to(target.path):
            raise Error("protected", f"Cannot remove current worktree: {target.path}")
    elif target.queued:
        check_marker(target)
    elif not target.branch:
        raise Error("invalid-target", "Cannot queue a detached worktree")
    else:
        marker = target.git_dir / "drop-pending"
        if marker.exists(follow_symlinks=False):
            raise Error("invalid-target", f"Drop marker already exists: {marker}")
        renamed = f"dropped/{target.branch}"
        # An orphan checkout owns a name even before its first commit.
        for other in repo.trees():
            if other.branch == renamed:
                raise Error(
                    "protected", f"Branch {renamed} is reserved by {other.path}"
                )
        check_new_branch(repo, renamed, target.head)


def _queue(repo: Repo, target: Tree, branch: str, renamed: str) -> None:
    """Pair a private marker with the rename and undo our marker on failure."""
    marker = target.git_dir / "drop-pending"
    content = marker_content(branch, target.head)
    queued = replace(target, branch=renamed)
    with marker.open("x+b") as stream:
        stream.write(content)
        stream.flush()
        try:
            git(target.path, "branch", "-m", "--", branch, renamed)
            check_tree(repo, queued, set())
            check_marker(queued)
        except (Error, OSError) as exc:
            # Git may rename the branch before failing to update its config.
            # Do not leave an executable queue entry after reporting failure.
            current = repo.at(target.path)
            stream.seek(0)
            if (
                current.identity in (target.identity, queued.identity)
                and stream.read(len(content) + 1) == content
                and os.path.samestat(os.fstat(stream.fileno()), marker.lstat())
            ):
                marker.unlink()
                if current.identity == queued.identity:
                    raise Error(
                        "partial",
                        f"Renamed to {renamed} but not queued: {exc}",
                        renamed=renamed,
                        queued=False,
                    ) from exc
            raise


def queue_clean(repo: Repo, target: Tree, *, preview: bool) -> str:
    """Queue only this clean checkout. Never process earlier removals."""
    validate(repo, target, False, {repo.root})
    check_clean_checkout(target)
    if not target.branch:
        raise Error("invalid-target", "Cannot queue a detached worktree")
    if target.queued:
        return target.branch
    renamed = f"dropped/{target.branch}"
    if not preview:
        _queue(repo, target, target.branch, renamed)
    return renamed


def remove(repo: Repo, target: Tree, force: bool, cleanup: Cleanup) -> dict:
    """Drain approved older entries once, then revalidate and act on this target."""
    protected = cleanup.protected
    validate(repo, target, force, protected)
    repeated = target.queued and not force
    branch = check_marker(target) if repeated else target.branch
    result = dict(path=str(target.path), branch=branch, drained=[], kept=[])
    if not repeated:
        source = repo.at(repo.root)
        status = target.status()
        try:
            result.update(
                drain(repo, {source.path, target.path}, protected, cleanup.allow)
            )
            if repo.at(repo.root).identity != source.identity:
                raise Error("stale", f"Source worktree changed: {repo.root}")
            validate(repo, target, force, protected)
            if force:
                checks = DeleteChecks(force_status=status)
                delete(repo, target, protected | {repo.root, repo.cwd}, checks)
            elif target.status() != status:
                raise Error("stale", f"Status changed at {target.path}")
            elif branch:
                _queue(repo, target, branch, f"dropped/{branch}")
        except (Error, OSError) as exc:
            code = exc.code if isinstance(exc, Error) else "partial"
            if isinstance(exc, Error):
                result.update(exc.data)
            if result["drained"]:
                code = "partial"
            message = f"Failed to remove {target.path}: {exc}"
            raise Error(code, message, **result) from exc
    return {
        **result,
        "queued": not force,
        "alreadyQueued": repeated,
        "renamed": None if force else f"dropped/{branch}",
    }
