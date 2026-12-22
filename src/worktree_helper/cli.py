"""Command-line entry point for worktree-helper."""

import argparse


def main() -> None:
    parser = argparse.ArgumentParser(
        prog="worktree-helper",
        description="Manage Git worktrees. Worktree operations are in development.",
    )
    parser.parse_args()
    parser.print_help()
