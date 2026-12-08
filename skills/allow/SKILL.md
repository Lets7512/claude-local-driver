---
name: allow
description: Opt this repository in to sending code to the worker model - all models, --zdr-only (zero-retention only), or --models provider/model,...
argument-hint: "[--zdr-only | --models provider/model,...]"
disable-model-invocation: true
allowed-tools: Bash(npx -y --allow-git=all github:Lets7512/claude-local-driver allow) Bash(npx -y --allow-git=all github:Lets7512/claude-local-driver allow *)
---

!`npx -y --allow-git=all github:Lets7512/claude-local-driver allow $ARGUMENTS`

The developer ran this consent command themselves; its output is above. Report it in one line.
Never run `allow` yourself, and never change consent in any other way.
