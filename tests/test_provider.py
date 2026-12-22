import fcntl
import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest
from conftest import run_git

PROTOCOL = "worktree-provider/1"


def request(root, action, *, ok=True, **fields):
    message = {
        "protocol": PROTOCOL,
        "source": str(root),
        "commonDir": str(root / ".git"),
        "action": action,
        **fields,
    }
    process = subprocess.run(
        ["worktree-helper", "provider"],
        input=json.dumps(message) + "\n",
        cwd=root.parent,
        text=True,
        capture_output=True,
        timeout=10,
    )
    assert process.stdout and "Traceback" not in process.stderr, process
    data = json.loads(process.stdout)
    assert data.pop("protocol") == PROTOCOL
    assert data.pop("ok") is ok and (process.returncode == 0) is ok, data
    if not ok:
        assert isinstance(data["error"], str) and data["error"]
    return data


def test_capabilities_exclude_archive(sandbox_repo):
    assert request(sandbox_repo, "capabilities") == {
        "actions": ["create", "previewDelete", "delete"]
    }
    request(sandbox_repo, "archive", ok=False)


def stamp(path):
    info = path.stat()
    return f"{info.st_dev}:{info.st_ino}"


def source_identity(root):
    return [
        str(root),
        run_git(root, "branch", "--show-current"),
        run_git(root, "rev-parse", "HEAD"),
        str(root / ".git"),
        stamp(root),
        stamp(root / ".git"),
    ]


def test_create_uses_pinned_commit_and_inherits_from_source(sandbox_repo):
    root = sandbox_repo
    base = run_git(root, "rev-parse", "HEAD")
    run_git(root, "commit", "--allow-empty", "-qm", "advance main")
    run_git(root, "config", "worktrees.dir", "../tree pool")
    (root / ".worktreeinclude").write_text("local.txt\n")
    (root / "local.txt").write_text("from current checkout")
    path = root.parent / "tree pool/feature-测试"
    data = request(
        root,
        "create",
        sourceIdentity=source_identity(root),
        branch="feature/测试",
        base=base,
        path=str(path),
    )
    assert data == {"path": str(path), "branch": "feature/测试"}
    assert run_git(path, "rev-parse", "HEAD") == base
    assert run_git(path, "branch", "--show-current") == "feature/测试"
    assert (path / "local.txt").read_text() == "from current checkout"


@pytest.mark.parametrize("case", ["name", "abbreviation", "empty", "tree", "extra"])
def test_create_requires_one_explicit_commit_before_writing(sandbox_repo, case):
    root = sandbox_repo
    tip = run_git(root, "rev-parse", "HEAD")
    path = root / ".agents/worktrees/next"
    base = {
        "name": "main",
        "abbreviation": tip[:10],
        "empty": "",
        "tree": run_git(root, "rev-parse", "HEAD^{tree}"),
        "extra": tip,
    }[case]
    request(
        root,
        "create",
        sourceIdentity=source_identity(root),
        branch="next",
        path=str(path),
        base=base,
        ok=False,
        **({"drainAllowlist": []} if case == "extra" else {}),
    )
    assert not path.parent.exists()
    assert not run_git(root, "branch", "--list", "next")


def deletion(root, path):
    git_dir = Path(run_git(path, "rev-parse", "--absolute-git-dir"))
    return dict(
        sourceIdentity=source_identity(root),
        path=str(path),
        branch=run_git(path, "branch", "--show-current"),
        head=run_git(path, "rev-parse", "HEAD"),
        gitDir=str(git_dir),
        stamp=[stamp(path), stamp(git_dir)],
    )


