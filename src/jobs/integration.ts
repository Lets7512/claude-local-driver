/**
 * The batch integration check: one command over the combined landing tree, and at most
 * one fix job when it fails. Also owns the batch record file and the live-batch registry,
 * because `land` later claims the check from another process.
 */

import { dirname, join, resolve } from "node:path";
import {
  BATCH_ID_RE,
  JOB_ID_RE,
  type BatchId,
  type BatchIntegration,
  type BatchRecord,
  type Config,
  type JobId,
  type JobRecord,
  type Progress,
} from "../domain.js";
import { renderBatch } from "../report/index.js";
import { ensureDir, readJsonFile, writeJsonAtomic } from "../util/atomic.js";
import { assertBatchId } from "../util/ids.js";
import { errorTail, runVerify } from "../verify/index.js";
import { withLock } from "../workspace/index.js";
import type { BatchRun } from "./contract.js";
import { readRecord } from "./record.js";

// ---------------------------------------------------------------- batch record file

export function batchPath(root: string, batch: BatchId): string {
  return join(root, ".claude-local-driver", "batches", `${assertBatchId(batch)}.json`);
}

const INTEGRATIONS: readonly BatchIntegration[] = ["pass", "fail", "pending", "running", "none"];

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.every((entry): entry is string => typeof entry === "string") ? [...value] : undefined;
}

function jobList(value: unknown): JobId[] | undefined {
  if (!Array.isArray(value)) return undefined;
  if (!value.every((entry): entry is string => typeof entry === "string" && JOB_ID_RE.test(entry))) {
    return undefined;
  }
  return [...value];
}

/** Read and validate one batch record; a damaged or foreign file reads as `undefined`. */
export function readBatch(root: string, batch: BatchId): BatchRecord | undefined {
  if (!BATCH_ID_RE.test(batch)) return undefined;
  const raw = readJsonFile<Record<string, unknown>>(batchPath(root, batch));
  if (raw === undefined) return undefined;
  if (raw["format"] !== "claude-local-driver/1" || raw["batch"] !== batch) return undefined;
  const groups = stringList(raw["groups"]);
  const notes = stringList(raw["notes"]);
  const jobs = jobList(raw["jobs"]);
  const rawIntegration = raw["integration"];
  const integration =
    typeof rawIntegration === "string" ? INTEGRATIONS.find((value) => value === rawIntegration) : undefined;
  if (groups === undefined || notes === undefined || jobs === undefined || integration === undefined) {
    return undefined;
  }
  const errors = raw["integrationError"] === undefined ? undefined : stringList(raw["integrationError"]);
  if (raw["integrationError"] !== undefined && errors === undefined) return undefined;
  const fix = raw["fix"];
  if (fix !== undefined && !(typeof fix === "string" && JOB_ID_RE.test(fix))) return undefined;
  return {
    format: "claude-local-driver/1",
    batch,
    groups,
    notes,
    integration,
    ...(errors === undefined ? {} : { integrationError: errors }),
    jobs,
    ...(fix === undefined ? {} : { fix }),
  };
}

export function saveBatch(root: string, state: BatchRecord): void {
  const path = batchPath(root, state.batch);
  ensureDir(dirname(path));
  writeJsonAtomic(path, state);
}

// ---------------------------------------------------------------- live batches

type LiveBatch = { root: string; run: BatchRun };

const live = new Map<BatchId, LiveBatch>();

export function registerBatch(root: string, batch: BatchId, run: BatchRun): void {
  live.set(batch, { root: resolve(root), run });
}

export function unregisterBatch(batch: BatchId): void {
  live.delete(batch);
}

/** The batch scheduler running in this process, if any. */
export function activeBatch(batch: BatchId): BatchRun | undefined {
  return live.get(batch)?.run;
}

/** The live batch with this id, only when it belongs to `root`. */
export function activeBatchFor(root: string, batch: BatchId): BatchRun | undefined {
  const entry = live.get(batch);
  return entry !== undefined && entry.root === resolve(root) ? entry.run : undefined;
}

// ---------------------------------------------------------------- eligibility

/**
 * The check may run only when every group ended, every group either landed or never had a
 * worktree, and at least one landed. RUNNING and BLOCKED are not ended.
 */
export function allLanded(jobs: readonly JobRecord[]): boolean {
  if (jobs.length === 0) return false;
  let landed = 0;
  for (const job of jobs) {
    if (job.status === "RUNNING" || job.status === "BLOCKED") return false;
    if (job.landed) {
      landed += 1;
    } else if (job.worktree !== null) {
      return false;
    }
  }
  return landed > 0;
}

