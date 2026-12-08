---
name: hook
description: Toggle the edit guard for this repository (off by default): Claude must delegate edits instead of typing them itself.
argument-hint: "[on | off]"
disable-model-invocation: true
allowed-tools:
  - Bash(node ${CLAUDE_SKILL_DIR}/../../bin/cli.mjs hook)
  - Bash(node ${CLAUDE_SKILL_DIR}/../../bin/cli.mjs hook on)
  - Bash(node ${CLAUDE_SKILL_DIR}/../../bin/cli.mjs hook off)
---

!`node "${CLAUDE_SKILL_DIR}/../../bin/cli.mjs" hook $ARGUMENTS || true`

Report the new state in one line.

If no output appears above (Codex/omp): resolve this skill's folder and run `node <skill-dir>/../../bin/cli.mjs hook $ARGUMENTS` once.
