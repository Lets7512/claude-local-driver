import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  BatchRecord,
  Config,
  Engine,
  Group,
  IdPrefix,
  IdSource,
  JobRecord,
  JobStatus,
  Logger,
  Progress,
} from "../src/domain.js";
import type { JobHandle, SharedContext } from "../src/jobs/contract.js";
import { runBatch, type RunGroupFn } from "../src/jobs/batch.js";
import {
  allLanded,
  integrate,
  integrateLater,
  readBatch,
  saveBatch,
  type FixRequest,
  type Fixer,
} from "../src/jobs/integration.js";
import { renderJob } from "../src/report/index.js";
import { writeJsonAtomic } from "../src/util/atomic.js";
import { SystemClock } from "../src/util/log.js";

// ---------------------------------------------------------------- fixtures

class TestIds implements IdSource {
  private jobs = 0;
  private batches = 0;

  next(prefix: IdPrefix): string {
    if (prefix === "b") {
      this.batches += 1;
      return `b${String(this.batches).padStart(4, "0")}`;
    }
    this.jobs += 1;
    return `${prefix}${String(this.jobs).padStart(4, "0")}`;
  }

  token(): string {
    return "test-token";
  }
}

function config(maxParallel: number, integrationCommand?: string): Config {
  return {
    link_dirs: [],
    allow_commands: [],
    limits: {
      max_turns: 25,
      max_minutes: 20,
      max_cost_usd: 0.5,
      max_parallel: maxParallel,
      max_blocked_minutes: 60,
      repro_by_turns: 3,
      takeover_calls: 2,
    },
    retention: { unlanded_worktree_days: 7, job_log_days: 30 },
    models: {},
    escalation_skip_at: 2,
    guard_lines: 40,
    hard_tasks: "delegate",
    takeover: "ask",
    on_blocked_command: "ask",
    ...(integrationCommand === undefined ? {} : { integration_cmd: integrationCommand }),
  };
}

function sharedContext(root: string, cfg: Config): SharedContext {
  const engine: Engine = {
    start: async () => {
      throw new Error("the batch tests never start a real engine");
    },
    release: async () => undefined,
    hold: () => () => undefined,
  };
  const logger: Logger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
  return {
    root,
    input: { plan: "batch", steps: "" },
    plan: { title: "batch", context: "", steps: [] },
    config: cfg,
    route: { implement: { providerID: "p", id: "m" }, fallbacks: [], researchFallbacks: [] },
    engine,
    provider: { provider: "opencode", via: "login" },
    clock: new SystemClock(),
    ids: new TestIds(),
    logger,
    progress: () => undefined,
  };
}

function group(id: string, fields: Record<string, string> = {}): Group {
  return { label: id, steps: [{ id, title: `step ${id}`, text: `## ${id}\n`, fields }] };
}

function record(job: string, batch: string | null): JobRecord {
  return {
    format: "claude-local-driver/1",
    job,
    batch,
    kind: "implement",
    status: "RUNNING",
    landed: false,
    plan: "batch",
    steps: "1",
    provider: "opencode",
    pid: process.pid,
    models: { requested: "m", final: "m", escalated: false, fallbacks: [] },
    baseline: { head: null, stash: null, tree: null },
    worktree: `.claude-local-driver/worktrees/${job}`,
    sessionID: null,
    tried: [],
    summary: "working",
    changed: [],
    risks: [],
    review: [],
    missing: [],
    verify: [],
    selfFix: 0,
    redo: 0,
    autoRejected: [],
    usage: { turns: 0, costUsd: 0 },
    timing: { startedAt: new Date(), endedAt: null, ms: 0 },
  };
}

function landed(job: string, over: Partial<JobRecord> = {}): JobRecord {
  return {
    ...record(job, "b0001"),
    status: "OK",
    landed: true,
    worktree: null,
    ...over,
  };
}

// ---------------------------------------------------------------- fake runner

type FakeJob = {
  job: string;
  handle: JobHandle;
  record: JobRecord;
  readonly started: boolean;
  /** Resolves when the start gate lets this job work. */
  readonly whenStarted: Promise<void>;
  /** Resolves when the batch's settlement watcher registers on this job. */
  readonly whenWatched: Promise<void>;
  /** Resolves when `finish` was called and it is about to wait to land. */
  readonly whenFinishing: Promise<void>;
  block(): void;
  finish(status?: JobStatus): Promise<void>;
};

