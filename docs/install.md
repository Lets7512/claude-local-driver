# Installing claude-local-driver

One plugin, one MCP server, seven commands. Bundled JavaScript means no build step after install;
the Pi coding agent (`pi`) runs workers directly over JSONL RPC.

## Claude Code

```bash
claude plugin marketplace add Lets7512/claude-local-driver
claude plugin install claude-local-driver@claude-local-driver
```

Start a new session. Claude Code treats third-party marketplaces as manual-update by default; enable
auto-update from `/plugin` → **Marketplaces**, or update by hand:

```bash
claude plugin update claude-local-driver@claude-local-driver
```

Then, once per repository:

```
/claude-local-driver:enable
```

## Codex

```bash
codex plugin marketplace add Lets7512/claude-local-driver
codex plugin add claude-local-driver@claude-local-driver
```

Trust the three hooks when asked. Then `$claude-local-driver:enable` in each project.

## omp

```bash
omp plugin marketplace add Lets7512/claude-local-driver
omp plugin install claude-local-driver@claude-local-driver
```

## A working copy

```bash
git clone https://github.com/Lets7512/claude-local-driver
cd claude-local-driver
npm ci
npm run build
claude plugin marketplace add "$PWD"
claude plugin install claude-local-driver@claude-local-driver
```

The MCP server runs `node ${CLAUDE_PLUGIN_ROOT}/bin/mcp.mjs`, and every skill runs `node
${CLAUDE_SKILL_DIR}/../../bin/cli.mjs`; `dist/` is committed and has zero runtime dependencies, so
nothing installs at startup. If you change `src/`, rerun `npm run build`.

## First login

Run `/claude-local-driver:login` inside Claude Code to see the exact `node <plugin>/bin/cli.mjs login`
command for your installed plugin, and run that command in a terminal. (Keys are typed into a hidden
prompt and written to OpenCode's credential store, never to chat.)

From a working copy:

```bash
node bin/cli.mjs login
```

A local or custom OpenAI-compatible endpoint needs no terminal step:

```
/claude-local-driver:locallm --url http://127.0.0.1:8080/v1 --model qwen2.5-coder
```

Or in a terminal with hidden key input: `node <plugin>/bin/cli.mjs locallm`.
The worker engine is **Pi** (`pi`), invoked directly with `--mode rpc --no-session` in each job's
worktree. Install Pi once (`npm i -g @earendil-works/pi-coding-agent`) so `pi` is on `PATH` (or
at `~/.local/bin/pi`).

## Requirements

| Tool | Needed for |
|---|---|
| Node.js ≥ 20 | CLI and MCP server |
| `pi` | worker engine (`@earendil-works/pi-coding-agent`) |
| git ≥ 2.40 | worktrees, 3-way apply (optional — works in plain directories too) |
| A provider key, or Ollama | the worker |
| Git Bash (Windows) | `done-when` commands use bash syntax |

## Removing

```bash
claude plugin uninstall claude-local-driver@claude-local-driver
claude plugin marketplace remove claude-local-driver
```

Delete a repository's `.claude-local-driver/` folder to remove its consent, jobs and worktrees.
