# Commands

## Skills

| Claude Code | Codex / omp | Purpose |
|---|---|---|
| `/claude-local-driver:enable` | `$claude-local-driver:enable` | Force all reads and writes to use the local model |
| `/claude-local-driver:disable` | `$claude-local-driver:disable` | Revert to normal mode (turn off local-model guard) |
| `/claude-local-driver:status` | `$claude-local-driver:status` | Jobs, consent, storage, spend |
| `/claude-local-driver:hook on\|off` | `$claude-local-driver:hook on\|off` | Edit guard |
| `/claude-local-driver:clean` | `$claude-local-driver:clean` | Retention cleanup |
| `/claude-local-driver:model` | `$claude-local-driver:model` | Worker models |
| `/claude-local-driver:provider` | `$claude-local-driver:provider` | Switch provider |
| `/claude-local-driver:locallm` | `$claude-local-driver:locallm` | Base URL + model + key for a local/custom endpoint |

`clean` accepts `--all`.

## MCP tools

The server exposes six tools. Claude sees them automatically; Codex may need a tool search first.

| Tool | Input | Returns |
|---|---|---|
| `ping` | `root?` | version, engine version, provider, preset |
| `delegate` | `task` or `plan`+`steps`, `files?`, `done_when?`, `note?`, `brief?`, `source?`, `difficulty?`, `model?`, `wait?`, `root?` | `RUNNING`, `BLOCKED`, or the final block |
| `research` | `question`, `paths?`, `max_words?`, `root?` | `ANSWER`/`UNSURE` brief with refs |
| `reply` | `job`, `answer`, `root?` | the job's next block |
| `jobs` | `action: list\|show\|wait\|cancel`, `job?`, `seconds?`, `root?` | job lines / a block |
| `land` | `job` (or comma-separated), `action: apply\|discard`, `root?` | one line per job |

`root` sends a call into another absolute repository or worktree (an orchestrator's ticket). Consent,
config and records come from that root.

## CLI

```bash
node bin/cli.mjs login [--preset cheapest|balanced|strongest] [--local|--ollama] [--custom]
node bin/cli.mjs enable [path]
node bin/cli.mjs disable [path]
node bin/cli.mjs status
node bin/cli.mjs watch [job id...]
node bin/cli.mjs clean [--all]
node bin/cli.mjs model
node bin/cli.mjs provider
node bin/cli.mjs locallm [--url <url>] [--model <id>] [--key|--key-file|--key-env|--no-key] [--no-verify]
node bin/cli.mjs hook on|off
node bin/cli.mjs codex          # MCP server with Codex instructions
node bin/cli.mjs                # MCP server (what the plugin runs)
```

`login` and the model picker are interactive. Everything else is non-interactive so a skill can
wrap it.

## Result words

`OK` · `PARTIAL` · `FAIL` · `FAIL check=env` · `BLOCKED` · `RUNNING` · `CONFLICT` · `CANCELLED` ·
`TIMEOUT` · `BUDGET` · `PROVIDER` · `CONSENT`. The meaning and the next action are in the
[README](../README.md#reading-a-result).
