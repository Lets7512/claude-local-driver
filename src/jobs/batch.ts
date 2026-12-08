/**
 * The batch scheduler: every plan group becomes a job immediately, work is bounded by
 * `max_parallel` slots, overlapping groups and `needs:` order the starts, landings happen
 * in step order, and one integration check closes the batch.
 */

import { existsSync } from "node:fs";
import { BATCH_ID_RE, type BatchId, type BatchRecord, type Group, type IdSource, type JobRecord, type Progress } from "../domain.js";
import { needsOf, overlap } from "../plan/index.js";
import { renderBatch } from "../report/index.js";
import type { BatchRun, GroupRun, JobHandle, SharedContext } from "./contract.js";
import {
  activeBatch,
  allLanded,
  batchPath,
  integrate,
  registerBatch,
  saveBatch,
  unregisterBatch,
  type Fixer,
} from "./integration.js";
import { readRecord } from "./record.js";
import { runGroup as runGroupImpl } from "./runner.js";

export { activeBatch, activeBatchFor } from "./integration.js";

/** The job-runner seam; tests inject a scripted fake instead of running real jobs. */
export type RunGroupFn = (shared: SharedContext & GroupRun) => JobHandle;

export type BatchDeps = { runGroup?: RunGroupFn; fixer?: Fixer };

// ---------------------------------------------------------------- scheduling helpers

/** Worker slots: acquire in FIFO order, release hands the slot to the oldest waiter. */
class Slots {
  private free: number;
  private readonly queue: (() => void)[] = [];

  constructor(count: number) {
    this.free = Math.max(0, count);
  }

  acquire(): Promise<void> {
    if (this.free > 0) {
      this.free -= 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => this.queue.push(resolve));
  }

  release(): void {
    const next = this.queue.shift();
    if (next === undefined) {
      this.free += 1;
    } else {
      next();
    }
  }
}

function uniqueBatchId(root: string, ids: IdSource): BatchId {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const id = ids.next("b");
    if (!BATCH_ID_RE.test(id)) continue;
    if (activeBatch(id) !== undefined) continue;
    if (existsSync(batchPath(root, id))) continue;
    return id;
  }
  throw new Error("cannot allocate a unique batch id");
}

/** One note per overlapping earlier/current pair, naming the shared path. */
function serialisationNotes(groups: readonly Group[]): string[] {
  const notes: string[] = [];
  for (let current = 1; current < groups.length; current += 1) {
    for (let earlier = 0; earlier < current; earlier += 1) {
      const path = overlap(groups[earlier] as Group, groups[current] as Group);
      if (path === undefined) continue;
      const note = `steps ${(groups[earlier] as Group).label},${(groups[current] as Group).label} serialized (${path})`;
      if (!notes.includes(note)) notes.push(note);
    }
  }
  return notes;
}

const ended = (record: JobRecord): boolean => record.status !== "RUNNING" && record.status !== "BLOCKED";

const needsSatisfied = (record: JobRecord): boolean => record.status === "OK" && record.landed;

// ---------------------------------------------------------------- runBatch

