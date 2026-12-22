import json
import subprocess
from pathlib import Path

import pytest
from conftest import run_git


def request(root, action, error=None, **kwargs):
    msg = {
        "version": 1,
        "action": action,
        "cwd": str(root),
        "gitCommonDir": str(root / ".git"),
        **kwargs,
    }
    p = subprocess.run(
        ["worktree-helper", "rpc"],
        input=json.dumps(msg),
        cwd=root.parent,
        text=True,
        capture_output=True,
        timeout=10,
    )
    assert "Traceback" not in p.stderr
    data = json.loads(p.stdout)
    assert data["version"] == 1 and isinstance(data["warnings"], list)
    if action == "create":
        assert data["warnings"] == []
    if error:
        expected = (error,) if isinstance(error, str) else error
        assert (
            p.returncode != 0 and not data["ok"] and data["error"]["code"] in expected
        ), data
    else:
        assert p.returncode == 0 and data["ok"], data
    return data["data"]


def listing(root):
    return {item["branch"]: item for item in request(root, "list")["trees"]}


def new(root, name, **fields):
    msg = {
        "createRoots": [str(root / ".agents/worktrees")],
        "branch": name,
        "source": listing(root)["main"]["identity"],
        **fields,
    }
    return request(root, "create", **msg)


def removal_fields(root, name, **fields):
    target = listing(root)[name]["identity"]
    return dict(
        target=target,
        preview=request(root, "previewRemove", target=target, **fields),
        protectedRoots=[],
        drainAllowlist=[],
        **fields,
    )


def queue(root, name):
    return request(root, "queue", **removal_fields(root, name))


def expect_protected_queue(root, target, protected):
    preview = request(root, "previewRemove", target=target)
    request(
        root,
        "queue",
        "protected",
        target=target,
        preview=preview,
        protectedRoots=[str(protected)],
        drainAllowlist=[],
    )
    return preview


def test_remove_merged_target_leaves_queue_intact(sandbox_repo):
    r = sandbox_repo
    new(r, "old")
    queue(r, "old")
    path = new(r, "topic")["path"]
    before = listing(r)["dropped/old"]
    result = request(r, "remove", **removal_fields(r, "topic"))
    assert result == dict(path=path, branch="topic", removed=True)
    assert not Path(path).exists() and not run_git(r, "branch", "--list", "topic")
    assert listing(r)["dropped/old"] == before


def test_remove_requires_exact_preview_types(sandbox_repo):
    r = sandbox_repo
    path = Path(new(r, "topic")["path"])
    fields = removal_fields(r, "topic")
    fields["preview"]["snapshot"]["merged"] = 1
    request(r, "remove", "stale", **fields)
    assert path.is_dir() and "topic" in listing(r)


def test_unmerged_target_requires_queue_and_fresh_drain_preview(sandbox_repo):
    r = sandbox_repo
    new(r, "old")
    queue(r, "old")
    before = listing(r)["dropped/old"]
    path = Path(new(r, "topic")["path"])
    run_git(path, "commit", "--allow-empty", "-qm", "unmerged")
    fields = removal_fields(r, "topic")
    request(r, "remove", "protected", **fields)
    assert request(r, "queue", **fields)["drained"] == []
    assert listing(r)["dropped/old"] == before
    request(r, "drain", "stale", **fields)
    queued = removal_fields(r, "dropped/topic")
    assert queued["preview"]["snapshot"]["merged"] is False
    result = request(r, "drain", **queued)
    assert result == dict(path=str(path), branch="dropped/topic", removed=True)
    assert not path.exists() and not run_git(r, "branch", "--list", "dropped/topic")
    assert listing(r)["dropped/old"] == before


@pytest.mark.parametrize("action", ["remove", "drain"])
def test_single_target_requires_clear_occupancy_and_empty_allowlist(
    sandbox_repo, action
):
    r = sandbox_repo
    new(r, "other")
    queue(r, "other")
    path = Path(new(r, "topic")["path"])
    branch = "topic"
    if action == "drain":
        branch = queue(r, branch)["renamed"]
    before = listing(r)
    fields = removal_fields(r, branch)
    other = before["dropped/other"]["identity"]
    request(r, action, "protected", **(fields | {"drainAllowlist": [other]}))
    request(r, action, "protected", **(fields | {"protectedRoots": [str(path)]}))
    sub = path / "sub"
    sub.mkdir()
    request(r, action, "protected", **removal_fields(r, branch, cwd=str(sub)))
    assert listing(r) == before


