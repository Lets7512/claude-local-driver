# Unit 11 — engine (OpenCode adapter)

Own: `src/engine/binary.ts`, `src/engine/config.ts`, `src/engine/session.ts`,
`src/engine/opencode.ts`, `src/engine/index.ts`, `test/engine.test.ts`.

Read wireframe §2, §5.3, §6. The core never imports the OpenCode SDK statically: treat it as an
optional runtime dependency loaded by `await import("@opencode-ai/sdk/v2")`. Declare only the
structural subset you use in `src/engine/sdk-types.ts` (your file), so the project compiles without
it. `@opencode-ai/sdk` and `opencode-ai` are optionalDependencies.

Implement:

**binary.ts**
- `OPENCODE_PIN` — read from `opencode-ai/package.json` when present, else `"1.19.0"` (never a hard
  crash at import time).
- `opencodeBinary(requireImpl?)` — resolve the platform package
  (`opencode-<os>-<arch>[-baseline|-musl|-baseline-musl]/bin/opencode[.exe]`); throw DriverError
  `ENGINE_UNAVAILABLE` naming the expected package when none is installed.

**config.ts** (pure, fully tested)
- `opencodeEnvironment(configDir, env?, home?)` — OPENCODE_CONFIG_DIR, disable project config,
  XDG_CONFIG_HOME under `opencode-home`, CLD_USER_CONFIG_HOME = the user's real XDG.
- `workerPrompt()`, `researchPrompt()`, `FINISH_TOOL_SOURCE`, `SECRETS_PLUGIN` — port upstream
  wording from `src/opencode.ts` (worker rules, research block format, finish tool schema, grep
  .env filter).
- `writeConfigDir(dir, config)` — agents/claude-local-driver-worker.md, agents/claude-local-driver-research.md,
  tools/finish.ts, plugins/claude-local-driver-secrets.js, opencode.json, and seed
  node_modules/package-lock.json (so OpenCode skips installing @opencode-ai/plugin).
- `opencodeConfig(provider: Provider, route: Route): string` — `small_model` = implement model;
  per-model options; Command Code / Ollama / local declarations with `{env:}`/`{file:}` keys and
  context/output/cost limits; never a key value.

**session.ts**
- `class OpencodeSession implements EngineSession` taking a narrow client interface
  (`create`, `promptAsync`, `abort`, `event.subscribe`, `permission.reply`, `question.reply`,
  `question.reject`, `session.fork`, `session.update`).
- `createSession(client, opts)` opens the session (agent, model, rules), subscribes before
  prompting, and reduces the event stream into `EngineEvent`s passed to `onEvent`.
- Track: completed tool calls/rounds, per-message usage/cost, rejections (ruleset-denied message
  prefix and auto-rejected asks), finish reports, text of the last message, session errors,
  HTTP status, provider limits from retry statuses (`account_rate_limit`, `free_tier_limit`,
  OpenRouter, or next > 60 s). Abort → grace 10 s backstop → end the run.
- Question bridge: call `askQuestions`, reply one answer per question, reject when absent or
  stopped. Permission bridge: bash only, hard-denied never asked (use `isHardDenied`), max 3 asks,
  allow once / always (prefix set) / reject (refused command set), refusal message.
- `rotate()` forks the session and re-applies the ruleset when the fork has none.
- `totals()` sums usage/spend/turns/calls and returns the rejection list.
- Export `finishReport(turn)` / `parseFinishBlock(text)` lenient parser: finish tool input wins;
  else the last fenced `claude-local-driver-result` block (`summary|risks|review|missing|repro|disagree`,
  comma inline or `-` bullets); else `NO_SUMMARY`.

**opencode.ts**
- `createOpencodeEngine({root, env?, binary?, spawnImpl?, createClientImpl?, password?}): Promise<Engine>`
  — boot once per engine instance; write config under `<root>/.claude-local-driver/opencode`; spawn
  `opencode serve --hostname 127.0.0.1 --port 0` detached, parse the listening URL with a 15 s
  timeout, health-check `/global/health`, compare version to the pin; `start` calls
  `createSession`; `release(directory)` disposes the instance (best effort); `hold()` counts and
  refuses a config change reboot while held; stop kills the process group (TERM then KILL after
  3 s); expose `stop()` for tests. `CLD_OPENCODE_URL`/`CLD_OPENCODE_PASSWORD` attach to an
  existing server.

Tests: config generation for plain, OpenRouter (private routing options), Command Code, local
env/file key and limits; environment map; config dir contents; finish block parsing (tool, fenced,
bullets, absent); the session reducer with a fake async event source: usage/turns, denied rejection,
question ask/reply, permission once/always/reject, limit detection, idle, abort grace (fake
timers or a short real timer); engine boot failure is `ENGINE_UNAVAILABLE`. Do not require the real
OpenCode binary in tests.
