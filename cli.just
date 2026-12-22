# Build an isolated CLI and switch the user executable to it.
install:
    @uv run --no-project --python 3.15 scripts/install.py cli
