"""Read Git's registry and serialize cooperating writers across linked trees."""

import fcntl
import os
import subprocess
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path


class Error(Exception):
    """Carry a stable error code and optional recovery details to the CLI and RPC."""

    def __init__(self, code: str, message: str, **data):
        super().__init__(message)
        self.code = code
        self.data = data


def git(cwd: Path, *args: str, check=True, input: str | None = None):
    """Run Git without optional locks and preserve filesystem bytes in its output."""
    raw = subprocess.run(
        ["git", "--no-optional-locks", "-C", cwd, *args],
        input=os.fsencode(input) if input is not None else None,
        capture_output=True,
        stdin=subprocess.DEVNULL if input is None else None,
    )
    # Text mode folds CR and CRLF into LF, even in NUL-delimited path records.
    proc = subprocess.CompletedProcess(
        raw.args, raw.returncode, os.fsdecode(raw.stdout), os.fsdecode(raw.stderr)
    )
    if check and proc.returncode:
        raise Error("git", proc.stderr.strip() or f"git {args[0]} failed")
    return proc


def _path(cwd: Path, key: str) -> Path:
    """Resolve a Git directory query to an existing canonical path."""
    value = git(cwd, "rev-parse", "--path-format=absolute", key).stdout.removesuffix(
        "\n"
    )
    return Path(value).resolve(strict=True)


def _inode(path: Path) -> str:
    """Identify a filesystem object independently of its path."""
    st = path.stat()
    return f"{st.st_dev}:{st.st_ino}"


@dataclass(frozen=True)
class Tree:
    """Snapshot of one Git registration, including unavailable checkouts."""

    path: Path
    branch: str | None
    head: str
    main: bool
    locked: bool
    lock_reason: str | None
    prunable: bool
    git_dir: Path
    stamp: tuple[str, ...]

    @property
    def identity(self) -> tuple[str, ...]:
        """Bind a request to the checkout, its refs and both directory identities."""
        return (
            str(self.path),
            self.branch or "",
            self.head,
            str(self.git_dir),
            *self.stamp,
        )

    @property
    def queued(self) -> bool:
        """Whether the branch has been renamed into the removal namespace."""
        return bool(self.branch and self.branch.startswith("dropped/"))

    @property
    def pending(self) -> bool:
        """Block reuse even if only the rename or the marker survived a failure."""
        return self.queued or os.path.lexists(self.git_dir / "drop-pending")

    def status(self) -> bytes:
        """Return NUL-delimited status or fail if Git could have skipped files."""
        if self.prunable:
            raise Error("invalid-target", f"Unavailable worktree: {self.path}")
        result = subprocess.run(
            [
                "git",
                "--no-optional-locks",
                "-C",
                self.path,
                "status",
                "--porcelain=v1",
                "-z",
                "--untracked-files=all",
                "--ignore-submodules=none",
            ],
            capture_output=True,
            stdin=subprocess.DEVNULL,
        )
        # Git can exit successfully after skipping an unreadable directory.
        if result.returncode or result.stderr:
            raise Error(
                "git", os.fsdecode(result.stderr).strip() or "Unknown worktree status"
            )
        return result.stdout


def _entries(cwd: Path):
    """Yield registration fields without splitting paths at embedded newlines."""
    raw = git(cwd, "worktree", "list", "--porcelain", "-z").stdout
    for record in raw.split("\0\0"):
        if not record:
            continue
        fields = {}
        for field in record.split("\0"):
            key, _, value = field.partition(" ")
            fields[key] = value
        if "bare" in fields:
            raise Error("unsupported", "Bare repositories are not supported")
        yield fields


class Repo:
    """Resolve the invoking checkout and the common Git directory shared by writers."""

    def __init__(self, cwd: Path):
        for name in (
            "GIT_DIR",
            "GIT_WORK_TREE",
            "GIT_COMMON_DIR",
            "GIT_INDEX_FILE",
            "GIT_OBJECT_DIRECTORY",
            "GIT_NAMESPACE",
        ):
            if name in os.environ:
                raise Error("config", f"Unset {name} before managing worktrees")
        self.cwd = cwd.resolve(strict=True)
        self.root = _path(self.cwd, "--show-toplevel")
        self.common = _path(self.root, "--git-common-dir")
        self.main = Path(next(_entries(self.root))["worktree"])

    def _tree(self, fields: dict[str, str]) -> Tree:
        """Mark missing or inconsistent links unavailable for changes."""
        path = Path(fields["worktree"])
        main = path == self.main
        ref = fields.get("branch", "")
        unavailable = "prunable" in fields
        directory = self.common if main else path / ".git"
        stamp = ()
        try:
            if (
                path.resolve(strict=True) != path
                or _path(path, "--show-toplevel") != path
            ):
                raise Error("invalid-target", "Worktree root mismatch")
            directory = _path(path, "--absolute-git-dir")
            if (main and directory != self.common) or (
                not main and directory.parent != self.common / "worktrees"
            ):
                raise Error("invalid-target", "Unexpected Git directory")
            if not main:
                pointer = os.fsdecode((directory / "gitdir").read_bytes()).removesuffix(
                    "\n"
                )
                if (directory / pointer).resolve() != path / ".git":
                    raise Error("invalid-target", "Broken worktree link")
            stamp = (_inode(path), _inode(directory))
        except Error, OSError, ValueError:
            unavailable = True
        return Tree(
            path,
            ref.removeprefix("refs/heads/") or None,
            fields.get("HEAD", ""),
            main,
            "locked" in fields,
            fields.get("locked") or None,
            unavailable,
            directory,
            stamp,
        )

    def trees(self) -> list[Tree]:
        """Read the current registry and validate each checkout independently."""
        return [self._tree(fields) for fields in _entries(self.root)]

    def at(self, path: Path) -> Tree:
        """Look up an exact registered path without guessing from branch names."""
        for fields in _entries(self.root):
            if Path(fields["worktree"]) == path:
                return self._tree(fields)
        raise Error("invalid-target", f"No registered worktree at {path}")

    @contextmanager
    def lock(self):
        """Fail fast if another helper is writing through any linked checkout."""
        # Lock the common directory itself. No stale lockfile after a crash.
        fd = os.open(self.common, os.O_RDONLY | os.O_DIRECTORY)
        try:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as exc:
                raise Error("busy", "Repository busy, retry later") from exc
            yield
        finally:
            os.close(fd)


def check_new_branch(repo: Repo, branch: str, head: str) -> None:
    """Ask the active ref backend about conflicts, including dangling symrefs."""
    ref = f"refs/heads/{branch}"
    if git(repo.root, "check-ref-format", ref, check=False).returncode:
        raise Error("invalid-target", f"Invalid branch: {branch}")
    # This is a dry run. Only the real creation or rename should fire hooks.
    probe = git(
        repo.root,
        "-c",
        "core.hooksPath=/dev/null",
        "update-ref",
        "--stdin",
        input=f"start\noption no-deref\ncreate {ref} {head}\nprepare\nabort\n",
        check=False,
    )
    if probe.returncode:
        raise Error("invalid-target", f"Cannot reserve {ref}: {probe.stderr.strip()}")
