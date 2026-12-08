# Unit 12 — job runner

Own: `src/jobs/budget.ts`, `src/jobs/attempts.ts`, `src/jobs/record.ts`, `src/jobs/repro.ts`,
`src/jobs/questions.ts`, `src/jobs/runner.ts`, `src/jobs/index.ts`, `test/jobs.test.ts`.

Read wireframe §5.2–5.3, §8, and the frozen seam `src/jobs/contract.ts`. Port the job lifecycle,
but replace the upstream closure with an explicit `JobRun` object and an explicit phase.

Available (frozen APIs; do not edit):
- `../config/index.js`: loadConfig, addAllowCommand
- `../consent/index.js`: consentGate (Gate union; render via `../report`)
- `../plan/index.js`: parsePlan, selectGroups, inlinePlanSource
- `../report/index.js`: renderJob, failBlock, permissionOptions
- `../routing/index.js`: chain, runRouted, tierModel, modelName, routeModels, recordSpend,
  escalationSkip
- `../verify/index.js`: verifyCommands, checkAllows, runVerify, errorTail, envFailure, sameFailure
- `../permissions/index.js`: workerRuleset, projectScripts
- `../workspace/index.js`: projectRoot, callRoot, createWorktree, removeWorktree, worktreeDiff,
  operationInProgress, land, conflictPaths, reapply, leftoverMarkers, jobWorktree, withLock,
  hasCommits
- `../domain.js`: Engine/EngineSession, records, caps, `DriverError`
- `../engine/index.js`: engine factory (only in tests via a fake Engine)

Implement:

**budget.ts**
- `class JobBudget` — fields turns/workingMs/cost; `startClock(clock)`, `pause(clock)`, `resume`,
  `chargeTurn`, `chargeCost`, `turnsUsed`, `remainingMs`, `stopReason`; injected `Clock`; unit tests
  with a fake clock. One timer only; pause is idempotent; a stop fires once.

**record.ts**
- `newJobDir(root, ids): {job, dir}` — atomic mkdir, excludes live ids.
- `class RecordWriter` — `write(record)` updates result.json + result.txt atomically with
  `blockTokensApprox`; `request.json`, `progress.txt`, `events.jsonl`, `verify.log`, `diff.patch`,
  `finish.json` helpers; `gzipEvents()`.
- `finalizeRecord` builder shared with the runner (status sections, risks order, env check,
  review range validation ≤5, test file detection, usage/timing). Export `TEST_FILE`.

**attempts.ts**
- `runAttempts(deps): Promise<AttemptOutcome>` — one prompt then verify, up to 2 self-fixes and one
  escalation; skip fixes/escalation on env failure; `tried:` lines (`fix 1`, `fix 2`, `esc`) with
  passed / same failure / different failure; only the escalation may run on another model; a turn
  cap still runs one final verify.
- `escFromTurnCap` path: with a diff and a failing check, one escalation round on `min(max_turns,15)`.

**repro.ts**
- `checkRepro(worktree, claim, allowed, passed, changed, signal)` — command must start with an
  allowed check, pass on fixed code, then fail after non-test changes are temporarily replaced by
  baseline content (in memory, restored in finally); returns `{repro?, risk?}`. No git stash; never
  leave a modified worktree file.

**questions.ts**
- `class InteractionGate` — registers a BLOCKED job in a module-level map; `ask(questions,
  permission?, always?)` resolves answers, rewrites the block, arms expiry; `reply(job, answer)`
  parsing letters / `1a, 2b` / `1a, 2: text`; `permissions` option mapping; `stopAll()`.
  Export `blockedJobs()`, `notWaitingReason(root, job)`.
- `parseAnswers(answer, questions)` exported and tested.

**runner.ts**
- `runGroup(shared: SharedContext & GroupRun, deps?): JobHandle` — the whole lifecycle from wireframe:
  model/tier selection and `request.json`; worktree; ruleset; session via `engine.start`; event
  progress (`step … turn … tool target … Ns`); caps; fail-fast (`kind: fix` or FIX_WORDS, dirty-set
  carried over); questions/permissions; verify + attempts + escalation; findings prompt on caps;
  repro check; parking + landing; redo on clash; status mapping; spend ledger; cleanup; atomic
  records; BLOCKED settles and resumes.
- `delegate(req: DelegateRequest, ctx: DelegateContext): Promise<string>` — gate, brief/source
  resolution, inline plan under `.claude-local-driver/plans/` (timestamp+token), parse/select, pre-flight,
  `ctx.engineFor(route)`, `hold`, single group vs `runBatch` (import from `./batch.js`; unit 13
  writes it; treat its exported `runBatch(groups, shared)`/`BatchRun` as frozen), wait semantics.
- `jobsTool(input, ctx)`, `landJobs(input, ctx)`, `replyTool(input, ctx)`, `recoverJobs(root)`,
  `records(root)`, `blockedFor(record)`.
- `index.ts` barrel re-exporting the public API + types from contract.

Tests: use a `FakeEngine` (scripted session in the test) + real temp git repo + real shell checks.
Cover: OK path (changes land uncommitted, worktree removed), FAIL when a check fails and both
fixes + escalation do not help, PARTIAL on turn cap with a diff and passing check, BLOCKED then
reply resumes and lands, permission ask once/always/reject, cancel, recoverJobs on a dead pid,
land apply/discard, no-consent FAIL/CONSENT, inline task plan file. Keep each test's engine
scripted and short (no timers longer than 1 s; use tiny max_minutes via config).
