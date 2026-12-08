---
name: status
description: Show recent driver jobs, the worker's spend, this repository's consent, and what the next job will run.
argument-hint: ""
disable-model-invocation: true
allowed-tools:
  - Bash(node ${CLAUDE_SKILL_DIR}/../../bin/cli.mjs status)
---

!`node "${CLAUDE_SKILL_DIR}/../../bin/cli.mjs" status || true`

Read-only. Report the output in at most three lines; do not start a job from here.

If no output appears above (Codex/omp): resolve this skill's folder and run `node <skill-dir>/../../bin/cli.mjs status` once.
