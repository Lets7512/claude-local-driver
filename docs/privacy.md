# Privacy

## What leaves the machine

Code is sent to the worker provider **only after** `/claude-local-driver:allow` in that repository.
The `CONSENT` block lists every model that may receive it. Approve once per repository per provider;
changing provider or route asks again.

| Endpoint | What leaves |
|---|---|
| OpenCode Go / OpenRouter / DeepSeek / Command Code / OpenCode Zen | the task, the files the worker reads, and command output |
| Ollama Cloud | as above, to ollama.com |
| Ollama on this machine | nothing |
| A custom endpoint | whatever that endpoint is; a loopback or LAN URL stays on your network |

Research runs read-only in a throwaway worktree and sends the same kind of content.

## What never leaves

- API keys: they live in OpenCode's credential store, or — for a custom endpoint — in the `0600`
  file `locallm` writes beside the user config. The generated engine config references
  `{env:NAME}` or `{file:PATH}` only; no key is printed, logged, or returned to Claude.
- `.env*` files: unreadable by the read tool, and grep results have those matches cut out.
- Anything outside the repository: `external_directory` is denied.
- Prompts and job records: local, under `.claude-local-driver/`, except for the code the worker reads.

## Redaction

Every tool result and every driver-written log passes a redactor that strips key-shaped strings
(`sk-…`, `ci_live-…`). A key pasted into a task cannot be echoed back into Claude's context.

## Local state

| Path | Contents | Retention |
|---|---|---|
| `<repo>/.claude-local-driver/consent.json` | who may see the code | until consent changes |
| `<repo>/.claude-local-driver/jobs/<id>/` | request, events, diff, result | 7 days |
| `<repo>/.claude-local-driver/worktrees/<id>/` | unlanded worktree | 2 days after it ended |
| `~/.config/claude-local-driver/config.json` | provider choice, models, presets | until changed |
| `~/.config/claude-local-driver/local-key` | a key typed into `locallm`, mode 0600 | until `locallm` or `login` rewrites it |
| `~/.local/state/claude-local-driver/spend.jsonl` | per-model cost lines | not pruned |
| OpenCode `auth.json` | provider keys | managed by OpenCode |

`clean` removes only driver-owned folders. `status` shows the size. Add `.claude-local-driver/` to
`.git/info/exclude` (the `allow` command does it) so it never appears in `git status`.

## Consent is not a sandbox

The worker runs as your user. The permission ruleset limits what the model types (no installs, no
pushes, no network fetches, no writes outside the repo), but code it is allowed to run during a test
can still do what your user can. Treat a worker as a junior engineer with your shell, not as a
container.
