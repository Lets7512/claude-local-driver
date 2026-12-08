---
name: disable
description: Revert this workspace back to normal mode (revoke worker consent and turn off the edit guard).
argument-hint: "[path]"
disable-model-invocation: true
allowed-tools:
  - Bash(node ${CLAUDE_SKILL_DIR}/../../bin/cli.mjs disable)
  - Bash(node ${CLAUDE_SKILL_DIR}/../../bin/cli.mjs disable *)
---

!`node "${CLAUDE_SKILL_DIR}/../../bin/cli.mjs" disable $ARGUMENTS || true`

The developer ran `disable` themselves; its output is above. Report it in one line.
The workspace is back in normal mode: edit files directly without delegating unless the user runs `/claude-local-driver:allow` again.

If no output appears above (Codex/omp): resolve this skill's folder and run `node <skill-dir>/../../bin/cli.mjs disable $ARGUMENTS` once, replacing `$ARGUMENTS` with what the user passed.
