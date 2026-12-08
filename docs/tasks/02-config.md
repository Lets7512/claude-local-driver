# Unit 2 — config

Own: `src/config/schema.ts`, `src/config/index.ts`, `test/config.test.ts`.

Read wireframe §4.1. Implement:

- `DEFAULT_CONFIG: Config` — link_dirs `["node_modules",".venv","venv","vendor"]`; allow_commands
  `["npx tsc --noEmit"]`; limits `{max_turns:25,max_minutes:20,max_cost_usd:0.5,max_parallel:3,
  max_blocked_minutes:60,repro_by_turns:30,takeover_calls:15}`; retention `{2,7}`; models `{}`;
  escalation_skip_at `.8`; guard_lines `20`; hard_tasks `"delegate"`; takeover `"ask"`;
  on_blocked_command `"ask"`.
- `userConfigPath(env = process.env): string` — XDG_CONFIG_HOME or ~/.config, then `claude-local-driver/config.json`.
- `chosenProvider(env?)`, `localServer(env?)`, `ollamaConfig(env?)`, `ollamaEndpoint(env?)`
  (configured block, else implicit cloud when OLLAMA_API_KEY set).
- `loadConfig(root, env?): Config` — user file then `<root>/claude-local-driver.json`; repo wins; `limits` and
  `retention` merge field-wise; `models` merges per role; others replace. Bad JSON/type →
  `DriverError("CONFIG_INVALID", "<file>: <what> …")`.
- `addAllowCommand(root, prefix): void` — append to the repo file's `allow_commands`, keep every
  other key and its order, create `{ "allow_commands": [prefix] }` when missing.
- `privateHost(url): boolean` — loopback, RFC1918, CGNAT, link-local, *.local, single-label,
  IPv6 ULA/link-local.

Validation rules (zod or hand-written, your call, but one schema per file): only the user file may
set `provider|local|ollama|preset`; local needs http(s) base_url + model, api_key_file absolute and
mutually exclusive with api_key_env, price `{input,output}` non-negative, context/output positive
integers; ollama endpoint local|cloud, local requires model, plain-http only for private hosts;
limits numeric/whole as upstream (`takeover_calls` may be 0); retention ≥0; models role names must
be `provider/model`, fallback array, variants map to strings; hard_tasks/takeover/
on_blocked_command enums; link_dirs relative, no `..`, not build output
(`dist|build|out|.next|.nuxt|target|coverage`); test_cmd non-empty; integration_cmd non-null string.

Tests: precedence (repo over user, limits field-wise, models per role); every rejection above with a
message naming the file; damaged JSON; XDG override; addAllowCommand preserves unrelated fields;
privateHost matrix; implicit Ollama cloud; localServer parse.
