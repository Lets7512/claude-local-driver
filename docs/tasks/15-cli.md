# Unit 15 — CLI

Own: `src/cli/index.ts`, `src/cli/allow.ts`, `src/cli/status.ts`, `src/cli/clean.ts`,
`src/cli/model.ts`, `src/cli/provider.ts`, `src/cli/watch.ts`, `src/cli/hook.ts`,
`src/cli/login.ts`, `src/cli/install.ts`, `src/cli/prompt.ts`, `test/cli.test.ts`.

Read wireframe §4.2, §4.3, §5.7, §6 and the upstream CLI files if useful
(`/tmp/cheap-ag-src/src/{allow,status,clean,model,provider,watch,hook,login,install,prompt}.ts`).
Depend on frozen barrels: config, providers, routing, consent, report, jobs, workspace, engine.

Implement `main(argv = process.argv.slice(2)): Promise<number>` routing:
`login` (or no args + TTY), `allow`, `model`, `provider`, `clean`, `status`, `watch` (+ ids),
`hook`, `codex`, otherwise the MCP server (dynamic import `../mcp/index.js`).

Non-interactive commands must be testable (inject streams/env/cwd where practical):
- `allow`: `--zdr-only` | `--models a,b` | none; detect provider; write consent; print the resulting
  gate (models or the block); ensure `.claude-local-driver/` is in `.git/info/exclude`.
- `status`: provider/preset, consent state (missing/wrong provider/route moved/ok), storage line
  (`.claude-local-driver` bytes, job folders, worktrees), running/recent jobs headlines + blocked wait, model
  warnings, spend windows.
- `clean`: `[--all]`, recover first, print removed/kept.
- `model`: interactive main/fallback model + effort (arrow select is fine); write `models` to the
  user config keeping other keys.
- `provider`: list usable providers; switch `provider` in the user config; re-check the gate.
- `watch`: polling tail (750 ms) of `.claude-local-driver/jobs/*/events.jsonl`, byte offsets, `▶`/`■` lines,
  skip jobs that finished before watch started; `follow(root, ids)` for explicit ids.
- `hook`: `on|off` flag `.claude-local-driver/hook.json`; `guard` (PreToolUse JSON: deny edits over
  `guard_lines`, a 3rd edit to one file in a turn, and Bash file writes; `.plan/` exempt;
  `CLD_ALLOW_EDITS=1` bypass; errors allow); `result` (PostToolUse: detect FAIL/PARTIAL/
  TIMEOUT/OK tests=pass/permission blocks and store per-session prompt state); `context [codex]`.
  Port the important guards; the hook must never block on a malformed input.
- `login`: provider pick, key prompt (hidden), `--preset`, `--local`, `--ollama`, write user config
  and OpenCode `auth.json` via the engine; live key check with one tiny prompt when possible; offer
  Claude Code registration; `--preset custom`. Keep the interactive wizard compact; non-interactive
  flags must work.
- `install`: write MCP registration for Claude Code (`claude mcp add`) via `runCli`, never throw when
  the CLI is absent.

Tests: allow modes (temp repo + XDG dirs + auth.json), status output lines, clean retention,
provider switch, hook guard denials/allowlists, watch scan with a synthetic events file, `main`
usage errors exit 1. Do not test real npx/claude calls.
