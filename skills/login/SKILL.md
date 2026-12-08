---
name: login
description: Print the exact local terminal command to log in to a provider (or configure a local model without leaving chat via /locallm).
argument-hint: ""
disable-model-invocation: true
allowed-tools:
  - Bash(node ${CLAUDE_SKILL_DIR}/../../bin/cli.mjs status)
---

!`node "${CLAUDE_SKILL_DIR}/../../bin/cli.mjs" status || true`

The plugin is already installed on disk at `${CLAUDE_SKILL_DIR}/../..`.
Do **not** ask for an API key in chat and do **not** run `npx` or fetch from GitHub.

- For a **hosted provider** (OpenCode Go, OpenRouter, DeepSeek, Ollama Cloud, Command Code, OpenCode Zen), tell the user to run this command in their terminal to open the interactive provider/key prompt:

  `node "${CLAUDE_SKILL_DIR}/../../bin/cli.mjs" login`

- For a **local or custom OpenAI-compatible endpoint**, they can run `/claude-local-driver:locallm --url <http(s)://.../v1> --model <id>` directly (or add `--key-file` / `--key-env` / `--no-key`).
