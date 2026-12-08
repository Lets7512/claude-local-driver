# cheap-ag: logic wireframe

This is a complete behavioural wireframe of [`muaaz9329/cheap-ag`](https://github.com/muaaz9329/cheap-ag)
(read at `54e4b60`, 7,909 lines of TypeScript), written as the specification the
reimplementation in this repository follows. It describes **what runs, in what order, with what
state, and what changes it**, rather than restating source code.

> **Names.** Upstream stores its state under `.cheapag/`, reads `cheapag.json`, and emits
> `cheapag-result` blocks. This port keeps every contract but renames them to match the plugin:
> `.claude-local-driver/`, `claude-local-driver.json`, `claude-local-driver-result`,
> `claude-local-driver-research`, and `CLD_*` environment hooks. Where this document says
> `.cheapag/`, read the port's `.claude-local-driver/`.

---

## 1. Product logic in one paragraph

The user's frontier model (Claude Code / Codex) plans and reviews. A cheap model — OpenCode Go,
OpenRouter, DeepSeek, Ollama, Command Code, OpenCode Zen, or any OpenAI-compatible endpoint — does the
typing. Every change is made in a private git worktree, verified by the **server** (not the model's
word), and only a verified diff is landed into the user's working tree, uncommitted. The frontier
model never pays to type, and never silently overrides the worker: `delegate` is the only way code
changes are made, a hook enforces that, and the worker's distant failures are routed to a Sonnet
subagent or the user rather than folded back into Opus.

The economics only work if **the frontier model does not re-do or re-check the worker's work**, so
the system is built around trust boundaries:

- the worker proves behaviour by running the step's checks;
- the server reruns those checks itself;
- a passing result is final (`OK`), with risks surfaced but not investigated;
- a failing result carries enough *compressed* evidence (`found:`, `error:`, `tried:`, `worktree:`)
  for a stronger model to take over without re-reading the repository.

---

## 2. Topology

```mermaid
flowchart LR
  CC["Claude Code / Codex<br/>frontier model"] -->|MCP stdio tools| MCP["cheapag MCP server<br/>(src/server.ts)"]
  CLI["cheapag CLI<br/>login · allow · model<br/>provider · status · watch<br/>clean · hook"] -->|shared modules| CORE
  MCP --> CORE["orchestration core<br/>jobs · plan · consent · routing<br/>workspace · verify · report"]
  CORE -->|HTTP + event stream| OC["OpenCode server<br/>pinned 1.19.0, one per process"]
  OC -->|OpenAI-compatible| P["cheap / local provider"]
  CORE -->|git worktree add / apply| G["user repository + .cheapag/"]
  OC -->|edits & commands| WT[".cheapag/worktrees/<job>/"]
  MCP -->|hooks| H["edit guard + takeover budget<br/>(src/hook.ts)"]
```

Processes and state:

| Thing | Lifetime | Where |
|---|---|---|
| MCP server | one Claude Code session | spawned by the host over stdio |
| OpenCode server | one MCP server process | detached child; killed on stdin end / exit |
| Worker session | one job (or one research call) | OpenCode server |
| Job worktree | job start → landing/cleanup | `<repo>/.cheapag/worktrees/<job>/` |
| Job log | 7 days by default | `<repo>/.cheapag/jobs/<job>/` |
| Consent | until rewritten | `<repo>/.cheapag/consent.json` |
| Spend ledger | permanent, user-wide | `$XDG_STATE_HOME/cheapag/spend.jsonl` |
| Login | permanent, user-wide | OpenCode's `auth.json` (+ cheapag user config) |

There is **no daemon**. Everything that survives a process is a file. The only cross-process
coordination is `.cheapag/land.lock` and the filesystem.

---

## 3. Module map (upstream)

| Module | Lines | Owns |
|---|---:|---|
| `jobs.ts` | 1389 | job lifecycle, batches, integration fix, records, reply, land, recovery |
| `login.ts` | 631 | interactive provider setup, key probing, presets, Claude Code registration |
| `hook.ts` | 486 | PreToolUse guard, PostToolUse take-over budget, SessionStart context, update check |
| `opencode.ts` | 393 | binary discovery, generated OpenCode config/agents/tools/plugins, server boot, pin check |
| `worker.ts` | 375 | one OpenCode session reduced to `run/rotate/totals`, question + permission bridges |
| `routing.ts` | 374 | role/preset model tables, consent-filtered routes, fallback chains, spend ledger |
| `report.ts` | 321 | pure renderer for every result block, token-budget truncation |
| `server.ts` | 318 | MCP tools, instructions, per-root preparation, progress notifications |
| `research.ts` | 314 | read-only scout, brief parsing, ref validation, reproduction honesty check |
| `workspace.ts` | 309 | git worktree, diff, 3-way landing, cross-process lock |
| `config.ts` | 308 | config precedence, validation, provider-specific blocks |
| `consent.ts` | 219 | consent store, gate, route-movement detection, CONSENT block |
| `permissions.ts` | 211 | OpenCode ruleset, hard denylist, project scripts |
| `verify.ts` | 178 | command execution, environment-failure detection, error-tail compression |
| `cleanup.ts` | 184 | retention, stale worktree/job/batch removal |
| `status.ts` | 157 | read-only session report + spend |
| `model.ts`, `provider.ts`, `allow.ts`, `watch.ts`, `install.ts`, … | 650 | CLI leaves |

Four modules are **pure** (`report`, `plan`, `routing` decisions, `permissions` construction); the
rest touch the filesystem or a child process.

---

## 4. Data contracts

### 4.1 Configuration

Two files merge, repo wins key-by-key:

1. `$XDG_CONFIG_HOME/cheapag/config.json` (user), else `~/.config/cheapag/config.json`
2. `<repo>/cheapag.json`

Only the user file may contain `provider`, `local`, `ollama`, `preset`. `limits` and `retention`
merge field-by-field; `models` merges per role. Unknown keys are ignored; **wrong types are hard
errors** with `file: key must be …`.

Defaults that matter:

| Key | Default | Meaning |
|---|---|---|
| `link_dirs` | `node_modules`, `.venv`, `venv`, `vendor` | dependency dirs symlinked (never copied) into a worktree |
| `limits.max_turns` | 25 | model rounds per attempt; scaled ×2 medium, ×3 hard |
| `limits.max_minutes` | 20 | **working** minutes; paused while BLOCKED or parked |
| `limits.max_cost_usd` | 0.50 | across the whole job, all attempts |
| `limits.max_parallel` | 3 | batch worker slots |
| `limits.max_blocked_minutes` | 60 | unanswered question expires |
| `limits.repro_by_turns` | 30 | fail-fast for bug-fix steps that edited nothing |
| `limits.takeover_calls` | 15 | `takeover: self` cap enforced by the hook |
| `escalation_skip_at` | 0.8 | skip escalation at 80 % of a tracked Go window |
| `retention` | 2 d unlanded worktrees / 7 d logs | cleanup |
| `hard_tasks`, `takeover`, `on_blocked_command` | `delegate`, `ask`, `ask` | policy switches |

Validation is hand-written (not a schema library) and refuses: absolute or `..` link dirs, build
output as a link dir, a repo setting `local`/`ollama`/`provider`/`preset`, an unknown preset,
non-provider-qualified model names, `models.variants` values that are not strings, `takeover_calls`
below 0, `escalation_skip_at` outside (0, 1].

### 4.2 Provider detection

Candidates are scanned in fixed order and the **first usable** wins, except that a `provider` key in
the user config wins over autodetection:

```
chosen (if still usable) → ollama (config or OLLAMA_API_KEY) → local (config) → first saved login
```

"Usable" means:

| Provider | Usable when |
|---|---|
| OpenCode Go / OpenRouter / DeepSeek / Command Code / OpenCode Zen | id present in `…/opencode/auth.json` |
| Ollama | `ollama` block in user config, **or** `OLLAMA_API_KEY` set (cloud opt-in) |
| Custom endpoint (`local`) | `local` block in user config |

Keys are never read by cheapag. OpenCode reads `auth.json`; the generated config only references
`{env:NAME}` / `{file:PATH}` for endpoints.

### 4.3 Consent

`<repo>/.cheapag/consent.json`:

```json
{ "mode": "all" | "zdr-only" | "models", "provider": "openrouter",
  "models": ["openrouter/deepseek/…"], "route": ["openrouter/…"], "approvedAt": "ISO-8601" }
```

Only the CLI writes it. The gate runs **before** any job, worktree, engine boot or provider call:

```mermaid
flowchart TD
  A["delegate / research"] --> B{"consent exists?"}
  B -- no --> C["return CONSENT block"]
  B -- yes --> D{"consent.provider == current provider?"}
  D -- no --> C
  D -- yes --> E{"route moved?<br/>(openrouter / local / local ollama only)"}
  E -- yes --> C
  E -- no --> F["filter every role + fallback by consent mode"]
  F --> G{"any implement model allowed?"}
  G -- no --> H["FAIL: no allowed model"]
  G -- yes --> I["Route: implement, allowed fallbacks,<br/>escalation, research, tiers"]
```

`zdr-only` on OpenRouter does not filter ids; it injects
`options.provider.zdr = true` into every model so OpenRouter routes to zero-retention upstreams.
Before writing, `cheapag allow` prints exactly what the gate resolves, then appends `.cheapag/` to
`.git/info/exclude` (local, not the tracked `.gitignore`).

### 4.4 Plan grammar

```markdown
# <title>
optional context prose

## 3 <title>
files: src/a.ts, src/b/
do: what to change (may continue on indented lines)
done-when: `npm test -- a.test.ts` passes
dont: optional
needs: 1, 2
difficulty: easy | medium | hard
kind: fix | change
```

Rules enforced by `parsePlan`:

- exactly one H1; steps only after it; ids normalise `s1`, `step-1`, `1` → `1`; duplicates rejected;
- required fields per step: `files`, `done-when`;
- `difficulty`/`kind` enums;
- no `files` entry under `.cheapag/`;
- **three or more numbered/lettered changes in `do:` is rejected** (`1. … 2. … 3. …`, also inline
  after `.`, `;`, `:`), because one plan step must be one delegated change. Hyphen bullets do not
  count.

`selectGroups(plan, steps)` parses `"3"`, `"3-5"`, `"1-2,3,4"` into groups in plan order, rejects
overlap between groups, backwards ranges, and a `needs:` pointing at a later group. Two groups whose
`files:` entries overlap (equal or nested) are **serialised**, not run concurrently.

An inline `task` is converted into a one-step plan file under `.cheapag/plans/` so every downstream
consumer (records, integration check, re-delegation) sees an ordinary plan.

### 4.5 Model route

```
roles = provider defaults
      ← preset's models (unless local endpoint)
      ← user config models
      ← repo config models
```

Each `provider/model` name is split into `{providerID, id}`; names for another provider are ignored
and reported as a warning. OpenRouter models always carry
`options.provider = { data_collection: "deny", sort: "throughput" }`.

`Route` roles: `implement`, `medium`, `hard`, `escalation`, `research`, and fallback arrays. A job's
implement model is `tierModel(route, difficulty)`; the job chain is that model followed by every
allowed fallback (escalation is never also a fallback). The research chain is `research` +
`researchFallbacks`.

### 4.6 Job record (`result.json`)

A superset of the renderer input. Key fields:

```ts
{ format: "cheapag/1", job: "j7f3a", batch: "b4k1x" | null,
  kind: "implement" | "fix", status: JobStatus, landed: boolean,
  plan, steps, provider, pid,
  models: { requested, final, escalated, fallbacks },
  difficulty, billing,
  baseline: { head, stash, tree },   // tree object the diff is against
  worktree: relative path | null, cleanupError,
  sessionID, tests: "pass" | "fail" | "none" | absent,
  error: string[], check: "env" | absent, tried: string[], found: string,
  summary, changed: [{status,path,add,del}], risks: string[], test,
  review: [{path,start,end}], missing: string[], reason, conflict: string[],
  verify: [{cmd,ok,ms}], selfFix, redo, repro,
  question | questions | permission, autoRejected: Rejection[],
  usage: { turns, calls, costUsd },
  timing: { startedAt, endedAt, ms, blockedAt } }
```

`pid` is the **server** process. On restart, any `RUNNING`/`BLOCKED` record whose pid is dead
becomes `CANCELLED reason: server restart`; its worktree is kept.

### 4.7 Result block grammar

One block, first word decides. Statuses:

| Status | Meaning | Rendered sections |
|---|---|---|
| `RUNNING` | one line only | `RUNNING <job> step=… turns=…` |
| `OK` | verified, landed (uncommitted) | headline, summary, changed, risks, review, log |
| `PARTIAL` | turn cap, non-empty diff, checks pass | found, missing, worktree |
| `FAIL` | worker error, failed check, or no changes | error, found, tried, reason, worktree |
| `BLOCKED` | worker question / command permission | question + ≤4 lettered options |
| `CONFLICT` | landing and redo both clashed | conflict lines, worktree |
| `CANCELLED` | user cancel or server restart | reason, worktree |
| `TIMEOUT` | minute cap | found, reason, missing, worktree |
| `BUDGET` | cost cap or every model limited | found, reason, worktree |
| `PROVIDER` | current model keeps failing | found, reason, worktree, `next:` advice |

Headline tokens (order fixed): `status job step= files= +a/-d tests= check= turns= cost=$x.xxx
fix=N esc=1 model=<final> redo=1 billing=zen repro=… test=…`.

Truncation: a layout is rebuilt with progressively smaller cuts (changed 15→5, tried ∞→1, risks
5→3, review 5→3, error lines →12, summary 160→100), stopping as soon as the block is ≤400 estimated
tokens (chars/4). Question text/options, conflict lines, reason, worktree and log are never cut. A
line is tab-expanded and, over 200 chars, middle-elided (never end-elided).

### 4.8 Batch record

```json
{ "format": "cheapag/1", "batch": "b4k1x", "groups": ["1-2","3"],
  "notes": ["steps 1-2,3 serialized (src/app.ts)"],
  "integration": "pending|running|pass|fail|none",
  "integrationError": ["…"], "jobs": ["j…","j…"], "fix": "j…" }
```

Groups land in step order. `integration` runs only when every ended group is landed (or never got a
worktree) and at least one landed. A failure starts **one** fix job over the combined tree; its OK
means integration passed.

### 4.9 Research brief

The worker must end with exactly one fenced block:

```
```cheapag-research
status: answer | unsure | partial
confidence: high | medium | low
refs: src/a.ts:18-42, src/b.ts:31
repro: `cmd` → what it showed, or not attempted
dead ends: what was ruled out, or none
notes: prose answer
```
```

Parsing is lenient (aliases `files`→refs, `notes`→answer; prose continues). Up to five refs survive
validation: file exists in the main checkout, inside the repo and the requested scope, and has the
cited lines. A claimed `repro` survives only if its command appears in the commands the worker
actually ran; otherwise it becomes `unverified (not run): …` and confidence drops to `low`.

---

## 5. Execution flows

### 5.1 Server start

1. `serve()` builds MCP instructions from the repo config (hard-task and take-over policy differ for
   Claude vs Codex).
2. `prepare(cwd)` once: `recoverJobs()` → `cleanProject()` → `startPeriodicCleanup(1 h)`.
3. Each tool call resolves its repository via `callRoot(root)`: a supplied `root` must be absolute
   and inside a git repo; the session cwd otherwise. First use of a root repeats step 2.
4. Every text result passes `redact()` (`sk-…`, `ci_live_…`).
5. Shutdown: stdin end, SIGINT/SIGTERM/SIGHUP, or exit kills the OpenCode process group (SIGTERM,
   then SIGKILL after 3 s; SIGKILL directly on exit).

### 5.2 `delegate`

```mermaid
sequenceDiagram
  participant C as Claude
  participant S as server
  participant J as job runner
  participant G as git
  participant O as OpenCode
  C->>S: delegate(task/plan, steps, difficulty, model?, brief?, source?, wait?)
  S->>S: callRoot + prepare(root)
  S->>J: delegate(req)
  J->>J: consentGate → block or route
  J->>J: resolve brief (id → result.txt, or text) and source (text or file)
  J->>J: inline task → .cheapag/plans/<ts>-<hex>.md
  J->>J: parsePlan + selectGroups
  J->>J: loadConfig, hasCommits, operationInProgress
  J->>O: ensureOpencode(provider, root, route)  (one boot, one route per delegation)
  alt one group
    J->>J: runGroup(wait?) → block
  else several groups
    J->>J: runBatch; wait → first BLOCKED or all settled
  end
```

Pre-flight rejects (each is a `FAIL reason:`) in this order: missing consent → bad brief id → bad
task/plan input → plan under `.cheapag/` → model not allowed → plan path absolute/outside/missing →
plan grammar → step selection → config error → no commits → merge/rebase/rebase-apply/cherry-pick/
revert/unmerged conflicts in flight.

**Worktree creation** (the start of every job):

1. `head = git rev-parse HEAD`
2. `stash = git stash create` (snapshot of tracked modifications; does not touch the checkout or the
   stash list)
3. `git worktree add --detach <repo>/.cheapag/worktrees/<job> HEAD`
4. apply the stash in the worktree
5. copy untracked, non-ignored files (excluding `.cheapag/` and link dirs), skipping nested repos
6. symlink each existing `link_dirs` entry from the main checkout (tracked dependency dirs stay as
   tracked files and remain part of the diff)
7. `git add -A` (excluding `.cheapag/` and linked dirs) + `git write-tree` → `baseline.tree`

Any failure unlinks the links, force-removes the worktree and prunes.

### 5.3 Job lifecycle

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> preparing: start gate released
  preparing --> working: session open
  working --> verifying: prompt returns without error
  verifying --> working: failure → fix 1 / fix 2 / escalation
  verifying --> parked: checks pass
  working --> blocked: question / permission ask
  blocked --> working: reply
  parked --> landing: earlier groups settled
  landing --> done: apply ok
  landing --> working: conflict → redo
  working --> done: cap / cancel / provider
  verifying --> done: cap / cancel
  done --> [*]
```

One job is a closure over ~25 mutable variables in upstream. The invariants that matter:

- **Caps** count across first run, self-fixes and escalation. Turn cap = `max_turns × difficulty
  scale`; it may stop at the *next* tool boundary, and finishing on the last allowed turn is allowed.
  The escalation attempt after a turn-cap stop gets its own cap `min(max_turns, 15)` and a fresh
  `turnBase`.
- **Working clock**: starts when the job actually begins (not while queued), pauses while BLOCKED or
  parked behind an earlier group, resumes on reply/landing, and is cleared at the end.
- **Abort channels**: `halt` ends the worker session; `kill` ends verify; `escTurn` ends only the
  escalation run. A turn-cap stop deliberately lets one final verify run so a PARTIAL never hides
  failing tests.
- **Fail fast** applies only to fixes (`kind: fix`, a fix job, or fix/error vocabulary in step or
  source). By `repro_by_turns × scale` model rounds with no edit outside the carried-over dirty set,
  stop with cap `turns`.
- **Question**: pause the clock, record BLOCKED, snapshot the diff, arm a `max_blocked_minutes`
  timer, announce to delegate/`jobs wait`/batch. `reply` resolves letters or free text, resumes the
  same session, and starts the clock again. A stop while waiting rejects the question.
- **Permission ask**: same mechanism, three options (once / always / refuse); `always` writes the
  prefix to the repo's `allow_commands` in the **server**, never the worker; at most 3 asks per job;
  hard-denied commands are never asked; refused commands are not re-asked in that job.
- **Turn accounting**: a "turn" is an assistant message that carried at least one tool call. Cost is
  read from assistant message updates. `finish` does not count as a turn boundary for the cap.
- **Verification**: commands come from every step's backticked `done-when`, else `test_cmd`. They run
  in the worktree, in order, stopping at the first failure. `CI=1`, `FORCE_COLOR=0`, own process
  group, 5-minute per-command backstop, last 1 MiB of output. Failure output is compressed into at
  most 3 distinct failures, each with message, expected/received and first in-repo frame, 25 lines.
  `envFailure()` distinguishes "command missing / loader broken / killed by us" from failing code;
  an env failure stops fix/escalation loops.
- **Self-fix**: up to 2 prompts in the same session ("Verification failed…"), each followed by a
  verify. A fix that produces no report keeps the previous report.
- **Escalation**: one attempt on the escalation model after the self-fixes, skipped when the model
  is not allowed, already hit its limit in this job, its tracked Go window is ≥
  `escalation_skip_at`, or credits are exhausted. A turn-cap stop with a diff and a failing check
  still gets one escalation round on its own budget.
- **Findings**: after a turn/minute/cost cap, one 30-second, no-tool prompt asks for ≤600 chars:
  where the bug is, hypothesis, ruled out. Stored as `found:`.
- **Reproduction check** (OK only, fixes only): the worker's claimed command must start with one of
  this job's allowed checks, must pass on the fixed tree, and must fail when the non-test changes
  are temporarily replaced by the baseline (files saved in memory, restored in `finally`). Result:
  `fail→pass`, `unverified (why)`, or `none: why` with a risk line.
- **Landing**: take the worktree diff **before** any reproduction check mutates files. Then, under the
  lock, 3-way apply the binary patch to the user's working tree using a throwaway index synced to
  the current on-disk state. `--check` first; git can exit 0 while reporting conflicts, so the
  message is parsed too. Success removes the worktree (release OpenCode's directory first); failure
  leaves the tree untouched.
- **Redo**: on a landing clash, the same job recreates the worktree at the same path from the
  *current* HEAD, 3-way reapplies the original patch (conflict markers allowed), prompts the same
  session with the conflicting files and the original diff, then takes the normal verify/landing
  path. Landing again fails → `CONFLICT` naming each file and which other landed jobs touched it.
- **Status decision** at the end:
  - stopped → `turns` with a non-empty diff and no failing check = `PARTIAL`; other caps map
    `minutes→TIMEOUT`, `cost|provider→BUDGET`, `cancel→CANCELLED`, `down→PROVIDER`.
  - no stop, no error, no failing check → `OK`; landing clash unresolved → `CONFLICT`; else `FAIL`.
- **Persistence**: the record is rewritten on every turn (`result.json`, `result.txt`) through
  write-temp-then-rename. `events.jsonl` gets every redacted engine event; `progress.txt` one line;
  `verify.log` full output; `diff.patch`; `finish.json`; on OK the event log is gzipped.

### 5.4 Batch scheduling

- Every group becomes a job **immediately** (RUNNING until it starts), so any batch block can show it.
- A group waits for earlier groups it overlaps; waits for `needs:` groups to land OK (otherwise it is
  recorded FAIL without starting).
- Worker slots (`max_parallel`) are held while the worker runs, including BLOCKED, and released
  before waiting to land, so a later group can never starve an earlier one.
- `beforeLand` waits for every earlier group to settle: landing is strictly in step order. A BLOCKED
  or cancelled group therefore holds back its successors.
- `look(once)`: returns at the next settlement, the first BLOCKED, or all-settled; if every live job
  is parked behind a BLOCKED one, it returns immediately (nothing can move without a reply).
- After all settle: integration check on the combined tree under the lock, if enabled and every
  ended group landed (or never had a worktree) and something landed.
- A batch left unlanded is finished by `land`: the first `land` that leaves nothing to land claims
  the integration check under the lock and runs it then.

### 5.5 `reply`, `jobs`, `land`

- `reply` accepts a letter (a–d), or free text. One question without a numeric prefix takes the
  simple form; several questions take `1a, 2b` / `1a, 2: free text`, one answer each, with a precise
  error naming the unreadable part or the unanswered number. The job stays BLOCKED on a bad answer.
  In a batch, the response is the batch block at its next settlement.
- `jobs list` prints the headline of the newest 20 records, plus `waiting=<n>m` for a BLOCKED job
  whose server pid is alive.
- `jobs wait` waits for the next settlement (or `seconds` timeout, then a RUNNING progress check-in),
  on a batch id it waits on the live batch; a finished job returns its final block.
- `jobs cancel` stops a live job; only in the process that owns it.
- `land apply` accepts a comma-separated landing order, stopping at the first failure; refuses a job
  still live, belonging to a live batch, already landed/discarded, or without a recorded baseline.
  `land discard` releases and removes the worktree.
- Records are updated after apply/discard (`landed`, `worktree: null`, `discarded`) so research's
  unlanded note and cleanup stay truthful.

### 5.6 Research

1. Consent gate first.
2. Paths: each must be inside the repo; a missing path is resolved by basename among tracked files;
   ambiguity is a precise FAIL; the scope is the resolved relative paths.
3. Config load, commits check, word cap (`min(requested, 600)`, default 200).
4. Boot engine (held), create research log dir, pick research chain.
5. Create a throwaway worktree like a job, install the **read-only** ruleset (read/glob/grep/list
   plus the same safe commands as the worker; no edits, no questions, no web, no external dirs).
6. One routed prompt; on a turn cap, one no-tool 30 s prompt recovers a `status: partial` answer.
7. Parse the brief, validate refs, verify the claimed reproduction against commands actually run.
8. Remove the worktree (failure becomes `cleanupError` without replacing the answer), write
   `research.json` + `result.txt`, note unlanded jobs whose changes research could not see.

### 5.7 Crash recovery and cleanup

- `recoverJobs(root)` rewrites any RUNNING/BLOCKED record whose pid is not alive (or is our own pid,
  i.e. reused) to `CANCELLED`.
- Cleanup only touches `.cheapag/worktrees/<j|r…>` and `.cheapag/jobs/<j|r…>` and
  `.cheapag/batches/<b…>.json`. It refuses a symlinked state dir, keeps in-flight jobs (record
  status + live pid, or a record-less folder younger than 1 h), keeps a job folder while its
  worktree exists, and removes links before a worktree.
- Batch records go when the last referenced job folder is gone; a jobless batch goes by age.
- Server start and every hour run cleanup; `cheapag clean [--all]` does the same synchronously.

---

## 6. Security and permission model

The ruleset passed to every worker session is a flat list of OpenCode rules; **last matching rule
wins**, so the list is ordered:

1. deny `*`
2. allow `read`, `glob`, `grep`, `list`, `lsp`, `todowrite`, `question`, `finish`
3. deny `.env*` reads, then allow `.env.example` / `.env.sample`
4. deny `external_directory`, `webfetch`, `websearch`, `task`, `skill`, `doom_loop`
5. allow `edit`; deny `.git/**`, `.cheapag/**`, `.env*`, `cheapag.json`, all lockfiles; deny edits to
   linked dependency dirs
6. bash: `ask` (or deny) by default; allow the static read-only basics, the project's package.json
   scripts and make targets, config `allow_commands`, and the step's own check commands **exactly as
   written**
7. deny redirects (`*>*`, `*>*>*`), then the hard denylist **last**

The hard denylist is never askable: installs (every package manager, pip, go, cargo, brew), git
mutations (commit/push/reset/checkout/switch/rebase/merge/stash/clean, `--output`, `--ext-diff`),
`rm -rf` variants, `sudo`, `curl`, `wget`, `ssh`, `scp`, shell invocations as command or pipe target,
command substitution, `find -exec/-delete/-fprint`, `sed -i`, `rg --no-ignore`, segments naming
`.env`, `bunx`/`dlx`/`npm exec`, test-runner escape hatches (`go test -exec`, `cargo test --config`).

The engine also gets a **server-wide baseline** ruleset in `OPENCODE_PERMISSION`: the same rules with
`on_blocked_command: deny`, so a session that does not carry its own ruleset can never be looser.

Additional protections:

- `redact()` strips key-shaped strings from every tool result and every on-disk log written by the
  server.
- `.env*` matches are cut from `grep` output by a generated OpenCode plugin (the ruleset protects the
  read tool, not grep).
- Secrets stay in OpenCode's credential store; the generated config only references env/file names.
- A repo's `cheapag.json` may not set `local`/`ollama`/`provider`/`preset`.
- `root` must be absolute, inside a git repository; plan/target paths must stay inside the repo;
  `jobs`/`land`/`reply` validate the id shape before it becomes a path.
- The worker's output is data, not instructions: server instructions say so explicitly.

This is a **guardrail, not a sandbox**: the worker runs as the developer and can execute allowed
tests. The ruleset limits what the model *types*, not what the code it writes can do.

---

## 7. Failure taxonomy → user-visible outcome

| Cause | Where detected | Status | Recovery path |
|---|---|---|---|
| no consent / consent for another provider / route moved | gate | `CONSENT` block | user runs `/cheapag:allow` |
| no allowed model under consent | gate | `FAIL` | widen consent |
| plan/task invalid, plan outside repo | pre-flight | `FAIL` | fix input |
| no commits / merge in progress | pre-flight | `FAIL` | commit/finish operation |
| engine binary missing / version drift / boot timeout | engine | `FAIL` (message says reinstall) | reinstall |
| provider limit on current model | event stream | fallback within chain | next model continues same session |
| all models limited | routing | `BUDGET` | wait for reset, don't retry |
| transient provider error | routing | retry once in a forked session | then `PROVIDER` |
| turn cap | job watcher | `PARTIAL` if diff + checks pass, else `FAIL` | take over from `found:` |
| minute/cost cap | job watcher | `TIMEOUT` / `BUDGET` | split task |
| unanswered question | timer | `CANCELLED` | ask again / re-delegate |
| landing clash | workspace | redo, then `CONFLICT` | `land discard`, fix overlap |
| check cannot run | verify | `FAIL check=env` | land apply, run check yourself |
| worktree delete fails after landing | cleanup | still `OK` + `cleanup error:` | remove manually |

---

## 8. Concurrency and idempotency

- **IDs** are `prefix + 4 base36 chars` from `randomBytes(4)`, checked against existing folders and
  live maps; uniqueness is global across repositories in one process.
- **Records** are rewritten every turn by temp-file + rename; readers never see a half record.
- **Landing** and the integration check share `.cheapag/land.lock`: content `{pid, at, token}`,
  written elsewhere then hard-linked into place; a holder whose pid is dead is broken by rename;
  only the token's owner removes the lock; 10-minute wait (test hook `CHEAPAG_LOCK_TIMEOUT_MS`).
- **Batch landing order** is structural (`turns[i-1]` promise chain), not a sleep.
- **Cleanup** refuses in-flight jobs via status + live pid + 1-hour grace for record-less folders.
- **Every operation is retry-safe** at the user level: a lost server turns running jobs into
  CANCELLED; re-delegating starts from the current tree; landing uses a throwaway index so the
  user's index is never modified.
- Known upstream holes: two processes applying the same job can both pass the pre-checks (the second
  then conflicts); `apply --3way --check` depends on git's wording; a stale lock can be re-taken by
  a third process in a tiny race; `landedSince` uses job end time, not landing time.

---

## 9. Where the reimplementation is deliberately better

The port keeps the product contract and replaces the fragile internals.

| Upstream weakness | claude-local-driver design |
|---|---|
| `runGroup` is a 480-line closure over ~25 mutable `let`s; lifecycle only in a comment | explicit `JobPhase` union + `JobRun` object; every transition goes through one method; illegal transitions are type errors |
| caps are seven loose timers/booleans | one `Budget` object (turns, working ms, USD) with `pause/resume/charge/reason`, unit-tested without a clock |
| `jobs.ts` 1,389 lines; batch scheduling interleaved | `jobs/runner.ts`, `jobs/budget.ts`, `jobs/attempts.ts`, `jobs/landing.ts`, `jobs/batch.ts`, `jobs/integration.ts`; scheduler is a small DAG with explicit slots |
| engine, git, clock, ids are globals/singletons | `Engine`, `Clock`, `IdSource` ports injected through `JobServices`; deterministic tests, no OpenCode needed |
| hard dependency on a heavy OpenCode install | engine adapter is lazily imported; `@opencode-ai/sdk`/`opencode-ai` are optional peers, and a missing engine is a clear typed error |
| config is hand-validated and merges ad hoc | one Zod schema per file, merge by explicit field policy, error paths name the file and key |
| result blocks are assembled with string concatenation | layout builder + `Cuts` policy + `BudgetBlock` unit tests for every status and truncation edge |
| record writes copy the same ritual in three places | `RecordStore` with atomic write, schema parse on read, and versioned `format` |
| batch wakeups rely on a hand-rolled pulse promise | `Settlement` primitive (promise + revision, no lost wakeups) shared by job and batch |
| no single error taxonomy | `DriverError` codes; one mapping table from code → status → next action |
| tests require the whole engine | every core module tested against fakes; one real-git integration test for worktrees/landing |

Published contract compatibility: same result block grammar, same statuses, the same state layout
under a renamed folder (`.claude-local-driver/`), the same plan grammar, and the same MCP tool names
(`ping`, `delegate`, `research`, `reply`, `jobs`, `land`). That is what makes it a reimplementation
rather than a different product.

---

## 10. Reimplementation plan (16 units)

| # | Unit | Files | Owns |
|---|---|---|---|
| 1 | util | `src/util/*` | ids, atomic IO, paths, redaction, text fitting, typed errors |
| 2 | config | `src/config/*` | Zod schemas, precedence merge, allow-command write |
| 3 | providers | `src/providers/*` | provider registry, detection, labels, NO_PROVIDER |
| 4 | routing | `src/routing/*` | presets, routes, chains, fallbacks, spend ledger, escalation skip |
| 5 | consent | `src/consent/*` | store, gate, route movement, CONSENT block |
| 6 | plan | `src/plan/*` | grammar, groups, overlap, needs |
| 7 | report | `src/report/*` | job/research/batch/consent renderers, truncation |
| 8 | verify | `src/verify/*` | command extraction, process runner, env failure, error tail |
| 9 | permissions | `src/permissions/*` | ruleset, hard deny, project scripts, prefixes |
| 10 | workspace | `src/workspace/*` | git wrapper, worktree, diff, 3-way land, lock, guards |
| 11 | engine | `src/engine/*` | engine port + lazy OpenCode adapter (config, spawn, session) |
| 12 | job runner | `src/jobs/*` | phases, budget, attempts, questions, repro, landing, redo, records |
| 13 | batch | `src/jobs/batch*`, `integration*` | slots, DAG, landing order, integration fix job |
| 14 | research | `src/research/*` | research loop, brief parser, ref validation |
| 15 | CLI | `src/cli/*` | login/install/allow/model/provider/status/watch/clean/hook |
| 16 | MCP | `src/mcp/*` | server, tools, instructions, root preparation, progress |

Verification gates: `npm run typecheck` clean, `npm test` green, one real-git worktree/landing test,
one MCP in-memory round trip, one fake-engine job from RUNNING to OK and one to BLOCKED→reply→OK.
