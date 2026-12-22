import subprocess


def test_help_outside_a_repository(tmp_path):
    result = subprocess.run(
        ["worktree-helper", "--help"],
        cwd=tmp_path,
        text=True,
        capture_output=True,
        timeout=5,
    )
    assert result.returncode == 0, result.stderr
    assert "usage: worktree-helper" in result.stdout
    assert list(tmp_path.iterdir()) == []
