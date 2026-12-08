---
name: hook
description: Toggle the edit guard for this repository (off by default): Claude must delegate edits instead of typing them itself.
argument-hint: "[on | off]"
disable-model-invocation: true
allowed-tools: Bash(node "$CLAUDE_PLUGIN_ROOT/bin/cli.mjs" hook) Bash(node "$CLAUDE_PLUGIN_ROOT/bin/cli.mjs" hook on) Bash(node "$CLAUDE_PLUGIN_ROOT/bin/cli.mjs" hook off)
---

!`node "$CLAUDE_PLUGIN_ROOT/bin/cli.mjs" hook $ARGUMENTS`

Report the new state in one line.
