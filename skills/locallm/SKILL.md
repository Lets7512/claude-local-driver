---
name: locallm
description: Point Claude Local Driver at a local or custom OpenAI-compatible endpoint - base URL, model id, and an optional API key.
argument-hint: "[--url http://127.0.0.1:8080/v1] [--model <id>] [--key-file <abs path> | --key-env <VAR>]"
disable-model-invocation: true
allowed-tools: Bash(npx -y --allow-git=all github:Lets7512/claude-local-driver locallm) Bash(npx -y --allow-git=all github:Lets7512/claude-local-driver locallm *)
---

!`npx -y --allow-git=all github:Lets7512/claude-local-driver locallm $ARGUMENTS`

This points the worker at an OpenAI-compatible endpoint (llama.cpp, LM Studio, vLLM, Ollama, a
gateway, or your own API) and switches the user config to it.

If the command above failed because it needs a URL or model:
1. Ask the user for the base URL and model id, then run it again with `--url` and `--model`.
2. If the endpoint needs an API key, **never ask for the key in chat**. Tell the user to run this in
   a terminal (it prompts with hidden input, writes the key to a 0600 file, and never prints it):

   `npx -y --allow-git=all github:Lets7512/claude-local-driver locallm --url <url> --model <id>`

   or to reference an existing key file: `--key-file /absolute/path` or `--key-env MY_VAR`.

Then report the endpoint, model and whether a key is configured in at most three lines. The user
must run `/claude-local-driver:allow` in each repository before jobs can use it.