type Harness = {
  runGroup: RunGroupFn;
  jobs: FakeJob[];
  landOrder: string[];
  readonly maxActive: number;
};

function harness(): Harness {
  const jobs: FakeJob[] = [];
  const landOrder: string[] = [];
  let count = 0;
  let active = 0;
  let maxActive = 0;

  const runGroup: RunGroupFn = (shared) => {
    count += 1;
    const job = `j${String(count).padStart(4, "0")}`;
    const value = record(job, shared.batch);
    let startedHere = false;
    let didStart = false;
    let finished = false;
    let watchSignalled = false;
    let startResolve!: () => void;
    const whenStarted = new Promise<void>((resolve) => {
      startResolve = resolve;
    });
    let watchResolve!: () => void;
    const whenWatched = new Promise<void>((resolve) => {
      watchResolve = resolve;
    });
    let finishingResolve!: () => void;
    const whenFinishing = new Promise<void>((resolve) => {
      finishingResolve = resolve;
    });
    let doneResolve!: () => void;
    const done = new Promise<void>((resolve) => {
      doneResolve = resolve;
    });
    let settleWaiters: (() => void)[] = [];
    const fireSettle = (): void => {
      const pending = settleWaiters;
      settleWaiters = [];
      for (const resolve of pending) resolve();
    };

    const block = (): void => {
      value.status = "BLOCKED";
      fireSettle();
    };

    const finish = async (status: JobStatus = "OK"): Promise<void> => {
      if (finished) return;
      finished = true;
      finishingResolve();
      if (startedHere) {
        startedHere = false;
        active -= 1;
      }
      if (status === "OK") {
        await shared.beforeLand?.();
        value.landed = true;
        value.worktree = null;
        landOrder.push(job);
      }
      value.status = status;
      fireSettle();
      doneResolve();
    };

    const settles = (): Promise<void> => {
      if (!watchSignalled) {
        watchSignalled = true;
        watchResolve();
      }
      return value.status === "RUNNING"
        ? new Promise<void>((resolve) => settleWaiters.push(resolve))
        : Promise.resolve();
    };

    const blockPromise = done.then(() => renderJob(value));
    const handle: JobHandle = {
      job,
      outcome: blockPromise,
      done: blockPromise,
      record: () => value,
      settles,
    };
    const fake: FakeJob = {
      job,
      handle,
      record: value,
      get started() {
        return didStart;
      },
      whenStarted,
      whenWatched,
      whenFinishing,
      block,
      finish,
    };
    jobs.push(fake);

    void (async () => {
      const reason = await shared.start;
      if (reason !== undefined) {
        value.status = "FAIL";
        value.reason = reason;
        fireSettle();
        doneResolve();
        return;
      }
      startedHere = true;
      didStart = true;
      active += 1;
      if (active > maxActive) maxActive = active;
      startResolve();
    })();

    return handle;
  };

  return {
    runGroup,
    jobs,
    landOrder,
    get maxActive() {
      return maxActive;
    },
  };
}

const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "cld-batch-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------- scheduling