export function runBatch(groups: Group[], shared: SharedContext, deps: BatchDeps = {}): BatchRun {
  const root = shared.root;
  const batch = uniqueBatchId(root, shared.ids);
  const runGroup: RunGroupFn = deps.runGroup ?? ((state) => runGroupImpl(state));
  const slots = new Slots(shared.config.limits.max_parallel);
  const groupSteps = new Map<string, number>();
  groups.forEach((group, index) => group.steps.forEach((step) => groupSteps.set(step.id, index)));

  const earlierOverlap = (current: number): number[] => {
    const found: number[] = [];
    for (let earlier = 0; earlier < current; earlier += 1) {
      if (overlap(groups[earlier] as Group, groups[current] as Group) !== undefined) found.push(earlier);
    }
    return found;
  };
  const needsGroups = (current: number): number[] => {
    const found: number[] = [];
    for (const step of needsOf(groups[current] as Group)) {
      const owner = groupSteps.get(step);
      if (owner !== undefined && owner < current && !found.includes(owner)) found.push(owner);
    }
    return found;
  };

  const state: BatchRecord = {
    format: "claude-local-driver/1",
    batch,
    groups: groups.map((group) => group.label),
    notes: serialisationNotes(groups),
    integration: (shared.config.integration_cmd ?? shared.config.test_cmd) === undefined ? "none" : "pending",
    jobs: [],
  };
  const save = (): void => saveBatch(root, state);

  // Watchers that make `look` wake on settlements and on transitions between "moving" and
  // "parked behind a BLOCKED job". A revision counter, so no wakeup is ever lost.
  let revision = 0;
  let settleRevision = 0;
  let waiters: (() => void)[] = [];
  const bump = (settled: boolean): void => {
    revision += 1;
    if (settled) settleRevision += 1;
    const pending = waiters;
    waiters = [];
    for (const done of pending) done();
  };
  const waitRevision = (seen: number): Promise<void> => {
    if (revision !== seen) return Promise.resolve();
    return new Promise<void>((resolve) => waiters.push(resolve));
  };

  const listeners = new Set<Progress>();
  const forward: Progress = (turns, message) => {
    for (const listener of [...listeners]) {
      try {
        listener(turns, message);
      } catch {
        // A broken observer never fails the batch.
      }
    }
    try {
      shared.progress(turns, message);
    } catch {
      // A broken host sink never fails the batch.
    }
  };

  const count = groups.length;
  const held: boolean[] = Array.from({ length: count }, () => false);
  const parked: boolean[] = Array.from({ length: count }, () => false);
  const waitingOverlap: boolean[] = Array.from({ length: count }, () => false);
  const waitingNeeds: boolean[] = Array.from({ length: count }, () => false);
  const waitingSlot: boolean[] = Array.from({ length: count }, () => false);
  const releaseSlot = (index: number): void => {
    if (held[index] !== true) return;
    held[index] = false;
    slots.release();
    bump(false);
  };

  const handles: JobHandle[] = [];
  for (let index = 0; index < count; index += 1) {
    const start = new Promise<string | undefined>((resolve) => {
      const gate = async (): Promise<string | undefined> => {
        const overlaps = earlierOverlap(index);
        if (overlaps.length > 0) {
          waitingOverlap[index] = true;
          bump(false);
          try {
            await Promise.all(overlaps.map((earlier) => (handles[earlier] as JobHandle).done));
          } finally {
            waitingOverlap[index] = false;
            bump(false);
          }
        }
        for (const needed of needsGroups(index)) {
          waitingNeeds[index] = true;
          bump(false);
          try {
            await (handles[needed] as JobHandle).done;
          } finally {
            waitingNeeds[index] = false;
            bump(false);
          }
          const record = (handles[needed] as JobHandle).record();
          if (!needsSatisfied(record)) {
            return `needs ${(groups[needed] as Group).label}: ${record.status}${record.reason === undefined ? "" : ` - ${record.reason}`}`;
          }
        }
        waitingSlot[index] = true;
        bump(false);
        await slots.acquire();
        waitingSlot[index] = false;
        held[index] = true;
        return undefined;
      };
      void gate().then(resolve, (err: unknown) => {
        resolve(`start gate: ${err instanceof Error ? err.message : String(err)}`);
      });
    });

    const beforeLand = async (): Promise<void> => {
      releaseSlot(index);
      parked[index] = true;
      bump(false);
      for (let earlier = 0; earlier < index; earlier += 1) {
        await (handles[earlier] as JobHandle).done;
      }
    };

    const beforeRedo = async (): Promise<void> => {
      parked[index] = false;
      bump(false);
      waitingSlot[index] = true;
      bump(false);
      await slots.acquire();
      waitingSlot[index] = false;
      held[index] = true;
    };

    const handle = runGroup({
      ...shared,
      progress: forward,
      group: groups[index] as Group,
      batch,
      start,
      beforeLand,
      beforeRedo,
    });
    handles.push(handle);

    void handle.done.then(() => {
      parked[index] = false;
      releaseSlot(index);
      bump(true);
    });
    void (async () => {
      while (handle.record().status === "RUNNING") {
        await handle.settles();
        bump(true);
      }
    })();
  }

  state.jobs = handles.map((handle) => handle.job);
  save();

  let fixRecord: JobRecord | undefined;
  const fixer: Fixer = deps.fixer ?? ((request) => {
    const group: Group = { label: "integration", steps: [] };
    const handle = runGroup({
      ...shared,
      progress: forward,
      group,
      batch: request.batch,
      fix: { cmd: request.cmd, error: request.error },
    });
    fixRecord = handle.record();
    return { job: handle.job, done: handle.done.then(() => handle.record()) };
  });

  const render = (): string => {
    const jobs = handles.map((handle) => handle.record());
    const fix = fixRecord ?? (state.fix === undefined ? undefined : readRecord(root, state.fix));
    return renderBatch(state, jobs, fix);
  };

  const all = (async (): Promise<JobRecord[]> => {
    try {
      await Promise.all(handles.map((handle) => handle.done));
      const jobs = handles.map((handle) => handle.record());
      const cmd = shared.config.integration_cmd ?? shared.config.test_cmd;
      if (cmd !== undefined && state.integration === "pending" && allLanded(jobs)) {
        try {
          await integrate(root, cmd, batch, state, jobs, save, fixer, () => bump(true));
        } catch (err) {
          state.integration = "fail";
          state.integrationError = [`integration check: ${err instanceof Error ? err.message : String(err)}`];
          try {
            save();
          } catch {
            // The in-memory record still reflects the failure.
          }
        }
      }
      return jobs;
    } finally {
      bump(true);
      unregisterBatch(batch);
    }
  })();

  /** Every live job is BLOCKED, or waiting on a blocked one with no way to move by itself. */
  const stalled = (): boolean => {
    let live = 0;
    let blocked = 0;
    for (let index = 0; index < count; index += 1) {
      if (ended((handles[index] as JobHandle).record())) continue;
      live += 1;
      if ((handles[index] as JobHandle).record().status === "BLOCKED") {
        blocked += 1;
        continue;
      }
      if (!(parked[index] || waitingOverlap[index] || waitingNeeds[index] || waitingSlot[index])) return false;
    }
    return live > 0 && blocked > 0;
  };

  const look = async (once: boolean, progress: Progress): Promise<string> => {
    if (!once) return render();
    listeners.add(progress);
    const settleAtStart = settleRevision;
    try {
      for (;;) {
        const seen = revision;
        if (handles.every((handle) => ended(handle.record()))) {
          await all.catch(() => undefined);
          return render();
        }
        if (handles.some((handle) => handle.record().status === "BLOCKED")) return render();
        if (stalled()) return render();
        if (settleRevision !== settleAtStart) return render();
        await waitRevision(seen);
      }
    } finally {
      listeners.delete(progress);
    }
  };

  const run: BatchRun = { all, look, render, forward };
  registerBatch(root, batch, run);
  return run;
}
