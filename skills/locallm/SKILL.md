---
name: locallm
description: Point Claude Local Driver at a local or custom OpenAI-compatible endpoint - base URL, model id, and an optional API key.
argument-hint: "[--url http://127.0.0.1:8080/v1] [--model <id>] [--key <key> | --key-file <abs path> | --key-env <VAR> | --no-key]"
disable-model-invocation: true
allowed-tools:
  - Bash(node ${CLAUDE_SKILL_DIR}/../../bin/cli.mjs locallm)
  - Bash(node ${CLAUDE_SKILL_DIR}/../../bin/cli.mjs locallm *)
---

!`[ -n "$ARGUMENTS" ] && node "${CLAUDE_SKILL_DIR}/../../bin/cli.mjs" locallm $ARGUMENTS || true`

If arguments were passed above, report the updated endpoint, model, and key status in at most three lines.
If **no arguments** were passed, call the `mcp__plugin_claude-local-driver_claude-local-driver__configure` tool (or `configure` MCP tool) so Claude Code opens an interactive form for Base URL, Worker Model, and API Key right inside chat.
