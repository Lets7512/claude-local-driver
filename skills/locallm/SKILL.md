---
name: locallm
description: Point Claude Local Driver at a local or custom OpenAI-compatible endpoint - base URL, model id, and an optional API key.
argument-hint: "[--url http://127.0.0.1:8080/v1] [--model <id>] [--key <key> | --key-file <abs path> | --key-env <VAR> | --no-key]"
disable-model-invocation: true
allowed-tools:
  - Bash(node ${CLAUDE_SKILL_DIR}/../../bin/cli.mjs locallm)
  - Bash(node ${CLAUDE_SKILL_DIR}/../../bin/cli.mjs locallm *)
---

!`node "${CLAUDE_SKILL_DIR}/../../bin/cli.mjs" locallm $ARGUMENTS || true`

This points the worker at an OpenAI-compatible endpoint (llama.cpp, LM Studio, vLLM, Ollama, a
gateway, or your own API) and switches the user config to it.

If the command above failed because it needs a URL or model:
1. Ask the user for the base URL and model id, then run `node "${CLAUDE_SKILL_DIR}/../../bin/cli.mjs" locallm --url <url> --model <id>` (with `--key-file`, `--key-env`, or `--no-key` if needed).
2. If the user wants to enter the key interactively in a terminal without putting it in chat, tell them to run:

   `node "${CLAUDE_SKILL_DIR}/../../bin/cli.mjs" locallm`

Then report the endpoint, model and whether a key is configured in at most three lines. The user
must run `/claude-local-driver:allow` in each repository before jobs can use it.
