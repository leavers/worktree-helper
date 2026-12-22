"""Install user-owned builds without changing DSH registration or preferences."""

import argparse
import fcntl
import hashlib
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory, mkdtemp

import plugin
from plugin import LIVE, OLD, PROFILES, STATE

BIN = Path.home() / ".local/bin/worktree-helper"
ENTRY = Path("bin/worktree-helper")
Link = tuple[os.stat_result, str]


def revision() -> str:
    """Mark local changes explicitly so they cannot be mistaken for a clean build."""
    sha = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
    dirty = subprocess.check_output(["git", "status", "--porcelain"])
    return sha + (" + local changes" if dirty else "")


def cli_target() -> Path | None:
    """Accept only our versioned CLI links, including earlier manual releases."""
    if not BIN.is_symlink():
        if BIN.exists():
            raise ValueError(f"Refusing to overwrite {BIN}")
        return None
    target = BIN.resolve()
    env = target.parent.parent
    managed = (
        env.parent == STATE / "cli"
        and re.fullmatch("[0-9a-f]{64}", env.name)
        and (env / "revision").is_file()
        and re.fullmatch(
            r"[0-9a-f]{40}( \+ local changes)?", (env / "revision").read_text()
        )
    )
    legacy = (
        env.name == "cli"
        and env.parent.parent == STATE / "releases"
        and re.fullmatch("[0-9a-f]{40}", env.parent.name)
        and (env / "pyvenv.cfg").is_file()
        and plugin.inventory(env.parent / "package")
    )
    if target != env / ENTRY or not target.is_file() or not (managed or legacy):
        raise ValueError(f"Unmanaged CLI link: {BIN}")
    return target


def build_cli(stage: Path, source: str) -> Path:
    """Build a wheel and smoke-test its isolated environment before activation."""
    subprocess.run(["uv", "build", "--wheel", "--out-dir", str(stage)], check=True)
    (wheel,) = stage.glob("*.whl")
    key = hashlib.sha256(wheel.read_bytes() + source.encode()).hexdigest()
    env = STATE / "cli" / key
    if not env.exists():
        env.mkdir(parents=True)
        try:
            subprocess.run(
                ["uv", "venv", "--python", sys.executable, str(env)], check=True
            )
            subprocess.run(
                [
                    "uv",
                    "pip",
                    "install",
                    "--offline",
                    "--python",
                    str(env / "bin/python"),
                    str(wheel),
                ],
                check=True,
            )
            (env / "revision").write_text(source)
        except BaseException:
            shutil.rmtree(env)
            raise
    if env.is_symlink() or (env / "revision").read_text() != source:
        raise ValueError(f"Invalid CLI release: {env}")
    subprocess.run([str(env / ENTRY), "--help"], stdout=subprocess.DEVNULL, check=True)
    return env / ENTRY


def status() -> None:
    """Report the profile link separately from the stable installation."""
    print("Source:", revision())
    print("Plugin:", version_label(LIVE), LIVE)
    print("Previous:", version_label(OLD))
    link = PROFILES / "web/node_modules" / plugin.NAME
    print("DSH Web link:", link.resolve() if link.is_symlink() else "not linked")
    target = cli_target()
    if target:
        env = target.parent.parent
        source = (
            (env / "revision").read_text()
            if env.parent == STATE / "cli"
            else env.parent.name
        )
        print("CLI:", source, target)
    else:
        print("CLI: not installed")


def version_label(root: Path) -> str:
    """Keep status useful for manual copies that require user intervention."""
    try:
        return plugin.version(root) or "not installed"
    except ValueError as error:
        return str(error)


def install(action: str) -> None:
    """Stage both components first and revert the CLI link on publication failure."""
    source = revision()
    directory = LIVE.parent if action != "cli" else STATE
    directory.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=directory) as tmp:
        stage = Path(tmp)
        if action == "plugin":
            plugin.publish(plugin.prepare(stage, source))
            return
        old = identity(BIN) if BIN.is_symlink() else None
        cli_target()
        target = build_cli(stage, source)
        new = plugin.prepare(stage, source) if action == "all" else None
        activate(target, old, new)


def identity(path: Path) -> Link:
    """Keep the raw link value as well as its device and inode."""
    return path.lstat(), os.readlink(path)


def matches(path: Path, expected: Link) -> bool:
    """Match the link itself, including relative links, across an exchange."""
    return (
        path.is_symlink()
        and os.path.samestat(path.lstat(), expected[0])
        and os.readlink(path) == expected[1]
    )


def activate(target: Path, old: Link | None, new: Path | None) -> None:
    """Never recursively clean up a destination changed by a concurrent installer."""
    BIN.parent.mkdir(parents=True, exist_ok=True)
    if not old:
        BIN.symlink_to(target)
        installed = identity(BIN)
        try:
            if new:
                plugin.publish(new)
        except BaseException:
            if matches(BIN, installed):
                BIN.unlink()
            raise
    else:
        replace_link(target, old, new)
    print("CLI installed:", BIN)


def replace_link(target: Path, old: Link, new: Path | None) -> None:
    """Verify the displaced entry in private storage before committing the switch."""
    if not matches(BIN, old):
        raise ValueError(f"CLI entry changed during build: {BIN}")
    folder = Path(mkdtemp(dir=BIN.parent))
    saved = folder / "link"
    saved.symlink_to(target)
    installed = identity(saved)
    cleanup = installed
    try:
        plugin.exchange(saved, BIN)
        try:
            if not matches(saved, old):
                raise ValueError(f"CLI entry changed during install: {BIN}")
            if new:
                plugin.publish(new)
            cleanup = old
        except BaseException:
            if matches(BIN, installed):
                plugin.exchange(saved, BIN)
            raise
    finally:
        if matches(saved, cleanup):
            saved.unlink()
        folder.rmdir()


def main() -> None:
    """Serialize changes to the user's stable deployment."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "action", choices=["plugin", "cli", "all", "status", "rollback", "uninstall"]
    )
    action = parser.parse_args().action
    if not STATE.is_absolute():
        raise ValueError("XDG_DATA_HOME must be absolute")
    if action == "status":
        status()
        return
    STATE.mkdir(parents=True, exist_ok=True)
    with (STATE / "install.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if action == "rollback":
            plugin.rollback()
        elif action == "uninstall":
            plugin.uninstall()
            return
        else:
            install(action)
        if action != "cli":
            print("Restart DSH Web and refresh the browser. Plugin directory:")
            print(LIVE)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
