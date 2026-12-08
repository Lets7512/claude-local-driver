---
name: provider
description: Switch to another provider you have already logged in to, without a key prompt; the repository's consent moves only after the new provider passes its check.
argument-hint: "[provider id]"
disable-model-invocation: true
allowed-tools:
  - Bash(node ${CLAUDE_SKILL_DIR}/../../bin/cli.mjs provider)
  - Bash(node ${CLAUDE_SKILL_DIR}/../../bin/cli.mjs provider *)
---

!`node "${CLAUDE_SKILL_DIR}/../../bin/cli.mjs" provider $ARGUMENTS || true`

Report the chosen provider (or list of set-up providers) in one or two lines.
If no provider was passed and multiple are set up, ask which one to use and re-run with its id:
`node "${CLAUDE_SKILL_DIR}/../../bin/cli.mjs" provider <id>`.
Consent is per provider; if the output says this repository needs approval again, tell the user to run `/claude-local-driver:allow`.

If no output appears above (Codex/omp): resolve this skill's folder and run `node <skill-dir>/../../bin/cli.mjs provider $ARGUMENTS` once.
