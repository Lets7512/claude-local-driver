# Unit 7 — report

Own: `src/report/job.ts`, `src/report/research.ts`, `src/report/batch.ts`, `src/report/index.ts`,
`test/report.test.ts`.

Pure rendering, no I/O. Read wireframe §4.7 and §4.8. Input types are in `src/domain.ts`
(`JobRecord`, `BatchRecord`, `ResearchRecord`, `ConsentRecord`, `PermissionBlock`). Re-export the
record types from `src/report/index.ts` for callers.

Implement:
- `NO_SUMMARY = "(worker gave no summary)"`, `failBlock(reason)`, `permissionOptions(prefix)` (3
  lettered options; always-allow names the prefix and claude-local-driver.json `allow_commands`).
- `renderJob(record, budget = 400, compact = false): string`.
  - RUNNING → one line `RUNNING <job> step=<steps> turns=<n>`.
  - BLOCKED + permission → the permission layout (title/command/why + a/b/c + next line); when
    `canAlwaysAllow === false`, option b is omitted.
  - Otherwise headline tokens exactly as wireframe §4.7, then summary/changed/risks/review, then the
    status's sections (`OK none · PARTIAL found missing worktree · FAIL error found tried reason
    worktree · BLOCKED question · CONFLICT conflict worktree · CANCELLED reason worktree ·
    TIMEOUT found reason missing worktree · BUDGET/PROVIDER found reason worktree`, PROVIDER adds
    the `next:` advice), log last.
  - `compact` (batch) drops summary/changed/review/log; OK keeps risks.
  - `lead`: when summary is NO_SUMMARY and found exists, `found:` leads.
  - `check === "env"` renders `error: environment: the check could not run (<first>)`.
  - Questions: `question N:`, `options:` with `a)`… up to 4. `questions` overrides `question`.
  - Truncation: rebuild layout cutting changed 15→5, tried ∞→1, risks 5→3, review 5→3, error lines
    down to 12, summary 160→100 while `length/4 > budget`; question/reason/conflict/worktree/log
    never cut. Tabs→2 spaces. Lines >200 chars elide the middle.
- `renderResearch(record)` — headline `STATUS <id> files_read= turns= cost= model= status=partial`,
  files (`path:start-end`, single line `path:start`), repro, dead ends, `notes:` wrapped prose,
  confidence, reason, cleanup error, worktree, unlanded note, log.
- `renderBatch(batch, jobs, fix?)` — header counts by urgency, landed, integration, cost including
  the fix; notes; integration error; fix block first; job blocks sorted
  BLOCKED,CONFLICT,FAIL,BUDGET,PROVIDER,TIMEOUT,CANCELLED,PARTIAL,RUNNING,OK, consecutive RUNNING
  lines merged; `full blocks: jobs show …` for compacted settled blocks; `next:` reply/wait.
- `renderConsent(record)` — 4 lines `CONSENT repo=`, `send:`, `retention:`, `approve:`.

Tests: every status layout; headline ordering; middle elision; budget cuts (large changed/error);
permission block without option b; compact batch; `full blocks` line; consent lines; research refs
and wrapped prose.
