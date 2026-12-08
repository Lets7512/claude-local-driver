---
name: hook
description: Toggle the edit guard for this repository (off by default): Claude must delegate edits instead of typing them itself.
argument-hint: "[on | off]"
disable-model-invocation: true
allowed-tools: Bash(npx -y --allow-git=all github:Lets7512/claude-local-driver hook) Bash(npx -y --allow-git=all github:Lets7512/claude-local-driver hook on) Bash(npx -y --allow-git=all github:Lets7512/claude-local-driver hook off)
---

!`npx -y --allow-git=all github:Lets7512/claude-local-driver hook $ARGUMENTS`

Report the new state in one line.
