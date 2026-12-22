"""Run the distribution entry points against a private home and fixture packer."""

import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

NAME = "dsh-custom-worktree"
PATCH = "cordis.patch.yml"
ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture
def sandbox(tmp_path):
    home = tmp_path / "private home"
    home.mkdir()
    packer = home / "pnpm"
    packer.write_text("""#!/bin/sh
set -eu
if [ "$1" = pack ]; then
    cd "$3"
    mkdir -p package/dist package/locale
    echo '{"name":"dsh-custom-worktree"}' > package/package.json
    files="dist/client.js dist/index.js locale/en.json locale/zh.json"
    for file in $files icon.svg README.md cordis.patch.yml; do
        echo "$BUILD" > "package/$file"
    done
    tar -czf fixture.tgz package/*.* package/dist/* package/locale/*
    mv package packed-fixture
fi
if [ "$BUILD" = broken ]; then exit 9; fi
""")
    packer.chmod(0o755)
    plugin = home / ".local/share/dsh-plugins" / NAME
    link = home / ".dsh/profiles/web/node_modules" / NAME

    def run(action, build="one", *, fails=False):
        env = dict(
            os.environ,
            HOME=str(home),
            PATH=f"{home}:{os.environ['PATH']}",
            XDG_DATA_HOME=str(home / ".local/share"),
            DSH_HOME=str(home / ".dsh"),
            BUILD=build,
        )
        result = subprocess.run(
            [sys.executable, "scripts/install.py", action],
            env=env,
            cwd=ROOT,
            text=True,
            capture_output=True,
            timeout=15,
        )
        assert (result.returncode != 0) == fails, result.stderr
        return result.stdout

    return run, plugin, link


def test_install_upgrade_and_rollback(sandbox):
    run, plugin, link = sandbox
    run("plugin")
    link.parent.mkdir(parents=True)
    link.symlink_to(plugin)
    (plugin / PATCH).write_text("private config")
    run("plugin", "two")
    assert (link / "dist/client.js").read_text().strip() == "two"
    assert (plugin / PATCH).read_text() == "private config"
    assert str(plugin) in run("status")
    run("plugin", "broken", fails=True)
    assert (plugin / "dist/client.js").read_text().strip() == "two"
    (plugin / PATCH).write_text("edited after install")
    run("rollback")
    assert (link / "dist/client.js").read_text().strip() == "one"
    assert (plugin / PATCH).read_text() == "edited after install"
    run("uninstall", fails=True)
    assert link.exists()
    link.unlink()
    run("uninstall")
    assert not plugin.exists()
    run("plugin")
    assert (plugin / PATCH).read_text() == "edited after install"


def test_protect_unmanaged_targets(sandbox):
    run, plugin, link = sandbox
    plugin.mkdir(parents=True)
    (plugin / "notes").write_text("mine")
    run("plugin", fails=True)
    run("uninstall", fails=True)
    assert (plugin / "notes").read_text() == "mine"
    plugin.rename(plugin.parent / "other")
    plugin.symlink_to(plugin.parent / "other")
    run("plugin", fails=True)
    assert plugin.is_symlink()


def test_adopt_verified_legacy_install(sandbox):
    run, plugin, _ = sandbox
    run("plugin")
    backup = plugin.parents[1] / "worktree-helper/releases" / ("a" * 40) / "package"
    shutil.copytree(plugin, backup, ignore=shutil.ignore_patterns(".*"))
    for marker in plugin.glob(".*"):
        marker.unlink()
    (plugin / PATCH).write_text("custom")
    assert "a" * 40 in run("status")
    run("plugin", "two")
    run("rollback")
    assert (plugin / PATCH).read_text() == "custom"
    assert (plugin / "dist/client.js").read_text().strip() == "one"


def test_combined_install_reverts_cli_on_plugin_error(sandbox):
    run, plugin, _ = sandbox
    home = plugin.parents[3]
    fake_uv(home)
    run("cli")
    exe = home / ".local/bin/worktree-helper"
    original = exe.resolve(strict=True)
    plugin.mkdir(parents=True)
    (plugin / "unmanaged").touch()
    run("all", "two", fails=True)
    assert exe.resolve(strict=True) == original
    plugin.rename(plugin.parent / "unmanaged")
    run("all", "two")
    assert exe.resolve(strict=True) != original
    assert (plugin / "dist/client.js").read_text().strip() == "two"


def test_reinstall_keeps_distinct_rollback(sandbox):
    run, plugin, _ = sandbox
    run("plugin")
    run("plugin", "two")
    run("plugin", "two")
    run("rollback")
    assert (plugin / "dist/client.js").read_text().strip() == "one"


def fake_uv(home):
    uv = home / "uv"
    uv.write_text("""#!/bin/sh
set -eu
case "$1" in
  build)
       if [ "$BUILD" = race ]; then
           entry="$HOME/.local/bin/worktree-helper"
           mv "$entry" "$entry.backup"
           mkdir "$entry"
           echo mine > "$entry/notes"
       fi
       echo "$BUILD" > "$4/test.whl" ;;
  venv) mkdir -p "$4/bin" ;;
  pip) entry="${5%/*}/worktree-helper"
       printf '#!/bin/sh\\necho %s\\n' "$BUILD" > "$entry"
       chmod +x "$entry" ;;
  *) exit 12 ;;
esac
""")
    uv.chmod(0o755)


def test_change_of_cli_owner_during_build(sandbox):
    run, plugin, _ = sandbox
    home = plugin.parents[3]
    fake_uv(home)
    run("cli")
    run("cli", "race", fails=True)
    assert (home / ".local/bin/worktree-helper/notes").read_text().strip() == "mine"


@pytest.mark.parametrize(
    "directory", ["cli/mine", "releases/personal/cli", "cli/" + "e" * 64]
)
def test_unmanaged_cli_link(sandbox, directory):
    run, plugin, _ = sandbox
    home = plugin.parents[3]
    fake_uv(home)
    entry = home / ".local/bin/worktree-helper"
    entry.parent.mkdir(parents=True)
    private = home / ".local/share/worktree-helper" / directory / "bin/worktree-helper"
    private.parent.mkdir(parents=True)
    private.write_text("custom")
    entry.symlink_to(private)
    run("cli", fails=True)
    assert entry.resolve() == private


def test_failed_uninstall_keeps_both_versions(sandbox):
    run, plugin, _ = sandbox
    run("plugin")
    run("plugin", "two")
    locked = plugin / "dist"
    locked.chmod(0o555)
    try:
        run("uninstall", fails=True)
        assert (locked / "client.js").read_text().strip() == "two"
    finally:
        if locked.exists():
            locked.chmod(0o755)
    run("rollback")
    assert (plugin / "dist/client.js").read_text().strip() == "one"
