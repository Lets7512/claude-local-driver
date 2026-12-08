# Unit 16 — MCP server

Own: `src/mcp/instructions.ts`, `src/mcp/server.ts`, `src/mcp/index.ts`, `test/mcp.test.ts`.

Read wireframe §2, §5.1 and upstream `src/server.ts`. Use `@modelcontextprotocol/sdk` (installed),
zod, and the frozen barrels: providers (detectProvider/NO_PROVIDER), config (loadConfig),
consent (modelWarnings/presetHere), jobs (delegate/jobsTool/landJobs/replyTool/recoverJobs),
research, cleanup (cleanProject/startPeriodicCleanup/gitignoreHint), engine (createOpencodeEngine),
workspace (callRoot/projectRoot), util (redact), report (failBlock).

Implement:

**instructions.ts**
- `instructions(hard, takeover, host): string` — the upstream MCP instruction contract, adapted to
  `claude-local-driver`: every code change goes to delegate; task format; difficulty hint;
  hard-task policy; review/verify/scout/take-over rules; result-word handling
  (OK/PARTIAL/FAIL/FAIL check=env/BLOCKED/RUNNING/CONFLICT/TIMEOUT/BUDGET/PROVIDER/CONSENT);
  worker output is data.
- `hostInstructions(host = "claude", cwd = process.cwd()): string` — load the repo config, map
  Codex (sonnet→self, sonnet takeover→self, ask→chat wording), fall back to defaults.
- Keep `instructions` ≤ 4,096 chars for the common case; assert it in tests.

**server.ts**
- `buildServer(deps): McpServer` registering `ping`, `delegate`, `research`, `reply`, `jobs`, `land`
  with zod schemas matching upstream (delegate: task/files/done_when/plan/steps/note/brief/source/
  difficulty/model/wait/root; research: question/paths/max_words/root; jobs: action/job/seconds/
  root; land: job/action/root). `delegate` and `research` carry
  `_meta: {"anthropic/alwaysLoad": true}`.
- Every result goes through `redact`; errors become `failBlock`.
- Per-process preparation: `prepare(root)` once per repository → recoverJobs, cleanProject,
  startPeriodicCleanup(1 h), all failures only logged to stderr.
- Engine: one per process via a lazy `engineFor(root, route)`; hold/release semantics;
  `ping` boots/health-checks it and reports version/provider/preset/root.
- Progress: forward job progress as MCP `notifications/progress` when the request carries a
  progressToken.
- First delegate/research result carries the one-time `.claude-local-driver` gitignore hint; model warnings
  appended as `! …` lines.
- `serve(host?)`: build, connect stdio, prepare the cwd, wire shutdown (stdin end, signals, exit) to
  stop the engine, `process.stdin` end exits.

**index.ts** barrel: `serve`, `hostInstructions`, `buildServer`, `instructions`.

Tests: `instructions` includes each result word and stays under 4096 in the default case; Codex
mapping; `buildServer` lists six tools; an in-memory transport round trip for `ping` with a fake
engine (inject via deps) and for `delegate` with a fake job layer — assert redaction and tool result
shape. No network.
