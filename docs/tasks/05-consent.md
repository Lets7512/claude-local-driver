# Unit 5 — consent

Own: `src/consent/store.ts`, `src/consent/gate.ts`, `src/consent/describe.ts`,
`src/consent/index.ts`, `test/consent.test.ts`.

Read wireframe §4.3 and §4.5. Implement:

**store.ts**
- `consentPath(root)`, `readConsent(root): Consent | undefined` (damaged = none),
  `writeConsent(root, consent)` (writes `route` for modes other than `models`, computed from
  `fullRoute` + configured models), `acceptRoute(root)`.
- `routeMoved(root, consent): boolean` — only OpenRouter, custom endpoint, and local Ollama check
  the route; compares stored route names (include `@base_url` for local endpoints).

**gate.ts**
- `type Gate = {kind:"block"; record: ConsentRecord} | {kind:"fail"; reason:string} |
  {kind:"route"; route: Route}`.
- `consentGate(root, provider: ProviderId): Gate`:
  no consent / provider mismatch / route moved → block (D5 record);
  filter every role and fallback by mode; `zdr-only` on OpenRouter injects `options.provider.zdr`;
  no allowed implement model → fail naming the consent and `/claude-local-driver:allow`;
  escalation never doubles as fallback; a disallowed tier is dropped; research falls back to the
  implement chain when nothing of its own is allowed.
- `consentRecord(root, provider, full): ConsentRecord` — repo basename, recipients, retention line,
  approval instruction. For OpenRouter: upstream-dependent + data-collection deny always on;
  local Ollama: nothing leaves the machine; Ollama Cloud: terms not stated; local endpoint: up to
  the endpoint; providers: per model zero/not stated (OpenCode Go DeepSeek/Qwen zero).
- `describe(consent)`.

**describe.ts**
- `presetHere(provider, cwd?)`; `modelWarnings(provider, root?)` — one line per foreign model naming
  the model that actually runs.

Tests: no/mismatched consent block; route moved only for the three provider classes; mode filtering;
zdr injection; no allowed model fail; escalation separate; damaged record = none; consent record
contains repo and approval line; model warning for a foreign entry.
