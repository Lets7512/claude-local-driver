---
name: clean
description: Remove old driver job folders and unlanded worktrees according to this repository's retention settings.
argument-hint: "[--all]"
disable-model-invocation: true
allowed-tools: Bash(npx -y --allow-git=all github:Lets7512/claude-local-driver clean) Bash(npx -y --allow-git=all github:Lets7512/claude-local-driver clean --all)
---

!`npx -y --allow-git=all github:Lets7512/claude-local-driver clean $ARGUMENTS`

Report removed and kept counts in one line.
