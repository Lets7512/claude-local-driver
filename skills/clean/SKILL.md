---
name: clean
description: Remove old driver job folders and unlanded worktrees according to this repository's retention settings.
argument-hint: "[--all]"
disable-model-invocation: true
allowed-tools:
  - Bash(node ${CLAUDE_SKILL_DIR}/../../bin/cli.mjs clean)
  - Bash(node ${CLAUDE_SKILL_DIR}/../../bin/cli.mjs clean --all)
---

!`node "${CLAUDE_SKILL_DIR}/../../bin/cli.mjs" clean $ARGUMENTS || true`

Report removed and kept counts in one line.

If no output appears above (Codex/omp): resolve this skill's folder and run `node <skill-dir>/../../bin/cli.mjs clean $ARGUMENTS` once.
