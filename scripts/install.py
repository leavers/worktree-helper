"""Install user-owned builds without changing DSH registration or preferences."""

import argparse
import fcntl
import hashlib
import shutil
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

import plugin
from plugin import LIVE, OLD, PROFILES, STATE

BIN = Path.home() / ".local/bin/worktree-helper"
ENTRY = Path("bin/worktree-helper")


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
    if target != env / ENTRY or not (
        env.parent == STATE / "cli"
        or (env.name == "cli" and env.parent.parent == STATE / "releases")
    ):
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
        old = cli_target()
        target = build_cli(stage, source)
        new = plugin.prepare(stage, source) if action == "all" else None
        activate(target, old, new)


def activate(target: Path, old: Path | None, new: Path | None) -> None:
    """Keep the old executable link until both components have switched."""
    BIN.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=BIN.parent) as links:
        active = Path(links) / "current"
        active.symlink_to(target)
        if old:
            plugin.exchange(active, BIN)
        else:
            BIN.symlink_to(target)
        try:
            if new:
                plugin.publish(new)
        except BaseException:
            if old:
                plugin.exchange(active, BIN)
            elif BIN.is_symlink() and BIN.resolve() == target:
                BIN.unlink()
            raise
    print("CLI installed:", BIN)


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
