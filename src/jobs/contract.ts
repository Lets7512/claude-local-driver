/**
 * Internal seam between the job runner (unit 12) and the batch scheduler (unit 13).
 * Frozen: both units code against this file; neither edits it.
 */
import type {
  BatchId,
  Config,
  DelegateRequest,
  Difficulty,
  Engine,
  Group,
  IdSource,
  JobId,
  JobRecord,
  Logger,
  Plan,
  Progress,
  Provider,
  Route,
  Clock,
} from "../domain.js";

/** What one job exposes to whoever started it and to the batch scheduler. */
export type JobHandle = {
  job: JobId;
  /** First block a caller should see: BLOCKED, or the final block when it settles without blocking. */
  outcome: Promise<string>;
  /** Resolves at the final block. */
  done: Promise<string>;
  record: () => JobRecord;
  /** Resolves at the job's next settlement (BLOCKED or final); a new promise after each settlement. */
  settles: () => Promise<void>;
};

/** The normalized input every job in one delegation shares. */
export type JobInput = {
  plan: string;
  steps: string;
  note?: string;
  wait?: boolean;
  brief?: string;
  source?: string;
  difficulty?: Difficulty;
  model?: string;
};

/** One group's run: what a job needs beyond the whole delegation. */
export type GroupRun = {
  group: Group;
  batch: BatchId | null;
  /** Resolves before work starts; a returned reason fails the job without starting it. */
  start?: Promise<string | undefined>;
  /** Awaited once the job is ready to land, before the land lock. */
  beforeLand?: () => Promise<unknown>;
  /** Awaited before a redo's worker runs (re-acquires a worker slot). */
  beforeRedo?: () => Promise<unknown>;
  /** An integration-fix job: verify only this command, report it as kind "fix". */
  fix?: { cmd: string; error: string[] };
};

/** Everything one delegation shares across its groups. */
export type SharedContext = {
  root: string;
  input: JobInput;
  plan: Plan;
  config: Config;
  route: Route;
  engine: Engine;
  provider: Provider;
  clock: Clock;
  ids: IdSource;
  logger: Logger;
  progress: Progress;
  /** Aborted when the host session ends. */
  signal?: AbortSignal;
};

/** What `runBatch` returns. */
export type BatchRun = {
  all: Promise<JobRecord[]>;
  /** The whole batch block at the next settlement, or at once when it cannot progress without a reply. */
  look: (once: boolean, progress: Progress) => Promise<string>;
  render: () => string;
  /** Progress sink the jobs and a later reply forward into while someone is looking. */
  forward: Progress;
};

/** The delegate context: what the transport supplies before the job layer resolves consent and models. */
export type DelegateContext = {
  provider: Provider;
  /** Boot or reuse the engine for an allowlisted route. */
  engineFor: (route: Route) => Promise<Engine>;
  clock: Clock;
  ids: IdSource;
  logger: Logger;
  progress: Progress;
  signal?: AbortSignal;
};

export type DelegateResult =
  | { ok: true; block: string; records: JobRecord[] }
  | { ok: false; block: string };

export type { DelegateRequest };
