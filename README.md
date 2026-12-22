# worktree-helper

This project will provide shared Git worktree commands and a configurable worktree provider for DeepSeek Harness. The initial package exposes CLI help only.

## Development

With [uv](https://docs.astral.sh/uv/) installed, run these commands from the repository root. The first command installs the locked development environment with Python 3.15.

```sh
uv sync --locked
uv run --locked worktree-helper --help
uv run --locked pytest -q
uv run --locked ruff format --check .
uv run --locked ruff check .
uv run --locked ty check
uv build
```

Report problems in [GitHub Issues](https://github.com/leavers/worktree-helper/issues).

## License

[MIT](LICENSE)
