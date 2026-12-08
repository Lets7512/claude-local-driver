# Unit 4 — routing

Own: `src/routing/models.ts`, `src/routing/route.ts`, `src/routing/chain.ts`, `src/routing/ledger.ts`,
`src/routing/index.ts`, `test/routing.test.ts`.

Read wireframe §4.5 and §5.3. Port the upstream tables (`ROLES`, `PRESETS`) and logic, cleaned up.

**models.ts**
- `ROLES` for ollama/opencode-go/openrouter/opencode/deepseek/commandcode exactly as upstream
  (implement/research arrays, escalation). `localRoles()` and `ollamaRoles()` read config.
- `PRESET_NAMES = ["cheapest","balanced","strongest"]`; `PRESETS` per provider (local/ollama-local
  have none). `DIFFICULTIES`.
- `modelName(m)`, `uniqueModels`.

**route.ts**
- `fullRoute(provider, models): Route` — own-provider names only, presets applied outside; variant
  lookup by full name; OpenRouter models carry `options.provider = {data_collection:"deny",
  sort:"throughput"}`; fallbacks = config fallback or role fallbacks; escalation separate.
- `effectiveModels(provider, {preset,models})`; `presetOf(provider, models)` (tie → balanced,
  local endpoint → "custom"); `routeModels(route)` (distinct, first-to-last);
  `tierModel(route, difficulty)`; `foreignModels(provider, models)` (`{role,name}` entries naming
  another provider).

**chain.ts**
- `chain(first, fallbacks): Chain`.
- `async runRouted(session: Pick<EngineSession,"prompt"|"rotate">, prompt, chain, provider,
  escalation?, interrupt?): Promise<TurnResult & {budget?: string; provider?: string}>`.
  Behaviour: first model is the session's; after moving, every prompt names the fallback; on a
  limit continue the same session on the next fallback; transient errors (408/429/5xx or
  overloaded/capacity/rate-limit/timeout/ECONN/socket/fetch) retry once in a rotated session, then
  return `provider` with the failing model and the remaining ids; no fallback when `escalation` is
  passed (its limit is returned as-is); OpenRouter 402 = `budget`.
- `escalationSkip(escalation, chain, skipAt, spent): string | undefined` — the `tried:` line, e.g.
  `esc: skipped, <id> at 87% of its tracked 5h cap ($16.00)`, limit-in-this-job, not allowed.
- `clock(ms)` local HH:MM (date prefix when not today); `exhausted` reason text.

**ledger.ts**
- `ledgerFile(env?)`; `recordSpend(spend)` appends one JSON line per model with cost>0;
  `capUse(name, extra=0)` fullest tracked window (5h 20%, weekly 50%, monthly 100% of the Go cap);
  `spendWindows(now?)`.
- Caps table exactly as upstream (`GO_CAPS`).
- `usedBalance(spent)`.

Tests: route filtering of foreign names; preset identification; tier selection; variant attachment;
fallback continues on limit; transient retry rotates once then PROVIDER; escalation never falls
back; exhausted reason contains earliest reset; skip at threshold; ledger window math with a temp
XDG_STATE_HOME; 402 budget.