def test_delete_queues_only_the_previewed_tree_and_create_never_drains(sandbox_repo):
    root = sandbox_repo
    paths = [root.parent / "old", root.parent / "other"]
    for path in paths:
        run_git(root, "worktree", "add", "-qb", path.name, str(path))
        run_git(path, "commit", "--allow-empty", "-qm", "unmerged")
        target = deletion(root, path)
        renamed = f"dropped/{path.name}"
        preview = request(root, "previewDelete", **target)
        assert renamed in preview["effect"]
        assert run_git(path, "branch", "--show-current") == path.name
        assert request(root, "delete", **target) == {
            "status": "accepted",
            "path": str(path),
            "branch": renamed,
        }
    request(
        root,
        "create",
        sourceIdentity=source_identity(root),
        branch="new",
        path=str(root / ".agents/worktrees/new"),
        base=run_git(root, "rev-parse", "HEAD"),
    )
    for path in paths:
        assert run_git(path, "branch", "--show-current") == f"dropped/{path.name}"
    subprocess.run(["worktree-helper", "drain"], cwd=root, check=True, timeout=10)
    assert not any(path.exists() for path in paths)
    assert not run_git(root, "branch", "--list", "dropped/*")


def test_partial_creation_reports_uncertainty_and_preserves_checkout(sandbox_repo):
    root = sandbox_repo
    (root / ".worktreeinclude").write_text("../unsafe")
    path = root / ".agents/worktrees/topic"
    data = request(
        root,
        "create",
        branch="topic",
        path=str(path),
        base=run_git(root, "rev-parse", "HEAD"),
        sourceIdentity=source_identity(root),
        ok=False,
    )
    assert data["error"].startswith("partial:") and str(path) in data["error"]
    assert data["created"] == {"path": str(path), "branch": "topic"}
    assert run_git(path, "branch", "--show-current") == "topic"


@pytest.mark.parametrize("race", [False, True])
def test_create_never_reuses_another_writers_branch(sandbox_repo, monkeypatch, race):
    root = sandbox_repo
    base = run_git(root, "rev-parse", "HEAD")
    run_git(root, "commit", "--allow-empty", "-qm", "competitor")
    competitor = run_git(root, "rev-parse", "HEAD")
    path = root / ".agents/worktrees/topic"
    if race:
        # Win the name after the provider's checks, just as Git starts checkout.
        git = shutil.which("git")
        shim = root.parent / "git"
        shim.write_text(f'''#!/bin/sh
case " $* " in
  *" worktree add "*) "{git}" -C "{root}" branch topic HEAD || exit 1 ;;
esac
exec "{git}" "$@"
''')
        shim.chmod(0o755)
        monkeypatch.setenv("PATH", str(root.parent) + os.pathsep + os.environ["PATH"])
    else:
        run_git(root, "branch", "topic")
    request(
        root,
        "create",
        sourceIdentity=source_identity(root),
        branch="topic",
        path=str(path),
        base=base,
        ok=False,
    )
    assert run_git(root, "rev-parse", "refs/heads/topic") == competitor
    assert not path.exists()


@pytest.mark.parametrize(
    "change", ["head", "stamp", "source", "gitDir", "lock", "dirty", "hidden", "force"]
)
def test_delete_rechecks_target_after_preview(sandbox_repo, change):
    root = sandbox_repo
    path = root.parent / "target"
    run_git(root, "worktree", "add", "-qb", "topic", str(path))
    fields = deletion(root, path)
    request(root, "previewDelete", **fields)
    if change == "head":
        run_git(path, "commit", "--allow-empty", "-qm", "moved")
    elif change == "stamp":
        fields["stamp"][1] = "0:0"
    elif change == "source":
        run_git(root, "commit", "--allow-empty", "-qm", "moved")
    elif change == "gitDir":
        fields["gitDir"] = str(root / ".git")
    elif change == "lock":
        run_git(root, "worktree", "lock", str(path))
    elif change == "force":
        fields["force"] = True
    else:
        if change == "hidden":
            run_git(path, "update-index", "--assume-unchanged", "readme")
        (path / "readme").write_text("draft")
    request(root, "delete", ok=False, **fields)
    assert run_git(path, "branch", "--show-current") == "topic"
    assert not run_git(root, "branch", "--list", "dropped/*")


def test_busy_before_create_is_safe_to_retry(sandbox_repo):
    root = sandbox_repo
    path = root / ".agents/worktrees/new"
    fd = os.open(root / ".git", os.O_DIRECTORY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        data = request(
            root,
            "create",
            ok=False,
            branch="new",
            path=str(path),
            base=run_git(root, "rev-parse", "HEAD"),
            sourceIdentity=source_identity(root),
        )
        assert data["notStarted"] is True
        assert not path.exists()
    finally:
        os.close(fd)
