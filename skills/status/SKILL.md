---
name: status
description: Show recent driver jobs, the worker's spend, this repository's consent, and what the next job will run.
argument-hint: ""
disable-model-invocation: true
allowed-tools: Bash(node "$CLAUDE_PLUGIN_ROOT/bin/cli.mjs" status)
---

!`node "$CLAUDE_PLUGIN_ROOT/bin/cli.mjs" status`

Read-only. Report the output in at most three lines; do not start a job from here.
