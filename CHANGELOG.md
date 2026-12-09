# Changelog

## 0.1.20 (2026-12-09)

## 0.1.19 (2026-12-09)

## 0.1.18 (2026-12-09)

## 0.1.17 (2026-12-09)

## 0.1.16 (2026-12-09)

## 0.1.15 (2026-12-09)

## 0.1.14 (2026-12-09)

## 0.1.13 (2026-12-08)

## 0.1.12 (2026-12-08)

## 0.1.11 (2026-12-08)

## 0.1.10 (2026-12-08)

## 0.1.9 (2026-12-08)

## 0.1.8 (2026-12-08)

## 0.1.7 (2026-12-08)

## 0.1.6 (2026-12-08)

- **Graceful `/allow` outside a git repository (issue #2):** skills no longer abort prompt expansion when a command exits 1 (`|| true` in inline bash), `allow` prints a clear hint instead of throwing when Claude Code's shell `cwd` is `~`, and `allow` now accepts an explicit repository path (`--dir <repo>` or positional `<repo>`).

## 0.1.5 (2026-12-08)

- **Zero runtime dependencies & instant skills/login:** removed `zod`, `@modelcontextprotocol/sdk`, and `@opencode-ai/sdk` from runtime dependencies (`dependencies: {}`) via a built-in JSON-RPC 2.0 MCP server/stdio transport and a built-in OpenCode HTTP/SSE client. Deleted `bin/ensure.mjs` (no startup `npm install` or `.deps.lock` hang).
- **Local plugin execution everywhere:** skills now invoke `node "${CLAUDE_SKILL_DIR}/../../bin/cli.mjs"` directly instead of fetching from GitHub via `npx`, and added `/claude-local-driver:login`. `NO_PROVIDER` points at the installed plugin's local `bin/cli.mjs login`.
- **Interactive prompts & version bump fixes:** `login` skips booting OpenCode when no local binary is installed yet (15s freeze removed), `select` no longer redraws the menu after Enter and supports EOF/numpad Enter cleanly, and `tools/bump-version.mjs` refuses version regressions against manifests/tags/`package-lock.json` and keeps `package-lock.json` in sync.

## 0.1.4 (2026-12-08)

- **Plain HTTP allowed on custom endpoints:** `locallm` and `login --local` now warn instead of rejecting when a custom endpoint uses `http://` on a non-private host, and `login --local` also accepts pasting an API key directly (stored mode `0600` beside the user config).

## 0.1.3 (2026-12-08)

- **`/locallm`: any OpenAI-compatible endpoint in one command.** `locallm --url … --model …` writes the user config, lists the endpoint's models when it can, and offers `--key`, `--key-file`, `--key-env` or `--no-key`. A key typed at the hidden prompt is written to a `0600` file and never printed. Context, output and per-million-token prices are optional.
- **Skills work without a plugin-root variable.** Claude Code did not expand `${CLAUDE_PLUGIN_ROOT}` in a skill's inline shell, so every command skill now runs the released GitHub installer (`npx --allow-git=all github:Lets7512/…`), which also fixes the reported `Cannot find module '/bin/cli.mjs'`.

## 0.1.2 (2026-12-08)

- **Slimmer first run:** the plugin no longer installs the OpenCode binary package (~300 MB). The engine fetches the pinned server through `npx` on the first job, or uses a local install when one is present. First-run dependencies are now ~80 MB.

## 0.1.1 (2026-12-08)

- **Login command in messages:** the no-provider hint now uses the GitHub installer with npm 12's `--allow-git=all`, and the docs give the clone fallback.

## 0.1.0 (2026-12-08)

- **First public release.** A Claude Code / Codex / omp plugin that delegates every code change to a
  cheap or local model while the frontier model plans and reviews.
- **Isolated git worktrees.** Each job starts from HEAD, your uncommitted tracked changes and your
  untracked files; dependency directories are linked, never copied.
- **Server-side proof.** The driver runs the step's `done-when` commands itself, allows two
  self-fixes and one escalation, detects environment failures, and checks a bug fix's reproduction
  against the original code (`fail→pass`).
- **Uncommitted landing.** Work lands through a 3-way apply against a throwaway index; a clash
  leaves your tree untouched and triggers one redo, then `CONFLICT`.
- **Bounded jobs.** Turns, working minutes and cost are capped across the whole job; questions pause
  the clock; a crashed server turns live jobs into `CANCELLED`.
- **Consent first.** Nothing leaves the repository until `allow`; the block names every model and
  its known retention. `--zdr-only` and `--models` narrow it.
- **Read-only research.** A scout answers questions from the working tree in a throwaway worktree,
  with validated `path:line` refs and honest reproduction claims.
- **Batches.** Plan groups run in parallel by default, serialise on overlapping files, honour
  `needs:`, land in step order, then run one integration check with a fix job.
- **Edit guard and take-over budget.** Optional hooks stop Claude from re-typing a delegated change
  or re-running an `OK` job's tests, and route failures to a Sonnet subagent or the user.
- **Cleaner core.** Explicit job phases, one budget object, injected engine/clock/id ports, Zod
  config schemas, atomic records, and pure renderers with truncation tests.
