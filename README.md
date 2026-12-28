# worktree-helper

Create and switch between Git worktrees without disturbing your current checkout. Open a shell or a coding agent in each worktree, then queue it for removal when you're done.

## Installation

In a [uv](https://docs.astral.sh/uv/) project that requires Python 3.15 or later, install from a pinned GitHub commit over SSH. You need Git and SSH access to GitHub. Replace `<commit-sha>` with the full commit ID you want to use.

```sh
uv add --dev "worktree-helper @ git+ssh://git@github.com/leavers/worktree-helper.git@<commit-sha>"
uv run worktree-helper --help
```

## Usage

From a Git checkout with at least one commit, create a worktree for a branch. New branches start at the current `HEAD`. Existing local branches keep their own commits.

```sh
uv run worktree-helper add --shell fix/sidebar
```

This opens a subshell in the new worktree. Use `exit` to return to the original checkout. To revisit the worktree, run `uv run worktree-helper switch fix/sidebar`. In a terminal, omit the target to pick a worktree. In scripts, `add --shell` and `switch` print the path.

To start a coding agent, omit `--shell`. Use `--harness` to choose `claude`, `codex`, `pi`, or `agy`. With `--go`, the selected agent suggests a branch name and receives your task in the new worktree.

```sh
uv run worktree-helper add --harness codex --go "Fix the sidebar layout"
```

Set `worktrees.dir` in Git to choose where new worktrees go. The helper falls back to `gtr.worktrees.dir`, then `.agents/worktrees`. Relative paths start at the main checkout.

### Cleanup

**Save ignored files and merge or back up commits before queuing a worktree.** A later `add`, `remove`, or `drain` can delete queued worktrees and their local branches, including unmerged commits.

```sh
uv run worktree-helper remove fix/sidebar
```

This renames the branch to `dropped/fix/sidebar` and leaves the directory in place. `--yes` skips confirmation. To process the queue now, run `uv run worktree-helper drain` from the main checkout. Cleanup skips worktrees with tracked changes or untracked, non-ignored files.

`remove --force` deletes a worktree immediately from outside it and can discard uncommitted changes. In scripts it also requires `--yes`.

## Integrations and help

The [DSH Web plugin](dsh-custom-worktree/README.md) works with Git on its own. Use the [provider protocol](docs/provider.md) to customize creation or deletion per repository. Existing clients of `worktree-helper rpc` can keep using [JSON protocol v1](docs/protocol-v1.md).

Report problems on [GitHub Issues](https://github.com/leavers/worktree-helper/issues).

## Development

From the repository root, check out [leavers/code-health](https://github.com/leavers/code-health) in `.code-health/rules` at the commit pinned by the [workflow’s “Install pinned code-health rules” step](.github/workflows/checks.yml). You can also make `.code-health/rules` an absolute symlink to that checkout.

Run `just check::health list` to list the rules without executing them. Once you've reviewed and trust the external rules, run `just check::health check` or `uv run --locked code-health check --allow-rules` to check the Python package and Web plugin.

## License

MIT — see [LICENSE](LICENSE).
