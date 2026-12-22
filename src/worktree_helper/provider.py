"""Single-action worktree provider for hosts that manage their own Git lists."""

import json
import re

from . import add, remove
from .git import Error, Repo, git
from .rpc import canonical_path, read_request

PROTOCOL = "worktree-provider/1"
COMMON = {"protocol", "action", "source", "commonDir"}
TARGET = {"sourceIdentity", "path", "branch"}
DELETE = TARGET | {"head", "gitDir", "stamp"}
FIELDS = {
    "capabilities": set(),
    "create": TARGET | {"base"},
    "previewDelete": DELETE,
    "delete": DELETE,
}


def _delete(repo: Repo, req: dict) -> dict:
    """Verify the host's target snapshot before previewing or queuing deletion."""
    target = repo.at(canonical_path(req["path"]))
    if (
        req["branch"] != target.branch
        or req["head"] != target.head
        or req["gitDir"] != str(target.git_dir)
        or req["stamp"] != list(target.stamp)
    ):
        raise Error("stale", "Target worktree changed")
    preview = req["action"] == "previewDelete"
    renamed = remove.queue_clean(repo, target, preview=preview)
    if preview:
        effect = (
            f"分支 {renamed} 已在延迟删除队列中。"
            if target.queued
            else f"将分支改名为 {renamed} 并排队删除。"
        )
        return dict(
            effect=effect + "当前保留目录。后续清理会移除目录及本地分支，"
            "可能丢失忽略文件和未合并提交。"
        )
    return dict(status="accepted", path=str(target.path), branch=renamed)


def dispatch(req: dict) -> dict:
    """Bind each request to one checkout and serialize changes to its repository."""
    action = req.get("action")
    if (
        req.get("protocol") != PROTOCOL
        or not isinstance(action, str)
        or action not in FIELDS
    ):
        raise Error("unsupported", "Unsupported provider protocol or action")
    if req.keys() != COMMON | FIELDS[action]:
        raise Error("invalid-target", "Missing or unexpected request field")
    repo = Repo(canonical_path(req.get("source")))
    if repo.root != repo.cwd or repo.common != canonical_path(req.get("commonDir")):
        raise Error("invalid-target", "Wrong source checkout or Git common directory")
    if action == "capabilities":
        return dict(actions=["create", "previewDelete", "delete"])
    with repo.lock():
        source = repo.at(repo.root)
        if source.prunable or req.get("sourceIdentity") != list(source.identity):
            raise Error("stale", "Source worktree changed")
        if action in ("previewDelete", "delete"):
            return _delete(repo, req)
        branch, base = req.get("branch"), req.get("base")
        if (
            not isinstance(branch, str)
            or not isinstance(base, str)
            or len(base) != len(source.head)
            or not re.fullmatch(r"[0-9a-f]+", base)
            or git(repo.root, "cat-file", "-t", base).stdout != "commit\n"
        ):
            raise Error("invalid-target", "Expected a branch name and full commit ID")
        path = canonical_path(req.get("path"))
        options = add.CreateOptions(require_new=True, base=base, destination=path)
        add.create(repo, source, branch, options)
        return dict(path=str(path), branch=branch)


def serve() -> int:
    """Report verified partial creations and lock contention to the host."""
    req = {}
    try:
        req = read_request()
        result = dispatch(req)
    except (Error, OSError, ValueError, RuntimeError) as exc:
        message = f"{exc.code}: {exc}" if isinstance(exc, Error) else str(exc)
        failure: dict[str, object] = dict(protocol=PROTOCOL, ok=False, error=message)
        if (
            isinstance(exc, Error)
            and exc.code == "partial"
            and exc.data.get("verified")
        ):
            failure["created"] = dict(path=exc.data["path"], branch=exc.data["branch"])
        if (
            isinstance(exc, Error)
            and exc.code == "busy"
            and req.get("action") == "create"
        ):
            failure["notStarted"] = True
        print(json.dumps(failure))
        return 1
    print(json.dumps(dict(protocol=PROTOCOL, ok=True, **result)))
    return 0
