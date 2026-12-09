<div align="center">

<img src="assets/logo.svg" alt="claude-local-driver logo" width="88" height="88">

# claude-local-driver

**Your frontier model is a principal engineer. Stop paying it to type.**

Claude plans and reviews. A cheap or local model implements, in its own git worktree.
The driver server runs the checks itself; only proven work lands, uncommitted.

[![Claude Code plugin](https://img.shields.io/badge/Claude%20Code-plugin-D97757?style=flat-square)](https://claude.com/claude-code)
[![Codex plugin](https://img.shields.io/badge/Codex-plugin-111?style=flat-square)](docs/install.md#codex)
[![omp plugin](https://img.shields.io/badge/omp-plugin-f86b1d?style=flat-square)](docs/install.md#omp)
[![Tests](https://img.shields.io/github/actions/workflow/status/Lets7512/claude-local-driver/test.yml?branch=main&style=flat-square&label=tests)](https://github.com/Lets7512/claude-local-driver/actions/workflows/test.yml)
[![Version](https://img.shields.io/badge/version-0.1.14-111?style=flat-square)](CHANGELOG.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-111?style=flat-square)](LICENSE)
[![Node ≥20](https://img.shields.io/badge/node-%E2%89%A520-111?style=flat-square)](https://nodejs.org)

<a href="#install">Install</a> · <a href="#quick-start">Quick start</a> · <a href="#how-it-works">How it works</a> · <a href="#reading-a-result">Results</a> · <a href="#commands">Commands</a> · <a href="#settings">Settings</a> · <a href="docs/README.md">Docs</a> · <a href="#faq">FAQ</a>

</div>

<p align="center">
  <img src="assets/hero.svg" alt="Claude writes one task; a local worker edits in a linked worktree; the server runs the checks; only passing work lands uncommitted" width="880">
</p>

## Why this exists

A $200 plan buys about the same tokens it always did. The expensive part is not the thinking, it is
the typing: reading files, writing boilerplate, re-running tests. A model that costs half a cent per
task can do that work, as long as something makes it prove the result.

`claude-local-driver` is that arrangement, implemented as a Claude Code plugin:

- **One call changes code.** `delegate` is the only edit path. Small, mechanical or multi-file,
  it all goes to the worker.
- **Your project stays clean.** Work happens in a detached git worktree carrying your HEAD,
  uncommitted changes and untracked files. Dependency directories are linked, never copied.
- **The server verifies, not the model.** It runs the step's `done-when` commands itself. Up to two
  self-fixes, then one escalation, then a compressed evidence block.
- **Passing work lands uncommitted.** You review the diff and commit. Nothing is ever committed or
  pushed by the driver.
- **Claude stays in charge.** A passing result is trusted. A failure is routed to a Sonnet subagent,
  the user, or a different worker model — never silently folded back into Opus.

## Install

The plugin ships compiled JavaScript (`dist/`) with **zero runtime dependencies**, so it boots
immediately with no `npm install` step after install. The worker engine is **Pi** (`pi --mode rpc`),
which runs directly in each job's isolated worktree with no background server or `npx` download.

### Claude Code

```bash
claude plugin marketplace add Lets7512/claude-local-driver
claude plugin install claude-local-driver@claude-local-driver
```

Start a new session, then once per repository:

```
/claude-local-driver:enable
```

Check it is connected with `/claude-local-driver:status`, and the worker with
`/claude-local-driver:model`.

### Codex

```bash
codex plugin marketplace add Lets7512/claude-local-driver
codex plugin add claude-local-driver@claude-local-driver
```

Trust its hooks when asked, then run `$claude-local-driver:enable` in your project.

### omp

```bash
omp plugin marketplace add Lets7512/claude-local-driver
omp plugin install claude-local-driver@claude-local-driver
```

### From a working copy

```bash
git clone https://github.com/Lets7512/claude-local-driver
cd claude-local-driver
npm ci
npm run build
claude plugin marketplace add "$PWD"
claude plugin install claude-local-driver@claude-local-driver
```

### You need

- Claude Code (or Codex / omp)
- Node.js 20+
- One provider: OpenCode Go, OpenRouter, DeepSeek, Ollama (local or cloud), Command Code,
  OpenCode Zen, or any OpenAI-compatible endpoint
- An API key with a few dollars on it (a local Ollama needs none)

Set up a provider without leaving your installed plugin. Run `/claude-local-driver:login` in
Claude Code to get the exact local `node …/bin/cli.mjs login` path on your machine, or use
`/claude-local-driver:locallm` directly for any local or custom OpenAI-compatible endpoint.
From a working copy:

```bash
node bin/cli.mjs login
```
It asks for the provider, the worker models and the key (hidden), checks the key, and stores the
login in OpenCode's credential store. The key never reaches Claude, and the plugin never reads it.

## Quick start

1. In any project: `/claude-local-driver:enable` to force all reads and writes through the local model (`/claude-local-driver:disable` to revert).
2. Ask Claude for a change, as usual. It calls `delegate` instead of editing.
3. Read the result block. `OK` means tests passed and the diff is in your working tree.
4. Review with `git diff`, commit when happy.

No plan file is needed for one change:

```
Delegate: add monthly budgets to the expense tracker, plus a CSV export. Tests for everything.
```

For multi-step work, write a plan under `.plan/` and pass `plan` + `steps`.

## How it works

```mermaid
flowchart LR
  C["Claude Code<br/>plans + reviews"] -->|delegate| S["driver server<br/>consent · routing · caps"]
  S -->|creates| W["git worktree<br/>HEAD + dirty + untracked"]
  W --> E["cheap / local model<br/>edits + runs checks"]
  E --> V{"server runs<br/>done-when"}
  V -- pass --> L["3-way land<br/>uncommitted"]
  V -- fail --> F["2 self-fixes<br/>1 escalation"]
  F --> V
  V -- still fail --> B["FAIL with<br/>error · found · tried"]
  B --> T["Sonnet subagent<br/>or the user"]
```

Every job has a hard budget: 25 model rounds (scaled by difficulty), 20 working minutes, $0.50 by
default. Blocked questions pause the clock. A crash turns live jobs into `CANCELLED`, never a
half-written record. Details: [docs/how-it-works.md](docs/how-it-works.md) and the full
[logic wireframe](docs/wireframe.md).

## Reading a result

The first word decides what Claude does next.

| Word | Meaning | Next action |
|---|---|---|
| `OK` | Verified and landed uncommitted | Trust it. Read `risks:`, review the diff |
| `PARTIAL` | Turn cap, diff exists, checks pass | Read `found:`/`missing:`, `land apply` to continue |
| `FAIL` | Check failed or worker errored | Read `error:`, `found:`, `tried:` |
| `FAIL check=env` | The check could not run | `land apply`, run the check yourself |
| `BLOCKED` | The worker asked a question | Ask the user, then `reply(job, letter)` |
| `RUNNING` | Still working | `jobs wait` |
| `CONFLICT` | Landing and redo both clashed | `land discard`, fix the overlap, delegate again |
| `TIMEOUT` | Minute cap | Split the step |
| `BUDGET` | Cost cap or every model limited | Tell the user, including the reset time |
| `PROVIDER` | The worker's model keeps failing | Ask: continue with Claude, or switch model |
| `CONSENT` | This repository has not opted in | Ask the user to run `/claude-local-driver:allow` |

## Commands

| Claude Code | Codex / omp | What it does |
|---|---|---|
| `/claude-local-driver:enable` | `$claude-local-driver:enable` | Force all reads and writes to use the local model |
| `/claude-local-driver:disable` | `$claude-local-driver:disable` | Revert to normal mode (turn off local-model guard) |
| `/claude-local-driver:status` | `$claude-local-driver:status` | Recent jobs, consent, storage and tracked spend |
| `/claude-local-driver:hook on` | `$claude-local-driver:hook on` | The edit guard: Claude must delegate instead of typing |
| `/claude-local-driver:clean` | `$claude-local-driver:clean` | Remove old job folders and unlanded worktrees |
| `/claude-local-driver:model` | `$claude-local-driver:model` | Main, medium, hard, research, escalation and fallback models |
| `/claude-local-driver:provider` | `$claude-local-driver:provider` | Switch to another provider you already logged in to |
| `/claude-local-driver:locallm` | `$claude-local-driver:locallm` | Point the worker at a local or custom OpenAI-compatible endpoint (base URL, model, key) |
| `/claude-local-driver:login` | `$claude-local-driver:login` | Show the exact local `login` command for your installed plugin |

Follow a running job in a second terminal:

```bash
node bin/cli.mjs watch
```

## Local endpoint

Any OpenAI-compatible server works: llama.cpp, LM Studio, vLLM, LiteLLM, Ollama, a gateway, or a
vendor API. Point the driver at it in one command:

```
/claude-local-driver:locallm --url http://127.0.0.1:8080/v1 --model qwen2.5-coder
```

Or run `node <plugin-root>/bin/cli.mjs locallm` in a terminal to type the key with hidden input.
A key typed there is written to a `0600` file beside the user config and referenced as `{file:…}`;
it is never printed and never reaches Claude. Use `--key-file /abs/path` or `--key-env VAR` to
reference one that already exists, and `--no-key` for servers that need none. `--context`,
`--output` and `--input-price`/`--output-price` are optional. The command switches `provider` to
`local`; run `/claude-local-driver:enable` in each workspace afterwards.

## Settings

Optional `claude-local-driver.json` in a repository, or `~/.config/claude-local-driver/config.json`
for every repository (the repo wins key by key):

| Setting | Default | What it does |
|---|---|---|
| `takeover` | `"ask"` | After a failure: ask the user, hand it to Sonnet, or let Claude do it (capped at 15 calls) |
| `hard_tasks` | `"delegate"` | Who implements a `hard` task: the worker, Claude, or Claude's Sonnet subagent |
| `on_blocked_command` | `"ask"` | Pause for the user when the worker wants a command off the allow list, or refuse it |
| `limits.max_turns` | `25` | Model rounds per attempt (×2 medium, ×3 hard) |
| `limits.max_minutes` | `20` | Working minutes; paused while BLOCKED |
| `limits.max_cost_usd` | `0.50` | Whole-job cost cap |
| `limits.max_parallel` | `3` | Concurrent batch groups |
| `limits.repro_by_turns` | `30` | Stop a bug-fix step that edited nothing by this round |
| `limits.takeover_calls` | `15` | Cap for `takeover: self` |
| `models` | from login | `implement`, `medium`, `hard`, `research`, `escalation`, `fallback`, `variants` |
| `retention` | 2 d worktrees / 7 d logs | Cleanup |
| `test_cmd` / `integration_cmd` | none | Fallback check / batch-wide check |
| `allow_commands` | `["npx tsc --noEmit"]` | Extra commands the worker may run |
| `link_dirs` | `node_modules`, `.venv`, `venv`, `vendor` | Dependency dirs linked into a worktree |
| `guard_lines` | `20` | Edit size the optional guard denies |

## Supported providers

| # | Provider | Get a key | Good to know |
|---|---|---|---|
| 1 | OpenCode Go | [opencode.ai](https://opencode.ai) | Set Regions to Global for the DeepSeek models |
| 2 | OpenRouter | [openrouter.ai/keys](https://openrouter.ai/keys) | Pick this if unsure; data collection is always denied |
| 3 | DeepSeek | [platform.deepseek.com](https://platform.deepseek.com) | |
| 4 | Ollama | none for this machine; [ollama.com](https://ollama.com) for cloud | Local endpoint sends nothing |
| 5 | Command Code | [commandcode.ai](https://commandcode.ai) | Needs a plan with API access |
| 6 | OpenCode Zen | [opencode.ai/zen](https://opencode.ai/zen) | Pay-as-you-go |
| 7 | Custom endpoint | your own | Any OpenAI-compatible API; keys are `{env:}`/`{file:}` references |

## FAQ

**Is a half-cent model actually any good?**
On its own, no. With a written task, a check it must pass and a referee that runs the check, most of
the time. When it is not, it says so and a stronger model takes over.

**Does Claude check the work?**
The tests check the work; the server runs them. Re-reading every passing diff cost tokens and caught
nothing in the measurements this design is based on, so a pass is trusted. You still review before
committing.

**Where does my code go?**
Only after you run `/claude-local-driver:allow`, to the models that command printed. A local Ollama
or a local custom endpoint sends nothing off the machine. Keys stay in OpenCode's credential store.

**Will it commit or push?**
Never. Changes land uncommitted. Your git, your call.

**Can I use it at work?**
Yes. MIT licensed.

## Development

```bash
npm ci
npm run typecheck
npm test          # unit + real-git integration tests
npm run build     # dist/, what bin/*.mjs imports; committed for plugin installs
```

Architecture, module boundaries and design deltas are in [docs/wireframe.md](docs/wireframe.md).
Release flow: `npm run bump patch`, then tag and push; the release workflow builds and publishes the
GitHub release (and npm when a token is configured).

## License

[MIT](LICENSE). Built as an independent, cleaner implementation of the ideas in
[cheap-ag](https://github.com/muaaz9329/cheap-ag), which is also MIT.
