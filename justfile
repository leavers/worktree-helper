mod check
mod cli
mod plugin

# List available commands.
[default]
default:
    @just --list --list-submodules

# Build and install the standalone CLI and the Web plugin.
install:
    @uv run --no-project --python 3.15 scripts/install.py all
