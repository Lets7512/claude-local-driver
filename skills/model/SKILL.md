---
name: model
description: Pick the worker's main, medium, hard, research, escalation and fallback models, with an optional effort variant.
argument-hint: ""
disable-model-invocation: true
allowed-tools:
  - Bash(node ${CLAUDE_SKILL_DIR}/../../bin/cli.mjs model)
  - Bash(node ${CLAUDE_SKILL_DIR}/../../bin/cli.mjs model *)
---

!`node "${CLAUDE_SKILL_DIR}/../../bin/cli.mjs" model $ARGUMENTS || true`

If the output above shows model choices or updated config, report it in one line.
For interactive model selection from a terminal, show the user the exact local command:

`node "${CLAUDE_SKILL_DIR}/../../bin/cli.mjs" model`

If no output appears above (Codex/omp): resolve this skill's folder and run `node <skill-dir>/../../bin/cli.mjs model --list` once.