// ---------------------------------------------------------------- integration

export type FixRequest = { batch: BatchId; cmd: string; error: string[] };

/**
 * Start the one integration-fix job over the combined tree. Returns immediately with the
 * job id and a promise of its final record, so the caller can persist `fix` while it runs.
 */
export type FixRun = { job: JobId; done: Promise<JobRecord> };

export type Fixer = (request: FixRequest) => FixRun;

/** What `integrateLater` needs from the caller; a fixer is optional there. */
export type IntegrationContext = { progress?: Progress; fixer?: Fixer };

function fixTail(record: JobRecord): string[] {
  if (record.error !== undefined && record.error.length > 0) return [...record.error];
  return [record.reason ?? `fix ${record.job} ended ${record.status}`];
}

/**
 * Run the integration command once on the combined tree under the landing lock. A pass sets
 * `"pass"`; a failure starts one fix job (when a fixer exists) whose OK means `"pass"`, and
 * anything else is `"fail"` with the error tail. Any thrown error fails the check too.
 *
 * `started` is called once the record is marked running, so a waiter can observe the claim.
 */
export async function integrate(
  root: string,
  cmd: string,
  batchId: BatchId,
  state: BatchRecord,
  landed: readonly JobRecord[],
  save: () => void,
  fixer: Fixer | undefined,
  started: () => void,
): Promise<BatchRecord> {
  if (!allLanded(landed)) return state;
  state.integration = "running";
  delete state.integrationError;
  const fail = (lines: string[]): void => {
    state.integration = "fail";
    state.integrationError = lines;
  };

  try {
    save();
    started();
    const run = await withLock(root, async () => {
      const runs = await runVerify(root, [cmd], () => undefined);
      return runs[0];
    });
    if (run === undefined) {
      fail([`integration check: \`${cmd}\` did not run`]);
    } else if (run.ok) {
      state.integration = "pass";
      delete state.integrationError;
    } else {
      const tail = errorTail(run, root);
      if (fixer === undefined) {
        fail(tail);
      } else {
        const fix = fixer({ batch: batchId, cmd, error: tail });
        state.fix = fix.job;
        save();
        const record = await fix.done;
        if (record.status === "OK") {
          state.integration = "pass";
          delete state.integrationError;
        } else {
          fail(fixTail(record));
        }
      }
    }
  } catch (err) {
    fail([`integration check: ${err instanceof Error ? err.message : String(err)}`]);
  } finally {
    try {
      save();
    } catch {
      // The in-memory record still reflects the result.
    }
  }
  return state;
}

function batchBlock(root: string, state: BatchRecord): string {
  const jobs = state.jobs
    .map((id) => readRecord(root, id))
    .filter((record): record is JobRecord => record !== undefined);
  const fix = state.fix === undefined ? undefined : readRecord(root, state.fix);
  return renderBatch(state, jobs, fix);
}

/**
 * `land` claims the check when a later landing completes the batch: read the record, skip
 * when a live batch owns it or it was already claimed, claim under the lock (`pending` →
 * `running`), run the check and return the batch block. There is no engine here, so without
 * an injected fixer a failing check is recorded as `"fail"` with its error tail.
 */
export async function integrateLater(
  root: string,
  config: Config,
  batchId: BatchId,
  ctx: IntegrationContext = {},
): Promise<string | undefined> {
  const cmd = config.integration_cmd ?? config.test_cmd;
  if (cmd === undefined) return undefined;
  if (activeBatch(batchId) !== undefined) return undefined;

  const claimed = await withLock(root, () => {
    const state = readBatch(root, batchId);
    if (state === undefined || state.integration !== "pending") return undefined;
    state.integration = "running";
    saveBatch(root, state);
    return state;
  });
  if (claimed === undefined) return undefined;

  const jobs = claimed.jobs
    .map((id) => readRecord(root, id))
    .filter((record): record is JobRecord => record !== undefined);
  if (!allLanded(jobs)) {
    // The claim was premature: another group is still waiting to land.
    claimed.integration = "pending";
    delete claimed.integrationError;
    saveBatch(root, claimed);
    return undefined;
  }

  ctx.progress?.(0, `batch ${batchId}: integration check`);
  await integrate(
    root,
    cmd,
    batchId,
    claimed,
    jobs,
    () => saveBatch(root, claimed),
    ctx.fixer,
    () => undefined,
  );
  return batchBlock(root, claimed);
}
