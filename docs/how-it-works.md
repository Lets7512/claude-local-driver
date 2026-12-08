# How it works

The short version: Claude plans, `delegate` runs a cheap or local model in a private git worktree,
the **server** runs the checks, and only passing work lands in your working tree, uncommitted.

The complete specification — data contracts, state machines, error mapping, concurrency and the
security model — is in [wireframe.md](wireframe.md).

## A job, end to end

```mermaid
sequenceDiagram
  participant C as Claude
  participant S as driver
  participant G as git
  participant W as worker
  C->>S: delegate(task)
  S->>S: consent gate, config, plan parse
  S->>G: worktree add + stash snapshot + untracked copy + links
  S->>W: session(ruleset, model)
  W->>W: explore, edit, run the step's checks
  S->>S: run done-when itself
  alt checks pass
    S->>G: 3-way apply to the working tree
    S-->>C: OK (uncommitted diff)
  else checks fail
    S->>W: "fix the cause" (max 2)
    S->>W: one escalation on a stronger model
    S-->>C: FAIL with error/found/tried
  end
```

### 1. Consent and routing

Before a job exists, the server checks `.claude-local-driver/consent.json`. No consent, consent for another
provider, or a moved route returns a `CONSENT` block naming every model that would see the code.
With consent, the route filters every role and fallback, then picks the model by difficulty.

### 2. The worktree

The job starts from:

- `HEAD`;
- tracked modifications (`git stash create`, a snapshot that leaves your checkout and stash list
  alone);
- untracked non-ignored files (a freshly written plan, for example);
- symlinks to dependency dirs (`node_modules`, `.venv`, …), never copies.

The baseline is written as a git tree object without committing. Everything the worker does is
measured against it.

### 3. The worker

A session gets:

- the whole plan and the current step(s);
- the optional scout brief and the user's verbatim request (`source`);
- a permission ruleset: read/search, safe commands and the step's own checks allowed; `.env`,
  lockfiles, `.git`, the driver's state and dependency dirs protected; installs, pushes, network
  fetches, shells and file-writing one-liners denied last, so they always win.

It is told to edit files itself, avoid exploration loops, write a reproduction test for a fix, and
report through `finish`.

### 4. Verification

Checks are the step's backticked `done-when` commands, else `test_cmd`. They run in the worktree,
in order, stopping at the first failure. Output is compressed to at most three distinct failures;
full output stays in the job log.

- Up to **2 self-fixes** in the same session, each followed by a verify.
- One **escalation** on a stronger model, skipped when that model is already limited, not consented,
  or near its tracked Go window.
- An **environment failure** (command not found, broken loader) stops the loop: no edit can fix it.
- A bug fix's claimed reproduction is **checked by the server**: it must pass on the fixed tree and
  fail once the non-test changes are set aside.

### 5. Landing

The patch is taken before any reproduction check mutates files. Under a cross-process lock, it is
3-way applied against a throwaway index synced to your working tree. A clash leaves your tree
untouched; one redo replays the original change onto the current code, and if that cannot reconcile,
the job ends `CONFLICT` naming each file and which other job touched it.

### 6. Batches

Plan groups become jobs immediately. Up to `max_parallel` workers run at once. Groups whose `files:`
overlap are serialised; `needs:` waits for a dependency to land OK. They land in step order. When
everything landed, one integration check runs on the combined tree; a failure starts one fix job.

## The budget

| Cap | Default | Counts |
|---|---|---|
| turns | 25 (×2 medium, ×3 hard) | assistant rounds with a tool call |
| minutes | 20 | **working** time; paused while BLOCKED or parked |
| cost | $0.50 | whole job, every attempt |
| blocked | 60 min | an unanswered question expires |
| parallel | 3 | batch worker slots |

A turn-cap stop with a non-empty diff and passing checks is `PARTIAL`, never `FAIL` that hides
failing tests. A cost stop is `BUDGET`; every model limited is also `BUDGET`; a persistently failing
model is `PROVIDER`.

## Failures and evidence

A failed job returns `error:` (the compressed check failure), `found:` (a 600-character note from a
stopped worker: where the bug is, its hypothesis, what it ruled out), `tried:` (each fix and its
verdict) and `worktree:` (where the changes still are). That is enough for a stronger model to take
over without re-reading the repository.

## Crash recovery

Records carry the server pid. On the next start, a `RUNNING` or `BLOCKED` job whose pid is gone
becomes `CANCELLED`, and its worktree is kept. Cleanup runs at start and hourly, and only ever
touches driver-owned folders.