@pytest.mark.parametrize("action", ["remove", "drain"])
@pytest.mark.parametrize(
    "case", ["dirty", "index", "hidden", "marker", "lock", "merge"]
)
def test_single_target_refuses_unsafe_state(sandbox_repo, action, case):
    r = sandbox_repo
    path = Path(new(r, "topic")["path"])
    branch = "topic" if action == "remove" else queue(r, "topic")["renamed"]
    git_dir = Path(run_git(path, "rev-parse", "--absolute-git-dir"))
    if case == "dirty":
        (path / "draft").write_text("untracked")
    elif case == "index":
        (git_dir / "index").write_bytes(b"invalid")
    elif case == "hidden":
        run_git(path, "update-index", "--assume-unchanged", "readme")
        (path / "readme").write_text("hidden change")
    elif case == "marker":
        (git_dir / "drop-pending").write_text("orphaned marker")
    elif case == "lock":
        run_git(r, "worktree", "lock", str(path))
    elif case == "merge":
        run_git(r, "switch", "--orphan", "unborn")
    fields = removal_fields(r, branch)
    snapshot = fields["preview"]["snapshot"]
    if case == "merge":
        assert snapshot["merged"] is None
    elif case == "index":
        assert snapshot["target"]["dirty"] is None
    request(r, action, "protected", **fields)
    assert listing(r)[branch] == snapshot["target"]
    if case == "hidden":
        assert (path / "readme").read_text() == "hidden change"


def test_single_target_rejects_wrong_operation_main_and_detached(sandbox_repo):
    r = sandbox_repo
    request(r, "remove", "invalid-target", **removal_fields(r, "main"))
    path = Path(new(r, "topic")["path"])
    request(r, "drain", "protected", **removal_fields(r, "topic"))
    run_git(path, "switch", "--detach")
    fields = removal_fields(r, None)
    for action in ("remove", "drain"):
        request(r, action, "protected", **fields)
    run_git(path, "switch", "topic")
    queue(r, "topic")
    request(r, "remove", "protected", **removal_fields(r, "dropped/topic"))
    assert path.is_dir() and run_git(r, "branch", "--list", "dropped/topic")


def test_drain_restores_branch_if_main_moves_during_deletion(sandbox_repo):
    r = sandbox_repo
    old = run_git(r, "rev-parse", "HEAD")
    run_git(r, "commit", "--allow-empty", "-qm", "merged")
    path = Path(new(r, "topic")["path"])
    queue(r, "topic")
    fields = removal_fields(r, "dropped/topic")
    assert fields["preview"]["snapshot"]["merged"] is True
    hook = r / ".git/hooks/reference-transaction"
    hook.parent.mkdir(exist_ok=True)
    hook.write_text(
        '#!/bin/sh\n[ "$1" = committed ] || exit 0\n'
        "while read old new ref; do\n"
        '  [ "$ref" = refs/heads/dropped/topic ] || continue\n'
        '  [ "$new" = "0000000000000000000000000000000000000000" ] || continue\n'
        f"  git -c core.hooksPath=/dev/null update-ref refs/heads/main {old}\n"
        "done\n"
    )
    hook.chmod(0o755)
    # Older Git restores the ref but cannot reattach HEAD with symref-update.
    request(r, "drain", ("git", "partial"), **fields)
    assert path.is_dir() and run_git(r, "rev-parse", "HEAD") == old
    tip = fields["preview"]["snapshot"]["target"]["head"]
    assert run_git(r, "rev-parse", "refs/heads/dropped/topic") == tip


def test_protocol_and_preconditions(sandbox_repo):
    r = sandbox_repo
    hello = request(r, "hello")
    assert hello["createWithoutDrain"] is True
    assert hello["createRoots"] is True
    assert hello["singleTargetRemoval"] is True
    assert set(hello["actions"]) == {
        "hello",
        "list",
        "create",
        "previewRemove",
        "queue",
        "remove",
        "drain",
    }
    request(r, "hello", "unsupported", version=True)
    request(r, "list", "invalid-target", gitCommonDir=str(r))
    for action in ("remove", "drain"):
        request(r, action, "protected")
        request(r, action, "invalid-target", force=True)
    request(r, "create", "protected", branch="topic")
    new(r, "topic", error="protected", createRoots=[str(r.parent / "elsewhere")])
    new(r, "topic", error="invalid-target", protectedRoots=[])
    new(r, "topic", error="invalid-target", force=True)
    assert list(listing(r)) == ["main"]


