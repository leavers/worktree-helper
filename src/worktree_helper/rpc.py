"""One UTF-8 JSON request per process."""

import hashlib
import json
import sys
from pathlib import Path

from . import add, remove
from .drain import DeleteChecks, check_marker, delete
from .git import Error, Repo, Tree, git

REMOVAL_FIELDS = {"target", "preview", "protectedRoots", "drainAllowlist"}
ACTIONS = {
    "hello": set(),
    "list": set(),
    "previewRemove": {"target"},
    "queue": REMOVAL_FIELDS,
    "remove": REMOVAL_FIELDS,
    "drain": REMOVAL_FIELDS,
    "create": {"source", "branch", "createRoots"},
}
LIMIT = 1024 * 1024


def _status(tree: Tree) -> dict:
    """Count each rename once and preserve unknown status when Git cannot read it."""
    try:
        raw = tree.status()
    except OSError, Error:
        return dict(dirty=None, modifiedCount=None, untrackedCount=None)
    records = iter(raw.split(b"\0"))
    count = untracked = 0
    for record in records:
        if record:
            count += 1
            untracked += record.startswith(b"??")
            if b"R" in record[:2] or b"C" in record[:2]:
                next(records, None)
    return dict(
        dirty=bool(raw),
        modifiedCount=count,
        untrackedCount=untracked,
        statusDigest=hashlib.sha256(raw).hexdigest(),
    )


def _describe(tree: Tree) -> dict:
    """Expose registration, queue and status details for lists and previews."""
    marker_valid = None
    if tree.pending and not tree.prunable:
        try:
            check_marker(tree)
            marker_valid = True
        except Error, OSError:
            marker_valid = False
    return dict(
        markerValid=marker_valid,
        path=str(tree.path),
        identity=list(tree.identity),
        gitDir=str(tree.git_dir),
        branch=tree.branch,
        head=tree.head,
        main=tree.main,
        locked=tree.locked,
        lockReason=tree.lock_reason,
        detached=tree.branch is None,
        unavailable=tree.prunable,
        queued=tree.pending,
        **_status(tree),
    )


def _canonical(value) -> bytes:
    """Use the same deterministic JSON encoding for preview hashes and equality."""
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


def _preview(repo: Repo, target: Tree, trees: list[Tree]) -> dict:
    """Capture the target, source, merge status and possible cleanup side effects."""
    main = repo.at(repo.main)
    merged = git(
        repo.root, "merge-base", "--is-ancestor", target.head, main.head, check=False
    )
    original = (target.branch or "").removeprefix("dropped/")
    snapshot = dict(
        target=_describe(target),
        source=list(repo.at(repo.root).identity),
        mainHead=main.head,
        merged={0: True, 1: False}.get(merged.returncode),
        renamed=f"dropped/{original}" if original else None,
        candidates=[
            _describe(t)
            for t in trees
            if t.queued and t.path not in {repo.root, target.path}
        ],
    )
    return dict(
        snapshot=snapshot, digest=hashlib.sha256(_canonical(snapshot)).hexdigest()
    )


def canonical_path(value) -> Path:
    """Reject relative paths, symlink aliases and noncanonical spellings."""
    if isinstance(value, str) and "\0" not in value and Path(value).is_absolute():
        path = Path(value)
        if str(path.resolve()) == value:
            return path
    raise Error("invalid-target", "Expected a canonical absolute path")


def _lookup(trees: list[Tree], identity) -> Tree:
    """Require a live registration matching the client's entire identity tuple."""
    for tree in trees:
        if list(tree.identity) == identity and not tree.prunable:
            return tree
    raise Error("stale", "Worktree identity mismatch. Refresh the list.")


def _guard(req: dict, trees: list[Tree]) -> tuple[set[Path], set[tuple[str, ...]]]:
    """Resolve occupied roots and approved queue entries against the current list."""
    roots = req.get("protectedRoots")
    allow = req.get("drainAllowlist")
    if not isinstance(roots, list) or not isinstance(allow, list):
        raise Error("protected", "Missing or invalid cleanup protections")
    protected = {canonical_path(p) for p in roots}
    if protected - {tree.path for tree in trees if not tree.prunable}:
        raise Error("protected", "Cannot identify an occupied worktree")
    approved = set()
    for identity in allow:
        tree = _lookup(trees, identity)
        if not tree.queued:
            raise Error("protected", "Only pending worktrees can be allowlisted")
        approved.add(tree.identity)
    return protected, approved


def _create(repo: Repo, req: dict, trees: list[Tree]) -> dict:
    """Require an explicit branch and restrict creation to approved roots."""
    roots = req.get("createRoots")
    if not roots or not isinstance(roots, list):
        raise Error("protected", "Missing allowed creation roots")
    source = _lookup(trees, req.get("source"))
    branch = req.get("branch")
    if not isinstance(branch, str) or not branch:
        raise Error("invalid-target", "An explicit branch is required")
    options = add.CreateOptions(roots={canonical_path(p) for p in roots})
    return add.create(repo, source, branch, options)


