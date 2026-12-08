---
name: clean
description: Remove old driver job folders and unlanded worktrees according to this repository's retention settings.
argument-hint: "[--all]"
disable-model-invocation: true
allowed-tools: Bash(node "$CLAUDE_PLUGIN_ROOT/bin/cli.mjs" clean) Bash(node "$CLAUDE_PLUGIN_ROOT/bin/cli.mjs" clean --all)
---

!`node "$CLAUDE_PLUGIN_ROOT/bin/cli.mjs" clean $ARGUMENTS`

Report removed and kept counts in one line.