def test_create_preview_stale_and_lock(sandbox_repo):
    r = sandbox_repo
    result = new(r, "topic")
    path = Path(result["path"])
    assert result["created"] and path.exists()
    target = listing(r)["topic"]["identity"]
    kwargs = dict(target=target, protectedRoots=[], drainAllowlist=[])
    preview = request(r, "previewRemove", target=target)
    assert preview["snapshot"]["target"]["dirty"] is False
    (path / "a").write_text("change")
    request(r, "queue", "stale", preview=preview, **kwargs)
    run_git(r, "worktree", "lock", "--reason", "busy", str(path))
    state = listing(r)["topic"]
    assert state["locked"] and state["lockReason"] == "busy" and state["dirty"]
    assert state["modifiedCount"] == 1 and not state["queued"]
    run_git(r, "worktree", "unlock", str(path))
    preview = expect_protected_queue(r, target, path)
    preview["snapshot"]["target"]["dirty"] = False
    request(r, "queue", "stale", preview=preview, **kwargs)
    assert queue(r, "topic")["queued"] and path.exists()


def test_intersection(sandbox_repo):
    r = sandbox_repo
    paths = {name: new(r, name)["path"] for name in ["a", "b", "c", "d"]}
    for name in paths:
        assert queue(r, name)["queued"]
    trees = listing(r)
    allow = [trees["dropped/" + n]["identity"] for n in "abc"]
    (Path(paths["c"]) / "change").write_text("dirty")
    new(r, "next")
    target = listing(r)["next"]["identity"]
    preview = request(r, "previewRemove", target=target)
    result = request(
        r,
        "queue",
        target=target,
        preview=preview,
        drainAllowlist=allow,
        protectedRoots=[paths["b"]],
    )
    assert result["drained"] == [paths["a"]]
    assert all(Path(paths[n]).exists() for n in "bcd")
    assert set(listing(r)) == {
        "main",
        "dropped/next",
        "dropped/b",
        "dropped/c",
        "dropped/d",
    }


@pytest.mark.parametrize(
    "payload", [b"not JSON", b"[]", b"\xff", b'{"version":1,"version":2}']
)
def test_invalid_input(payload):
    p = subprocess.run(
        ["worktree-helper", "rpc"], input=payload, capture_output=True, timeout=5
    )
    assert p.returncode and not json.loads(p.stdout)["ok"]


def test_within_root_symlink_escape(sandbox_repo):
    r = sandbox_repo
    allowed = r.parent / "allowed"
    allowed.mkdir()
    (allowed / "nested").symlink_to(r.parent)
    run_git(r, "config", "worktrees.dir", str(allowed / "nested"))
    new(r, "forbidden", error="protected", createRoots=[str(allowed)])
    assert not (r.parent / "forbidden").exists()


def test_partial_failure_and_freshness(sandbox_repo):
    r = sandbox_repo
    source = listing(r)["main"]["identity"]
    run_git(r, "commit", "--allow-empty", "-qm", "changed")
    new(r, "topic", source=source, error="stale")
    (r / ".worktreeinclude").write_text("../ignored")
    data = new(r, "topic", error="partial")
    assert data["created"] and Path(data["path"]).is_dir()
    assert listing(r)["topic"]["path"] == data["path"]


def test_read_only_does_not_touch_index_or_drain(sandbox_repo):
    r = sandbox_repo
    q = new(r, "queue")
    queue(r, "queue")
    data = new(r, "review")
    p = Path(data["path"])
    (p / "readme").touch()
    index = Path(run_git(p, "rev-parse", "--absolute-git-dir")) / "index"
    old = index.stat().st_mtime_ns
    target = listing(r)["review"]["identity"]
    preview = request(r, "previewRemove", target=target)
    assert index.stat().st_mtime_ns == old
    assert preview["snapshot"]["candidates"][0]["path"] == q["path"]
    assert Path(q["path"]).is_dir()


