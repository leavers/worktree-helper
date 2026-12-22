# Install locked dependencies, check types and compile the plugin.
build:
    @pnpm --dir dsh-custom-worktree install --frozen-lockfile --ignore-scripts
    @pnpm --dir dsh-custom-worktree build

# Run the plugin tests with the CLI built from this checkout.
test: build
    @uv sync --locked
    @WORKTREE_HELPER="$(uv run --locked python -c 'import shutil; print(shutil.which("worktree-helper"))')" pnpm --dir dsh-custom-worktree test

# Build and replace the local plugin, preserving its provider configuration.
install:
    @uv run --no-project --python 3.15 scripts/install.py plugin

# Show the checkout, deployed releases and DSH Web profile link.
status:
    @uv run --no-project --python 3.15 scripts/install.py status

# Swap the current plugin with the previous release.
rollback:
    @uv run --no-project --python 3.15 scripts/install.py rollback

# Remove managed copies after disconnecting the plugin in DSH.
uninstall:
    @uv run --no-project --python 3.15 scripts/install.py uninstall
