---
name: allow
description: Opt this repository in to sending code to the worker model - all models, --zdr-only (zero-retention only), or --models provider/model,...
argument-hint: "[--zdr-only | --models provider/model,...] [repo-path]"
disable-model-invocation: true
allowed-tools:
  - Bash(node ${CLAUDE_SKILL_DIR}/../../bin/cli.mjs allow)
  - Bash(node ${CLAUDE_SKILL_DIR}/../../bin/cli.mjs allow *)
---

!`node "${CLAUDE_SKILL_DIR}/../../bin/cli.mjs" allow $ARGUMENTS || true`

The developer ran this consent command themselves; its output is above. Report it in one line.
Never run `allow` yourself unless the user invoked this skill inside a repository whose `cwd` differed from their session home (e.g. `~` reported `Not a git repository`): in that case, if a project path is clear from conversation/context, pass it once (`node "${CLAUDE_SKILL_DIR}/../../bin/cli.mjs" allow --dir <path> $ARGUMENTS`); otherwise ask which repository directory they want to allow. Never change consent in any other way.

If no output appears above (Codex/omp): resolve this skill's folder and run `node <skill-dir>/../../bin/cli.mjs allow $ARGUMENTS` once, replacing `$ARGUMENTS` with what the user passed.