def _verified_snapshot(
    repo: Repo, target: Tree, trees: list[Tree], previous: object
) -> dict:
    """Rebuild the preview under lock, ignoring entries queued after confirmation."""
    if not isinstance(previous, dict):
        raise Error("stale", "Missing removal preview")
    try:
        candidates = previous["snapshot"]["candidates"]
        paths = {entry["path"] for entry in candidates}
    except (TypeError, KeyError) as exc:
        raise Error("stale", "Missing removal preview") from exc
    preview = _preview(repo, target, [t for t in trees if str(t.path) in paths])
    # Python dict equality treats 0/1 as equal to false/true.
    if _canonical(previous) != _canonical(preview):
        raise Error("stale", "Removal preview changed. Preview again.")
    return preview["snapshot"]


def _write(repo: Repo, req: dict) -> dict:
    """Apply a locked request without expanding its confirmed cleanup scope."""
    trees = repo.trees()
    if req["action"] == "create":
        return _create(repo, req, trees)
    protected, allow = _guard(req, trees)
    target = _lookup(trees, req.get("target"))
    state = _verified_snapshot(repo, target, trees, req.get("preview"))
    if state["target"]["dirty"] is None:
        raise Error("protected", "Cannot verify target status")
    if req["action"] in ("remove", "drain"):
        if allow or state["target"]["dirty"] or state["merged"] is None:
            raise Error(
                "protected", "Expected one clean target with known merge status"
            )
        if req["action"] == "remove":
            if not state["merged"] or state["target"]["queued"]:
                raise Error("protected", "Expected a merged branch outside the queue")
        elif state["target"]["markerValid"] is not True:
            raise Error("protected", "Expected a valid queued worktree")
        blocked = protected | {repo.root, repo.cwd}
        delete(repo, target, blocked, DeleteChecks(expected_main=state["mainHead"]))
        return dict(path=str(target.path), branch=target.branch, removed=True)
    if allow - {tuple(c["identity"]) for c in state["candidates"]}:
        raise Error("protected", "Cleanup must be limited to previewed candidates")
    return remove.remove(repo, target, False, remove.Cleanup(protected, allow))


def dispatch(req: dict) -> dict:
    """Validate the envelope and repository before routing reads or locked writes."""
    action = req.get("action")
    if (
        type(req.get("version")) is not int
        or req["version"] != 1
        or not isinstance(action, str)
        or action not in ACTIONS
    ):
        raise Error("unsupported", "Unsupported protocol version or action")
    if req.keys() - {"version", "action", "cwd", "gitCommonDir"} - ACTIONS[action]:
        raise Error("invalid-target", "Unexpected request field")
    repo = Repo(canonical_path(req.get("cwd")))
    if repo.common != canonical_path(req.get("gitCommonDir")):
        raise Error("invalid-target", "Wrong Git repository")
    if action == "hello":
        return dict(
            actions=list(ACTIONS),
            createWithoutDrain=True,
            protectedRoots=True,
            createRoots=True,
            drainAllowlist=True,
            singleTargetRemoval=True,
        )
    if action == "list":
        return dict(
            main=str(repo.main),
            root=str(repo.root),
            trees=[_describe(t) for t in repo.trees()],
        )
    if action == "previewRemove":
        trees = repo.trees()
        return _preview(repo, _lookup(trees, req.get("target")), trees)
    with repo.lock():
        return _write(repo, req)


def _object(pairs):
    """Reject duplicate keys at every nesting level during JSON decoding."""
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("Duplicate JSON key")
    return result


def read_request() -> dict:
    """Read one bounded UTF-8 object for either JSON protocol."""
    raw = sys.stdin.buffer.read(LIMIT + 1)
    if len(raw) > LIMIT:
        raise ValueError("Request exceeds 1 MiB")
    req = json.loads(raw.decode("utf-8"), object_pairs_hook=_object)
    if not isinstance(req, dict):
        raise ValueError("Expected one object")
    return req


def serve() -> int:
    """Emit a single RPC response, retaining warnings and partial results on errors."""
    response: dict = dict(version=1, ok=False, data={}, warnings=[])
    try:
        req = read_request()
        if req.get("action") in ("previewRemove", "queue", "remove", "drain"):
            response["warnings"].append(
                "Cleanup may lose ignored files and unmerged commits."
            )
        response.update(ok=True, data=dispatch(req))
    except Error as exc:
        response.update(data=exc.data, error=dict(code=exc.code, message=str(exc)))
    except (OSError, ValueError, RuntimeError) as exc:
        response["error"] = dict(code="invalid-target", message=str(exc))
    print(json.dumps(response, separators=(",", ":")))
    return 0 if response["ok"] else 1
