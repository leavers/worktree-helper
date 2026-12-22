import os

import pytest
from conftest import init_empty_repo, run_git

from worktree_helper.include import copy_local


@pytest.fixture
def trees(tmp_path, monkeypatch):
    for key in list(os.environ):
        if key.startswith("GIT_"):
            monkeypatch.delenv(key)
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", os.devnull)
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    main, source, target = (tmp_path / name for name in ("main", "from here", "to"))
    init_empty_repo(main)
    for path in source, target:
        run_git(main, "worktree", "add", "--detach", str(path))
    return main, source, target


def test_only_inherit_listed_untracked_files_from_invoking_tree(trees):
    main, source, target = trees
    for root in main, source:
        (root / "local file").write_text(root.name)
    copy_local(source, target)
    assert not (target / "local file").exists()
    (source / ".worktreeinclude").write_text(
        " # config\n\n local file \nmissing\n.pi/**\n"
    )
    (source / "private").touch()
    local = source / ".pi"
    (local / "empty").mkdir(parents=True)
    (local / "a\rb").touch()
    run_git(source, "add", ".pi/a\rb")
    (local / "a\nb").write_text("untracked")
    (local / "present").write_text("replace?")
    (target / ".pi").mkdir()
    (target / ".pi/present").write_text("original")

    copy_local(source, target)

    assert (target / "local file").read_text() == "from here"
    assert not (target / "private").exists()
    assert (target / ".pi/empty").is_dir()
    assert not (target / ".pi/a\rb").exists()
    assert (target / ".pi/a\nb").read_text() == "untracked"
    assert (target / ".pi/present").read_text() == "original"


@pytest.mark.parametrize(
    "entry", ["/tmp/invalid", "../invalid", ".", ".git/x", "a/.git"]
)
def test_reject_invalid_entries_before_access(trees, entry):
    _, source, target = trees
    (source / ".worktreeinclude").write_text(entry)
    with pytest.raises(ValueError, match="worktreeinclude"):
        copy_local(source, target)


@pytest.mark.parametrize("entry", [".agents/**", ".agents/worktrees/private"])
def test_reject_worktree_pool_even_if_manifest_selects_parent(trees, entry):
    _, source, target = trees
    (source / ".worktreeinclude").write_text(entry)
    pool = source / ".agents/worktrees"
    pool.mkdir(parents=True)
    (pool / "private").touch()
    with pytest.raises(ValueError, match="worktrees"):
        copy_local(source, target)
    assert not (target / ".agents/worktrees").exists()


@pytest.mark.parametrize("side", ["manifest", "source", "target", "nested target"])
def test_parent_links_cannot_redirect_inheritance(trees, tmp_path, side):
    _, source, target = trees
    outside = tmp_path / "outside"
    outside.mkdir()
    manifest = source / ".worktreeinclude"
    if side == "manifest":
        manifest.symlink_to(outside / "manifest")
    manifest.write_text("config/**" if side == "nested target" else "config/local/x")
    for root in source, target:
        (root / "config").mkdir()
    if side == "source":
        (source / "config/local").symlink_to(outside)
    else:
        (source / "config/local").mkdir()
    if side.endswith("target"):
        (target / "config/local").symlink_to(outside)
    (source / "config/local/x").write_text("private")
    with pytest.raises((ValueError, OSError), match="manifest|worktreeinclude|local"):
        copy_local(source, target)
    assert not (target / "config/local/x").exists()


def test_preserve_link_text_and_resolve_only_kata_bindings(trees, tmp_path, capsys):
    _, source, target = trees
    (source / ".worktreeinclude").write_text(
        "config/**\n.pi/**\n./.kata.toml\n.kata.local.toml\n"
    )
    (source / "config").mkdir()
    (source / "config/link").symlink_to("..//missing")
    (source / "config/exists").touch()
    (target / "config").mkdir()
    (target / "config/exists").symlink_to("dangling")
    (source / ".pi").symlink_to("config")
    (source / ".kata.toml").write_text("local")
    (tmp_path / "override").write_text("override")
    (source / ".kata.local.toml").symlink_to("../override")
    copy_local(source, target)
    assert os.readlink(target / "config/link") == "..//missing"
    assert os.readlink(target / "config/exists") == "dangling"
    assert os.readlink(target / ".pi") == "config"
    assert (target / ".kata.toml").readlink() == source / ".kata.toml"
    assert (target / ".kata.local.toml").readlink() == tmp_path / "override"
    assert str(source / ".kata.toml") in capsys.readouterr().err


def test_special_file_fails_with_manifest_relative_path(trees):
    _, source, target = trees
    (source / ".worktreeinclude").write_text(".pi/**")
    (source / ".pi").mkdir()
    os.mkfifo(source / ".pi/pipe")
    with pytest.raises(ValueError, match=r"\.pi/pipe"):
        copy_local(source, target)
    assert not (target / ".pi/pipe").exists()


def test_leave_existing_file_where_inherited_directory_would_go(trees):
    _, source, target = trees
    (source / ".worktreeinclude").write_text("config/**")
    (source / "config").mkdir()
    (source / "config/settings").touch()
    (target / "config").write_text("local checkout")
    copy_local(source, target)
    assert (target / "config").read_text() == "local checkout"
