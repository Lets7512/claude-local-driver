---
name: enable
description: Force every read and write in this workspace to use the local model (blocks direct Read/Edit/Write/Bash writes).
argument-hint: "[path]"
disable-model-invocation: true
allowed-tools:
  - Bash(node ${CLAUDE_SKILL_DIR}/../../bin/cli.mjs enable)
  - Bash(node ${CLAUDE_SKILL_DIR}/../../bin/cli.mjs enable *)
---

!`node "${CLAUDE_SKILL_DIR}/../../bin/cli.mjs" enable $ARGUMENTS || true`

The developer ran `enable` themselves; its output is above. Report it in one line.
Local-model mode is active: use `research` for reading/exploring files and `delegate` for any code changes.

If no output appears above (Codex/omp): resolve this skill's folder and run `node <skill-dir>/../../bin/cli.mjs enable $ARGUMENTS` once, replacing `$ARGUMENTS` with what the user passed.
