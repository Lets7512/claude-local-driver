# Unit 3 — providers

Own: `src/providers/registry.ts`, `src/providers/detect.ts`, `src/providers/index.ts`,
`test/providers.test.ts`.

Read wireframe §4.2. Implement:

- `PROVIDERS` — fixed order: opencode-go (`OpenCode Go`), openrouter, deepseek, ollama
  (`Ollama`), commandcode (`Command Code`), opencode (`OpenCode Zen`), local (`Custom endpoint`).
- `providerLabel(id)`, `LOGIN_COMMAND = "npx claude-local-driver login"`,
  `NO_PROVIDER = "FAIL reason: no worker provider; run <LOGIN_COMMAND>"`.
- `authFile(env?)` — `$XDG_DATA_HOME|~/.local/share` + `opencode/auth.json`.
- `savedProviders(env?): ProviderId[]` — ids present in auth.json, excluding local and ollama;
  unreadable file = none.
- `localConfigured(env?)`, `ollamaConfigured(env?)` — from the config module; damaged key = false.
- `usableProviders(env?): ProviderId[]` — saved logins plus config-based endpoints, registry order.
- `detectProvider(env?): Provider | undefined` — chosen provider while usable (via `"config"` for
  local/ollama, else `"login"`), else ollama, else local, else first saved login.

Tests: auth.json with several ids, damaged auth file, chosen provider that is no longer usable falls
through, OLLAMA_API_KEY implies cloud usability, config-based local, empty environment. Use temp
XDG dirs and pass env explicitly.
