# Installing claude-local-driver

One plugin, one MCP server, six commands. Bundled JavaScript means no build step after install;
the worker engine is fetched on first use.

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
/claude-local-driver:allow
```

## Codex

```bash
codex plugin marketplace add Lets7512/claude-local-driver
codex plugin add claude-local-driver@claude-local-driver
```

Trust the three hooks when asked. Then `$claude-local-driver:allow` in each project.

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

The MCP server runs `node ${CLAUDE_PLUGIN_ROOT}/dist/mcp.mjs`; `dist/` is committed so this works
without a build. If you change `src/`, rerun `npm run bundle`.

## First login

From a terminal, without a clone:

```bash
npx -y --allow-git=all github:Lets7512/claude-local-driver login
```

Or from a working copy:

```bash
node bin/cli.mjs login
```

Pick a provider, press Enter for the recommended models, paste the key. The key is written to
OpenCode's credential store, not to this plugin's config and never to chat.

A local or custom OpenAI-compatible endpoint is one command instead:

```bash
npx -y --allow-git=all github:Lets7512/claude-local-driver locallm
```

It asks for the base URL, lists the endpoint's models, and takes an optional API key with hidden
input (the key goes to a `0600` file, never to chat). `/claude-local-driver:locallm --url … --model …`
does the non-secret part from inside a session.

The worker engine (`opencode-ai` 1.19.x) is resolved locally when installed, or fetched once through
`npx` when it is not. The first job on a slow connection can take a minute while that happens.

## Requirements

| Tool | Needed for |
|---|---|
| Node.js ≥ 20 | CLI and MCP server |
| git ≥ 2.40 | worktrees, 3-way apply |
| A provider key, or Ollama | the worker |
| `npx` + network (first run) | fetching the worker engine when not installed |
| Git Bash (Windows) | `done-when` commands use bash syntax |

## Removing

```bash
claude plugin uninstall claude-local-driver@claude-local-driver
claude plugin marketplace remove claude-local-driver
```

Delete a repository's `.claude-local-driver/` folder to remove its consent, jobs and worktrees.
