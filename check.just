set positional-arguments

# Run code-health or forward a subcommand such as check or list.
health *args:
    @uv run --locked code-health --allow-rules "$@"