def test_newly_queued_tree_is_left_for_next_operation(sandbox_repo):
    r = sandbox_repo
    for name in ["review", "old", "late"]:
        new(r, name)
    queue(r, "old")
    trees = listing(r)
    target = trees["review"]["identity"]
    previous = trees["dropped/old"]["identity"]
    before = request(r, "previewRemove", target=target)
    queue(r, "late")
    late = listing(r)["dropped/late"]["identity"]
    fields = dict(target=target, preview=before, protectedRoots=[])
    request(r, "queue", "protected", drainAllowlist=[late], **fields)
    result = request(r, "queue", drainAllowlist=[previous], **fields)
    assert result["drained"] == [trees["dropped/old"]["path"]]
    assert set(listing(r)) == {"main", "dropped/review", "dropped/late"}


def test_same_host_busy_and_occupied_source(sandbox_repo):
    from worktree_helper.git import Repo

    r = sandbox_repo
    with Repo(r).lock():
        new(r, "busy", error="busy")
    tree = new(r, "review")
    target = listing(r)["review"]["identity"]
    cwd = Path(tree["path"]) / "subdir"
    cwd.mkdir()
    preview = request(r, "previewRemove", cwd=str(cwd), target=target)
    fields = dict(cwd=str(cwd), target=target, preview=preview, drainAllowlist=[])
    request(r, "queue", "protected", protectedRoots=[tree["path"]], **fields)
    result = request(r, "queue", protectedRoots=[], **fields)
    assert result["queued"] and cwd.is_dir()


def test_shared_examples(sandbox_repo):
    examples = Path(__file__).parents[1] / "docs/examples/requests.json"
    calls = json.loads(examples.read_text())

    def send(action, **bindings):
        msg = calls[action].copy()
        assert msg.pop("action") == action and msg.pop("version") == 1
        assert (
            msg.pop("cwd") == "/src/app" and msg.pop("gitCommonDir") == "/src/app/.git"
        )
        for k, v in msg.items():
            if isinstance(v, str) and v.startswith("$"):
                msg[k] = bindings[v[1:]]
            elif k == "createRoots":
                msg[k] = [
                    str(sandbox_repo / Path(p).relative_to("/src/app")) for p in v
                ]
        return request(sandbox_repo, action, **msg)

    assert set(send("hello")["actions"]) == set(calls)
    source = send("list")["trees"][0]["identity"]
    path = send("create", sourceIdentity=source)["path"]
    target = next(t["identity"] for t in send("list")["trees"] if t["path"] == path)
    preview = send("previewRemove", targetIdentity=target)
    assert send("queue", targetIdentity=target, previewData=preview)["queued"]
    assert Path(path).is_dir()
    queued = next(t["identity"] for t in send("list")["trees"] if t["path"] == path)
    preview = send("previewRemove", targetIdentity=queued)
    assert send("drain", targetIdentity=queued, previewData=preview)["removed"]
    assert not Path(path).exists()
    path = send("create", sourceIdentity=source)["path"]
    target = next(t["identity"] for t in send("list")["trees"] if t["path"] == path)
    preview = send("previewRemove", targetIdentity=target)
    assert send("remove", targetIdentity=target, previewData=preview)["removed"]
    assert not Path(path).exists()


def test_change_from_broken_to_valid_marker_requires_new_preview(sandbox_repo):
    r = sandbox_repo
    new(r, "a")
    new(r, "b")
    queue(r, "a")
    trees = listing(r)
    a = trees["dropped/a"]
    target = trees["b"]["identity"]
    marker = Path(a["gitDir"]) / "drop-pending"
    original = marker.read_bytes()
    marker.write_bytes(b"broken")
    before = request(r, "previewRemove", target=target)
    marker.write_bytes(original)
    request(
        r,
        "queue",
        "stale",
        target=target,
        preview=before,
        protectedRoots=[],
        drainAllowlist=[a["identity"]],
    )
    assert marker.exists()


def test_orphan_destination_is_protected(sandbox_repo):
    r = sandbox_repo
    new(r, "one")
    other = Path(new(r, "two")["path"])
    run_git(other, "switch", "--orphan", "dropped/one")
    before = listing(r)
    expect_protected_queue(r, before["one"]["identity"], other)
    assert listing(r) == before