describe("runBatch scheduling", () => {
  it("never starts more than max_parallel workers", async () => {
    const root = tempRoot();
    const fake = harness();
    const batch = runBatch([group("1"), group("2"), group("3")], sharedContext(root, config(2)), {
      runGroup: fake.runGroup,
    });

    await Promise.all([fake.jobs[0]?.whenStarted, fake.jobs[1]?.whenStarted]);
    expect(fake.jobs.filter((job) => job.started)).toHaveLength(2);
    expect(fake.jobs[2]?.started).toBe(false);
    expect(fake.maxActive).toBe(2);

    await fake.jobs[0]?.finish();
    await fake.jobs[2]?.whenStarted;
    expect(fake.jobs.filter((job) => job.started)).toHaveLength(3);
    expect(fake.maxActive).toBe(2);

    await fake.jobs[1]?.finish();
    await fake.jobs[2]?.finish();
    await batch.all;
  });

  it("serialises overlapping groups and records the note", async () => {
    const root = tempRoot();
    const fake = harness();
    const batch = runBatch(
      [group("1", { files: "src/a.ts" }), group("2", { files: "src/a.ts" })],
      sharedContext(root, config(3)),
      { runGroup: fake.runGroup },
    );

    await fake.jobs[0]?.whenStarted;
    expect(fake.jobs[1]?.started).toBe(false);

    await fake.jobs[0]?.finish();
    await fake.jobs[1]?.whenStarted;

    const saved = readBatch(root, "b0001");
    expect(saved?.notes).toEqual(["steps 1,2 serialized (src/a.ts)"]);

    await fake.jobs[1]?.finish();
    await batch.all;
  });

  it("fails a needed group before it starts when its dependency is not OK", async () => {
    const root = tempRoot();
    const fake = harness();
    const batch = runBatch([group("1"), group("2", { needs: "1" })], sharedContext(root, config(3)), {
      runGroup: fake.runGroup,
    });

    await fake.jobs[0]?.whenStarted;
    await fake.jobs[0]?.finish("FAIL");
    await fake.jobs[1]?.handle.done;

    expect(fake.jobs[1]?.started).toBe(false);
    expect(fake.jobs[1]?.record.status).toBe("FAIL");
    expect(fake.jobs[1]?.record.reason).toContain("needs 1");
    await batch.all;
  });

  it("lands in step order even when a later group finishes first", async () => {
    const root = tempRoot();
    const fake = harness();
    const batch = runBatch([group("1"), group("2")], sharedContext(root, config(3)), {
      runGroup: fake.runGroup,
    });

    await Promise.all([fake.jobs[0]?.whenStarted, fake.jobs[1]?.whenStarted]);
    const laterLanding = fake.jobs[1]?.finish();
    await fake.jobs[1]?.whenFinishing;
    expect(fake.landOrder).toEqual([]);

    await fake.jobs[0]?.finish();
    await laterLanding;
    expect(fake.landOrder).toEqual(["j0001", "j0002"]);
    await batch.all;
  });

  it("returns the block at BLOCKED without waiting for the rest", async () => {
    const root = tempRoot();
    const fake = harness();
    const batch = runBatch([group("1"), group("2")], sharedContext(root, config(3)), {
      runGroup: fake.runGroup,
    });

    await Promise.all([
      fake.jobs[0]?.whenWatched,
      fake.jobs[1]?.whenWatched,
      fake.jobs[0]?.whenStarted,
      fake.jobs[1]?.whenStarted,
    ]);
    const looking = batch.look(true, () => undefined);
    fake.jobs[0]?.block();

    const text = await looking;
    expect(text).toContain("BLOCKED=1");
    expect(text).toContain("RUNNING=1");

    await fake.jobs[0]?.finish();
    await fake.jobs[1]?.finish();
    await batch.all;
  });

  it("runs the integration check when every ended group landed", async () => {
    const root = tempRoot();
    const fake = harness();
    const batch = runBatch([group("1"), group("2")], sharedContext(root, config(3, "true")), {
      runGroup: fake.runGroup,
    });

    await Promise.all([fake.jobs[0]?.whenStarted, fake.jobs[1]?.whenStarted]);
    await fake.jobs[0]?.finish();
    await fake.jobs[1]?.finish();
    const jobs = await batch.all;

    expect(jobs).toHaveLength(2);
    expect(readBatch(root, "b0001")?.integration).toBe("pass");
  });
});

// ---------------------------------------------------------------- eligibility

