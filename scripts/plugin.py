"""Publish packed Web plugins to a stable Linux directory."""

import ctypes
import hashlib
import json
import os
import re
import shutil
import subprocess
import tarfile
from pathlib import Path
from tempfile import TemporaryDirectory, mkdtemp

NAME = "dsh-custom-worktree"
DATA = Path(os.getenv("XDG_DATA_HOME") or Path.home() / ".local/share")
STATE = DATA / "worktree-helper"
LIVE = DATA / "dsh-plugins" / NAME
OLD = LIVE.with_name(f".{NAME}.previous")
PROFILES = Path(os.getenv("DSH_HOME") or Path.home() / ".dsh") / "profiles"
PATCH = "cordis.patch.yml"
STAMP = ".worktree-helper.json"
FILES = {
    "dist/index.js",
    "dist/client.js",
    "icon.svg",
    "locale/en.json",
    "locale/zh.json",
    "package.json",
    "README.md",
    PATCH,
}


def inventory(root: Path) -> str:
    """Refuse extra files and links before rotating or removing any copy."""
    if root.is_symlink() or not root.is_dir():
        raise ValueError(f"Expected a plugin directory: {root}")
    entries = {str(p.relative_to(root)): p for p in root.rglob("*")}
    if set(entries) - {STAMP} != FILES | {"dist", "locale"} or any(
        p.is_symlink() for p in entries.values()
    ):
        raise ValueError(f"Unexpected contents or symlink in {root}")
    if not all(entries[key].is_file() for key in FILES):
        raise ValueError(f"Invalid plugin files: {root}")
    if json.loads(entries["package.json"].read_text()).get("name") != NAME:
        raise ValueError(f"Wrong plugin in {root}")
    digest = hashlib.sha256()
    for key in sorted(FILES - {PATCH}):
        digest.update(hashlib.sha256(entries[key].read_bytes()).digest())
    return digest.hexdigest()


def version(root: Path) -> str | None:
    """Adopt a manual deployment only if it matches a retained release."""
    if not root.exists() and not root.is_symlink():
        return None
    digest = inventory(root)
    stamp = root / STAMP
    if stamp.is_file():
        info = json.loads(stamp.read_text())
        if (
            isinstance(info, dict)
            and info.get("digest") == digest
            and isinstance(info.get("revision"), str)
            and info["revision"]
        ):
            return info["revision"]
    elif root == LIVE:
        for package in (STATE / "releases").glob("*/package"):
            sha = package.parent.name
            if re.fullmatch("[0-9a-f]{40}", sha) and inventory(package) == digest:
                return sha
    raise ValueError(f"Unmanaged or modified plugin: {root}")


def exchange(left: Path, right: Path) -> None:
    """Use Linux RENAME_EXCHANGE so DSH never sees a missing path."""
    rename = ctypes.CDLL(None, use_errno=True).renameat2
    if rename(-100, os.fsencode(left), -100, os.fsencode(right), 2):
        raise OSError(
            ctypes.get_errno(), "Cannot atomically exchange plugin directories"
        )


def prepare(stage: Path, revision: str) -> Path:
    """Build and inspect the exact package before touching either release."""
    for args in [
        ("install", "--frozen-lockfile", "--ignore-scripts"),
        ("build",),
        ("pack", "--pack-destination", str(stage)),
    ]:
        subprocess.run(["pnpm", *args], cwd=NAME, check=True)
    (archive,) = stage.glob("*.tgz")
    root = stage / "package"
    with tarfile.open(archive) as stream:
        for entry in stream:
            if (
                entry.name not in {f"package/{name}" for name in FILES}
                or not entry.isfile()
            ):
                raise ValueError(f"Unexpected package member: {entry.name}")
            stream.extract(entry, stage, filter="data")
    (root / STAMP).write_text(
        json.dumps(dict(revision=revision, digest=inventory(root)))
    )
    return root


def publish(new: Path) -> None:
    """Keep a single rollback copy and carry the current local patch forward."""
    current = version(LIVE)
    previous = version(OLD)
    patch = (LIVE if current else STATE) / PATCH
    if patch.is_file():
        shutil.copy2(patch, new / PATCH)
    if not current:
        new.rename(LIVE)
        return
    if inventory(new) == inventory(LIVE):
        # Installing the same payload twice must not evict a working fallback.
        (new / STAMP).replace(LIVE / STAMP)
        return
    if not (LIVE / STAMP).exists():
        (LIVE / STAMP).write_text(
            json.dumps(dict(revision=current, digest=inventory(LIVE)))
        )
    exchange(new, LIVE)
    try:
        if previous:
            exchange(new, OLD)
        else:
            new.rename(OLD)
    except OSError:
        exchange(new, LIVE)
        raise


def rollback() -> None:
    """Roll back binaries without undoing later provider edits."""
    if not version(LIVE) or not version(OLD):
        raise ValueError("No previous plugin to restore")
    shutil.copy2(LIVE / PATCH, OLD / PATCH)
    exchange(LIVE, OLD)


def uninstall() -> None:
    """Leave profiles, the standalone CLI and local provider configuration intact."""
    if not version(LIVE):
        return
    previous = version(OLD)
    for link in PROFILES.glob(f"*/node_modules/{NAME}"):
        if link.resolve() in (LIVE.resolve(), OLD.resolve()):
            raise ValueError(f"Disconnect the plugin in DSH first: {link}")
    copies = [LIVE, OLD] if previous else [LIVE]
    for root in copies:
        for directory in [root, root / "dist", root / "locale"]:
            if not directory.stat().st_mode & 0o222 or not os.access(
                directory, os.W_OK
            ):
                raise ValueError(f"Cannot remove read-only plugin: {directory}")
    with TemporaryDirectory(dir=STATE) as tmp:
        saved = Path(tmp) / PATCH
        shutil.copy2(LIVE / PATCH, saved)
        saved.replace(STATE / PATCH)
    withdraw(copies)


def withdraw(copies: list[Path]) -> None:
    """Detach both releases before deletion, undoing any incomplete rename."""
    trash = Path(mkdtemp(dir=LIVE.parent))
    moved = []
    try:
        for root in copies:
            root.rename(trash / root.name)
            moved.append(root)
    except OSError:
        for root in reversed(moved):
            (trash / root.name).rename(root)
        trash.rmdir()
        raise
    try:
        shutil.rmtree(trash)
    except OSError as exc:
        raise ValueError(f"Uninstalled, but cleanup incomplete at {trash}") from exc
