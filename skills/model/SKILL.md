---
name: model
description: Pick the worker's main, medium, hard, research, escalation and fallback models, with an optional effort variant.
argument-hint: ""
disable-model-invocation: true
allowed-tools: Bash(node "$CLAUDE_PLUGIN_ROOT/bin/cli.mjs" model)
---

!`node "$CLAUDE_PLUGIN_ROOT/bin/cli.mjs" model`

The developer chose interactively in that command. Report the resulting models in one line.