describe("allLanded", () => {
  it("requires an ended, fully landed batch with at least one landing", () => {
    expect(allLanded([])).toBe(false);
    expect(allLanded([landed("j0001"), landed("j0002")])).toBe(true);
    expect(allLanded([landed("j0001"), record("j0002", "b0001")])).toBe(false);
    expect(allLanded([landed("j0001"), { ...record("j0002", "b0001"), status: "BLOCKED" }])).toBe(false);
    expect(allLanded([landed("j0001"), { ...record("j0002", "b0001"), status: "FAIL", worktree: null }])).toBe(true);
    expect(allLanded([landed("j0001"), { ...record("j0002", "b0001"), status: "FAIL" }])).toBe(false);
    expect(
      allLanded([{ ...record("j0001", "b0001"), status: "FAIL", worktree: null }, { ...record("j0002", "b0001"), status: "FAIL", worktree: null }]),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------- integration

function pendingBatch(): BatchRecord {
  return {
    format: "claude-local-driver/1",
    batch: "b0001",
    groups: ["1", "2"],
    notes: [],
    integration: "pending",
    jobs: ["j0001", "j0002"],
  };
}

describe("integrate", () => {
  it("passes when the combined command passes", async () => {
    const root = tempRoot();
    const state = pendingBatch();
    const jobs = [landed("j0001"), landed("j0002")];

    await integrate(root, "true", "b0001", state, jobs, () => saveBatch(root, state), undefined, () => undefined);

    expect(state.integration).toBe("pass");
    expect(state.integrationError).toBeUndefined();
    expect(readBatch(root, "b0001")?.integration).toBe("pass");
  });

  it("starts one fix job whose OK passes the check", async () => {
    const root = tempRoot();
    const state = pendingBatch();
    const jobs = [landed("j0001"), landed("j0002")];
    let request: FixRequest | undefined;
    const fixer: Fixer = (fix) => {
      request = fix;
      return { job: "j0003", done: Promise.resolve(landed("j0003")) };
    };

    await integrate(root, "false", "b0001", state, jobs, () => saveBatch(root, state), fixer, () => undefined);

    expect(request?.batch).toBe("b0001");
    expect(request?.error.length ?? 0).toBeGreaterThan(0);
    expect(state.fix).toBe("j0003");
    expect(state.integration).toBe("pass");
  });

  it("fails with the fix job's error when its fix fails", async () => {
    const root = tempRoot();
    const state = pendingBatch();
    const jobs = [landed("j0001"), landed("j0002")];
    const fixer: Fixer = () => ({
      job: "j0003",
      done: Promise.resolve(landed("j0003", { status: "FAIL", landed: false, worktree: "x", error: ["boom"] })),
    });

    await integrate(root, "false", "b0001", state, jobs, () => saveBatch(root, state), fixer, () => undefined);

    expect(state.integration).toBe("fail");
    expect(state.integrationError).toEqual(["boom"]);
    expect(readBatch(root, "b0001")?.integration).toBe("fail");
  });

  it("fails the check when the fixer throws", async () => {
    const root = tempRoot();
    const state = pendingBatch();
    const jobs = [landed("j0001"), landed("j0002")];
    const fixer: Fixer = () => {
      throw new Error("kaboom");
    };

    await integrate(root, "false", "b0001", state, jobs, () => saveBatch(root, state), fixer, () => undefined);

    expect(state.integration).toBe("fail");
    expect(state.integrationError).toEqual(["integration check: kaboom"]);
  });

  it("leaves a batch that is not fully landed alone", async () => {
    const root = tempRoot();
    const state = pendingBatch();
    const jobs = [landed("j0001"), record("j0002", "b0001")];

    await integrate(root, "true", "b0001", state, jobs, () => saveBatch(root, state), undefined, () => undefined);

    expect(state.integration).toBe("pending");
  });
});

describe("integrateLater", () => {
  it("claims a pending batch once and returns its block", async () => {
    const root = tempRoot();
    const state = pendingBatch();
    saveBatch(root, state);
    for (const job of [landed("j0001"), landed("j0002")]) {
      const dir = join(root, ".claude-local-driver", "jobs", job.job);
      mkdirSync(dir, { recursive: true });
      writeJsonAtomic(join(dir, "result.json"), job);
    }
    const progress: Progress = () => undefined;

    const block = await integrateLater(root, config(3, "true"), "b0001", { progress });
    expect(block).toContain("integration=pass");

    expect(await integrateLater(root, config(3, "true"), "b0001", { progress })).toBeUndefined();
    expect(readBatch(root, "b0001")?.integration).toBe("pass");
  });

  it("does nothing when no integration command is configured", async () => {
    const root = tempRoot();
    saveBatch(root, pendingBatch());

    expect(await integrateLater(root, config(3), "b0001")).toBeUndefined();
  });
});