def test_unknown_status_cannot_authorize_drain(sandbox_repo):
    r = sandbox_repo
    path = Path(new(r, "one")["path"])
    queue(r, "one")
    hidden = path / "hidden"
    hidden.mkdir()
    (hidden / "draft").write_text("unfinished")
    hidden.chmod(0o300)
    try:
        import os

        if os.access(hidden, os.R_OK):
            pytest.skip("requires unprivileged user")
        item = listing(r)["dropped/one"]
        assert item["dirty"] is None and item["modifiedCount"] is None
        p = subprocess.run(
            ["worktree-helper", "drain"], cwd=r, capture_output=True, timeout=10
        )
        assert p.returncode == 0 and str(path).encode() in p.stderr
        assert listing(r)["dropped/one"]["identity"] == item["identity"]
    finally:
        hidden.chmod(0o700)
    assert (hidden / "draft").read_text() == "unfinished"


def test_cleanup_failure_stops_queue_and_reports_prior_progress(
    sandbox_repo, monkeypatch
):
    import os
    import shutil

    r = sandbox_repo
    paths = [new(r, n)["path"] for n in ["a", "b", "c"]]
    for name in "abc":
        queue(r, name)
    new(r, "next")
    items = listing(r)
    target = items["next"]["identity"]
    preview = request(r, "previewRemove", target=target)
    shim = r.parent / "git"
    shim.write_text(f'''#!/bin/sh
case " $* " in
 *" worktree remove "*"/b "*) "{shutil.which("git")}" "$@"; exit 1;;
esac
exec "{shutil.which("git")}" "$@"
''')
    shim.chmod(0o755)
    monkeypatch.setenv("PATH", str(r.parent) + os.pathsep + os.environ["PATH"])
    result = request(
        r,
        "queue",
        target=target,
        preview=preview,
        protectedRoots=[],
        error="partial",
        drainAllowlist=[items["dropped/" + n]["identity"] for n in "abc"],
    )
    assert result["drained"] == paths[:1]
    assert result["failed"][0]["path"] == paths[1]
    assert "worktree list" in result["failed"][0]["reason"]
    assert result["kept"][0]["path"] == paths[2]
    assert set(listing(r)) == {"main", "next", "dropped/c"}
    assert run_git(r, "rev-parse", "refs/heads/dropped/b") == items["dropped/b"]["head"]


def test_create_never_drains_or_accepts_cleanup_arguments(sandbox_repo):
    r = sandbox_repo
    old = Path(new(r, "old")["path"])
    queue(r, "old")
    queued = listing(r)["dropped/old"]
    marker = Path(queued["gitDir"]) / "drop-pending"
    original = marker.read_bytes()
    new(r, "forbidden", error="invalid-target", drainAllowlist=[queued["identity"]])
    run_git(r, "config", "gtr.worktrees.dir", "../tree pool")
    pool = r.parent / "tree pool"
    result = new(r, "next", createRoots=[str(pool)])
    assert result == dict(created=True, path=str(pool / "next"), branch="next")
    assert old.is_dir() and marker.read_bytes() == original
    assert listing(r)["dropped/old"] == queued
    assert "forbidden" not in listing(r)


def test_long_slug_rejected_without_changing_queue(sandbox_repo):
    r = sandbox_repo
    old = Path(new(r, "old")["path"])
    queue(r, "old")
    before = listing(r)
    branch = "a" * 130 + "/" + "b" * 130
    result = new(
        r,
        branch,
        error="invalid-target",
    )
    assert not result.get("drained") and old.is_dir()
    assert not run_git(r, "branch", "--list", branch)
    assert listing(r) == before


def test_failed_checkout_reports_residual_tip(sandbox_repo, monkeypatch):
    import os
    import shutil

    r = sandbox_repo
    shim = r.parent / "git"
    shim.write_text(f'''#!/bin/sh
case " $* " in
 *" worktree add -b topic "*)
   "{shutil.which("git")}" -C "{r}" branch topic HEAD
   exit 1;;
esac
exec "{shutil.which("git")}" "$@"
''')
    shim.chmod(0o755)
    monkeypatch.setenv("PATH", str(r.parent) + os.pathsep + os.environ["PATH"])
    result = new(r, "topic", error="partial")
    assert not result["created"] and set(listing(r)) == {"main"}
    assert result["observedBranchTip"] == run_git(r, "rev-parse", "refs/heads/topic")
