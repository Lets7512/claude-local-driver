---
name: provider
description: Switch to another provider you have already logged in to, without a key prompt; the repository's consent moves only after the new provider passes its check.
argument-hint: ""
disable-model-invocation: true
allowed-tools: Bash(npx -y --allow-git=all github:Lets7512/claude-local-driver provider)
---

!`npx -y --allow-git=all github:Lets7512/claude-local-driver provider`

Report the chosen provider and the models it covers in one line. Consent is per provider; if the
output says this repository needs approval again, tell the user to run /claude-local-driver:allow.
