"""Inherit the invoking tree's manifest-selected local state."""

import os
import shutil
import stat
import subprocess
import sys
from contextlib import ExitStack
from pathlib import Path
from typing import BinaryIO

_BINDINGS = {Path(".kata.toml"), Path(".kata.local.toml")}


def _tracked(root: Path) -> set[Path]:
    """Collect paths reserved by the index, including absent working files."""
    result = subprocess.run(["git", "ls-files", "-z"], cwd=root, capture_output=True)
    if result.returncode:
        raise ValueError(f"git ls-files in {root}: {os.fsdecode(result.stderr)}")
    return {Path(os.fsdecode(name)) for name in result.stdout.split(b"\0") if name}


def _directory(stack: ExitStack, name: Path | str, parent: int | None = None) -> int:
    """Hold a directory descriptor until its traversal scope ends."""
    # Pin every parent so a link substituted during traversal cannot redirect I/O.
    fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    stack.callback(os.close, fd)
    return fd


def _destination(stack: ExitStack, name: str, parent: int) -> int:
    """Create or reopen a directory relative to the verified parent."""
    try:
        os.mkdir(name, dir_fd=parent)
    except FileExistsError:
        pass
    return _directory(stack, name, parent)


def _read_file(parent: int, name: str) -> BinaryIO:
    """Reject links and special files without blocking on named pipes."""
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        os.close(fd)
        raise ValueError(f"not a regular file: {name}")
    return os.fdopen(fd, "rb")


def _copy_file(path: Path, src: int, dst: int, mode: int) -> None:
    """Preserve links as links and create regular files exclusively."""
    if stat.S_ISLNK(mode):
        os.symlink(os.readlink(path.name, dir_fd=src), path.name, dir_fd=dst)
        return
    if not stat.S_ISREG(mode):
        raise ValueError(f"not a regular file: {path}")
    with _read_file(src, path.name) as reader:
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
        fd = os.open(path.name, flags, mode & 0o777, dir_fd=dst)
        with os.fdopen(fd, "wb") as writer:
            shutil.copyfileobj(reader, writer)


def _manifest(origin: int) -> list[Path]:
    """Read checkout-relative entries, rejecting traversal and Git metadata."""
    try:
        with _read_file(origin, ".worktreeinclude") as manifest:
            lines = manifest.read().decode("utf-8").splitlines()
    except FileNotFoundError:
        return []
    paths = []
    for line in map(str.strip, lines):
        if not line or line.startswith("#"):
            continue
        path = Path(line.removesuffix("/**"))
        if path.is_absolute() or not path.parts or {"..", ".git"} & set(path.parts):
            raise ValueError(f"invalid .worktreeinclude path: {line}")
        paths.append(path)
    return paths


def copy_local(source: Path, target: Path) -> None:
    """Merge untracked files into the new checkout without replacing its files."""
    pools = {Path(".agents/worktrees")}
    if target.is_relative_to(source):
        pool = target.parent if target.parent != source else target
        pools.add(pool.relative_to(source))

    def validate(path: Path) -> None:
        """Prevent recursion into nested repositories or the checkout being built."""
        if path.name == ".git" or any(path.is_relative_to(pool) for pool in pools):
            raise ValueError(f".worktreeinclude enters protected directory: {path}")

    def copy(path: Path, src: int, dst: int, mode: int) -> None:
        """Merge directories and link local task bindings to their originals."""
        name = path.name
        descend = stat.S_ISDIR(mode) and path not in _BINDINGS
        try:
            existing = os.stat(name, dir_fd=dst, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            if descend and stat.S_ISLNK(existing.st_mode):
                raise ValueError(f"symlink in destination parent: {path}")
            if not descend or not stat.S_ISDIR(existing.st_mode):
                return
        if descend:
            with ExitStack() as entry:
                folder = _directory(entry, name, src)
                output = _destination(entry, name, dst)
                for child in os.listdir(folder):
                    validate(path / child)
                    if path / child in tracked:
                        continue
                    info = os.stat(child, dir_fd=folder, follow_symlinks=False)
                    copy(path / child, folder, output, info.st_mode)
            return
        if path not in _BINDINGS:
            _copy_file(path, src, dst, mode)
            return
        binding = (source / path).resolve(strict=True)
        if not binding.is_file() or ".git" in binding.parts:
            raise ValueError(f"invalid Kata binding: {path}")
        os.symlink(binding, name, dir_fd=dst)
        if stat.S_ISREG(mode):
            print(
                f"Deleting {binding} will break the link in {target}.", file=sys.stderr
            )

    with ExitStack() as roots:
        origin = _directory(roots, source)
        paths = _manifest(origin)
        if not paths:
            return
        checkout = _directory(roots, target)
        tracked = _tracked(source) | _tracked(target)
        for path in paths:
            validate(path)
            if path in tracked:
                continue
            with ExitStack() as parents:
                src, dst = origin, checkout
                try:
                    for part in path.parent.parts:
                        src = _directory(parents, part, src)
                    info = os.stat(path.name, dir_fd=src, follow_symlinks=False)
                except FileNotFoundError:
                    continue
                for part in path.parent.parts:
                    dst = _destination(parents, part, dst)
                copy(path, src, dst, info.st_mode)
