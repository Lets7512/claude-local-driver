# Unit 13 — batch scheduler + integration check

Own: `src/jobs/batch.ts`, `src/jobs/integration.ts`, `test/batch.test.ts`.

Read wireframe §5.4 and `src/jobs/contract.ts` (frozen). Unit 12 exports
`runGroup(shared, ...): JobHandle` from `src/jobs/runner.ts`; treat it as frozen and import it.

Implement:

**batch.ts**
- `runBatch(groups: Group[], shared: SharedContext): BatchRun`:
  - one batch record under `.claude-local-driver/batches/<id>.json`, unique ids (inject `shared.ids`);
  - notes for serialised overlapping groups; `needs:` only to earlier groups;
  - every group's job created immediately, RUNNING until its start gate;
  - start gate: wait for earlier overlapping groups' settlements, then needs (non-OK → fail before
    start with a reason), then acquire one of `max_parallel` slots;
  - `beforeLand` releases the slot and awaits the previous group's full turn (landing is in step
    order); `beforeRedo` re-acquires a slot;
  - `look(once, progress)`: return the batch block at the next settlement, at the first BLOCKED, or
    when every live job is parked behind a BLOCKED one; all-settled awaits integration;
  - `all` resolves the final records and runs the integration check when eligible;
  - deterministic, no lost wakeups: use a small settlement primitive/revision rather than a boolean.
- Export `renderBatchState`? Use `../report` `renderBatch`.
- Export `activeBatch(id)` / `activeBatchFor(root, id)` lookups used by `reply`/`jobs wait` via
  `src/jobs/index.ts` (unit 12 will import; coordinate by exporting from your barrel `batch.ts`).

**integration.ts**
- `integrate(root, cmd, batchId, state, landed, save, fixer, started)`:
  - set `integration: "running"` + save;
  - run the command once on the combined tree under `withLock`;
  - pass → `"pass"`;
  - fail → one fix job (kind fix) from a fresh worktree of the combined state, verifying only that
    command; record `fix`; OK → pass; else `"fail"` with the error tail;
  - any thrown error → fail with `integration check: <message>`;
  - `finally` save.
- `allLanded(jobs)` — every job ended, and each landed or has no worktree, and at least one landed.
- `integrateLater(root, config, batchId, ctx)` — for `land` when the batch's last group is landed
  later: read the record, return undefined if active/already claimed; claim under the lock
  (`integration === "pending"` → running); run; return the batch block.

Tests: with a fake `runGroup` injected (prefer a parameter or a module seam you add in batch.ts)
cover: slots never exceed max_parallel; overlap serialisation and its note; needs failure before
start; landing in step order; `look` returns at BLOCKED without waiting; integration pass/fail/fix;
allLanded table. Do not require real jobs.
