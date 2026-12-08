/**
 * Shared domain vocabulary. No I/O, no process access: every module and every test
 * speaks these types, so the transport (MCP, CLI) never leaks into the core.
 */

// ---------------------------------------------------------------- identity

export const ID_PREFIXES = ["j", "b", "r", "q"] as const;
export type IdPrefix = (typeof ID_PREFIXES)[number];
/** `j` + four base36 characters, e.g. `j7f3a`; the shape is validated before an id becomes a path. */
export type JobId = string;
export type BatchId = string;
export type ResearchId = string;

export const JOB_ID_RE = /^j[0-9a-z]{4}$/;
export const BATCH_ID_RE = /^b[0-9a-z]{4}$/;
export const RESEARCH_ID_RE = /^r[0-9a-z]{4}$/;

// ---------------------------------------------------------------- providers and models

export const PROVIDER_IDS = [
  "opencode-go",
  "openrouter",
  "deepseek",
  "ollama",
  "commandcode",
  "opencode",
  "local",
] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

export type Provider = {
  provider: ProviderId;
  via: "login" | "config";
};

/** A model exactly as the engine's session takes it. */
export type ModelRef = {
  providerID: string;
  id: string;
  /** Engine-specific request options; never a secret. */
  options?: Record<string, unknown>;
  /** An effort/thinking variant, e.g. "high". */
  variant?: string;
};

export const DIFFICULTIES = ["easy", "medium", "hard"] as const;
export type Difficulty = (typeof DIFFICULTIES)[number];

/** The allowlisted models one job may run, after this repository's consent filtered them. */
export type Route = {
  implement: ModelRef;
  fallbacks: ModelRef[];
  escalation?: ModelRef;
  research?: ModelRef;
  researchFallbacks: ModelRef[];
  medium?: ModelRef;
  hard?: ModelRef;
};

export type ModelsConfig = {
  implement?: string;
  medium?: string;
  hard?: string;
  research?: string;
  escalation?: string;
  fallback?: string[];
  variants?: Record<string, string>;
};

/** A provider limit (usage window, free tier, rate limit) reported by the engine. */
export type ProviderLimit = {
  model: string;
  reason?: string;
  message: string;
  /** Epoch milliseconds of the provider's next reset/retry. */
  next: number;
};

/** One role's model chain inside one job. */
export type Chain = {
  first: ModelRef;
  current: ModelRef;
  rest: ModelRef[];
  limits: ProviderLimit[];
  used: string[];
};

// ---------------------------------------------------------------- configuration

export type HardTasks = "delegate" | "self" | "sonnet";
export type TakeOver = "ask" | "sonnet" | "self";
export type OnBlockedCommand = "ask" | "deny";

export type Limits = {
  max_turns: number;
  max_minutes: number;
  max_cost_usd: number;
  max_parallel: number;
  max_blocked_minutes: number;
  repro_by_turns: number;
  takeover_calls: number;
};

export type Retention = {
  unlanded_worktree_days: number;
  job_log_days: number;
};

export type Config = {
  test_cmd?: string;
  integration_cmd?: string;
  link_dirs: string[];
  allow_commands: string[];
  limits: Limits;
  retention: Retention;
  models: ModelsConfig;
  preset?: "cheapest" | "balanced" | "strongest";
  escalation_skip_at: number;
  guard_lines: number;
  hard_tasks: HardTasks;
  takeover: TakeOver;
  on_blocked_command: OnBlockedCommand;
};

export type LocalServer = {
  base_url: string;
  model: string;
  api_key_file?: string;
  api_key_env?: string;
  context?: number;
  output?: number;
  price?: { input: number; output: number };
};

export type OllamaConfig = {
  endpoint: "local" | "cloud";
  model?: string;
  base_url: string;
  api_key_env?: string;
  context?: number;
  output?: number;
  price?: { input: number; output: number };
};

// ---------------------------------------------------------------- consent

export type ConsentMode = "all" | "zdr-only" | "models";

export type Consent = {
  mode: ConsentMode;
  provider: ProviderId;
  models?: string[];
  /** The route names the block showed, for providers whose upstream is chosen per request. */
  route?: string[];
  approvedAt: string;
};

// ---------------------------------------------------------------- plan

export type PlanStep = {
  id: string;
  title: string;
  fields: Record<string, string>;
  /** The step's source text, heading included. */
  text: string;
};

export type Plan = {
  title: string;
  context: string;
  steps: PlanStep[];
};

/** One job's worth of plan steps, run in order in one session. */
export type Group = {
  label: string;
  steps: PlanStep[];
};

// ---------------------------------------------------------------- worker / engine

export type Question = { text: string; options: string[] };

export type PermissionAnswer = "once" | "always" | "reject";

export type PermissionRequest = {
  permission: string;
  command: string;
  title: string;
  why: string;
  prefix: string;
  /** Whether "always allow" may be offered (false for programs that can write or execute). */
  canAlwaysAllow: boolean;
};

export type PermissionRule = {
  permission: string;
  pattern: string;
  action: "allow" | "deny" | "ask";
};

export type Rejection = {
  kind: "denied" | "asked";
  permission: string;
  what: string;
};

export type Usage = {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
};

export type Totals = {
  sessionID: string;
  /** Assistant rounds that carried at least one tool call. */
  turns: number;
  calls: number;
  usage: Usage;
  rejections: Rejection[];
  /** Cost per `provider/model`, for the user-wide ledger. */
  spend: Record<string, number>;
};

/** What the worker reports through its finish tool (or fenced fallback block). */
export type FinishedReport = {
  summary: string;
  risks: string[];
  review: string[];
  missing: string[];
  repro?: string;
  disagree?: string;
};

export type TurnResult = {
  finish?: FinishedReport;
  text: string;
  error?: string;
  limit?: ProviderLimit;
  httpStatus?: number;
  /** The prompt was cut by the job, not by a failure (escalation hand-over). */
  interrupted?: boolean;
};

/** A typed engine event. The engine adapter maps its transport into this vocabulary. */
export type EngineEvent =
  | { type: "tool"; turn: number; tool: string; input: Record<string, unknown>; status: "running" | "completed" | "error"; error?: string }
  | { type: "text"; messageID: string; text: string }
  | { type: "usage"; usage: Usage; turns: number }
  | { type: "limit"; limit: ProviderLimit }
  | { type: "error"; message: string; httpStatus?: number }
  | { type: "idle" }
  | { type: "raw"; payload: unknown };

// ---------------------------------------------------------------- verification

export type VerifyRun = {
  cmd: string;
  ok: boolean;
  ms: number;
  output: string;
  code: number | null;
  signal: string | null;
};

// ---------------------------------------------------------------- records

export const JOB_STATUSES = [
  "RUNNING",
  "OK",
  "PARTIAL",
  "FAIL",
  "BLOCKED",
  "CONFLICT",
  "CANCELLED",
  "TIMEOUT",
  "BUDGET",
  "PROVIDER",
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export type Changed = {
  status: string;
  path: string;
  add: number;
  del: number;
};

export type ReviewRange = { path: string; start: number; end: number };

/** The job record. This is both the renderer input and the on-disk `result.json`. */
export type JobRecord = {
  format: "claude-local-driver/1";
  job: JobId;
  batch: BatchId | null;
  kind: "implement" | "fix";
  status: JobStatus;
  landed: boolean;
  plan: string;
  steps: string;
  provider: ProviderId;
  pid: number;
  models: {
    requested: string;
    final: string;
    escalated: boolean;
    fallbacks: string[];
  };
  difficulty?: Difficulty;
  billing?: "zen";
  baseline: { head: string | null; stash: string | null; tree: string | null };
  worktree: string | null;
  cleanupError?: string;
  sessionID: string | null;
  tests?: "pass" | "fail" | "none";
  error?: string[];
  check?: "env";
  tried: string[];
  found?: string;
  summary: string;
  changed: Changed[];
  risks: string[];
  test?: string;
  review: ReviewRange[];
  missing: string[];
  reason?: string;
  conflict?: string[];
  verify: { cmd: string; ok: boolean; ms: number }[];
  selfFix: number;
  redo: number;
  repro?: "fail→pass" | "unverified" | "none";
  question?: { text: string; options: string[]; answer?: string | null } | null;
  questions?: { text: string; options: string[]; answer?: string | null }[];
  permission?: PermissionBlock | null;
  autoRejected: Rejection[];
  usage: { turns: number; calls?: number; costUsd: number };
  timing: { startedAt: Date; endedAt: Date | null; ms: number; blockedAt?: Date };
};

export type PermissionBlock = {
  title: string;
  command: string;
  why: string;
  prefix: string;
  canAlwaysAllow?: boolean;
  answer?: string | null;
};

export type BatchIntegration = "pass" | "fail" | "pending" | "running" | "none";

export type BatchRecord = {
  format: "claude-local-driver/1";
  batch: BatchId;
  groups: string[];
  notes: string[];
  integration: BatchIntegration;
  integrationError?: string[];
  jobs: JobId[];
  fix?: JobId;
};

export type ResearchStatus = "ANSWER" | "UNSURE" | "FAIL" | "BUDGET";

export type ResearchRecord = {
  format: "claude-local-driver/1";
  job: ResearchId;
  status: ResearchStatus;
  partial?: boolean;
  filesRead: number;
  usage: { turns: number; calls?: number; costUsd: number };
  models?: { requested: string; final: string };
  answer: string;
  refs: ReviewRange[];
  repro?: string;
  deadEnds?: string;
  confidence?: "high" | "medium" | "low";
  reason?: string;
  cleanupError?: string;
  worktree?: string;
  unlanded: ResearchId[];
};

export type ConsentRecord = { repo: string; send: string; retention: string; approve: string };

// ---------------------------------------------------------------- job lifecycle types

/** Why a job stopped before finishing. */
export type StopCap = "turns" | "minutes" | "cost" | "cancel" | "provider" | "down";

export type JobStop = { cap: StopCap; reason: string };

/** The lifecycle phase, explicit so invalid transitions are a type error rather than a boolean soup. */
export type JobPhase =
  | { name: "queued" }
  | { name: "preparing" }
  | { name: "working"; attempt: "initial" | "self-fix" | "escalation" | "redo" }
  | { name: "verifying" }
  | { name: "blocked"; since: Date }
  | { name: "parked" }
  | { name: "landing" }
  | { name: "done"; status: JobStatus };

/** What the `delegate` tool takes after the transport trimmed strings. */
export type DelegateRequest = {
  task?: string;
  files?: string;
  done_when?: string;
  plan?: string;
  steps?: string;
  note?: string;
  brief?: string;
  source?: string;
  difficulty?: Difficulty;
  model?: string;
  wait?: boolean;
  root?: string;
};

/** What the job layer needs from whoever started it. */
export type JobServices = {
  root: string;
  config: Config;
  provider: Provider;
  engine: Engine;
  route: Route;
  clock: Clock;
  ids: IdSource;
  logger: Logger;
  progress: Progress;
  /** Aborted when the host session goes away. */
  signal?: AbortSignal;
};

export type Progress = (turns: number, message: string) => void;

export type Logger = {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
};

// ---------------------------------------------------------------- ports

export interface Clock {
  now(): number;
  /** A timer that can be cancelled; unref'd in the real implementation. */
  setTimeout(fn: () => void, ms: number): DisposableTimer;
}

export type DisposableTimer = { cancel(): void; unref?(): void };

export interface IdSource {
  next(prefix: IdPrefix): string;
  /** Random hex, for lock tokens and temp names. */
  token(bytes?: number): string;
}

export interface EngineSession {
  readonly id: string;
  prompt(
    prompt: string,
    opts?: { model?: ModelRef; interrupt?: AbortSignal; afterStop?: boolean },
  ): Promise<TurnResult>;
  /** Fork the session (same history, new id); false when the engine cannot. */
  rotate(): Promise<boolean>;
  totals(): Totals;
}

export type SessionOptions = {
  directory: string;
  model: ModelRef;
  agent: "worker" | "research";
  rules: PermissionRule[];
  step?: { label: string; title: string };
  onEvent?: (event: EngineEvent) => void;
  askQuestions?: (questions: Question[]) => Promise<string[]>;
  askPermission?: (request: PermissionRequest) => Promise<PermissionAnswer>;
  signal?: AbortSignal;
};

export interface Engine {
  start(options: SessionOptions): Promise<EngineSession>;
  /** Dispose engine state that holds `directory` open (best effort). */
  release(directory: string): Promise<void>;
  /** Pin the engine against config changes for a job's lifetime; returns the release. */
  hold(): () => void;
}

// ---------------------------------------------------------------- errors

export const ERROR_CODES = [
  "NOT_A_REPOSITORY",
  "CONFIG_INVALID",
  "NO_PROVIDER",
  "NO_CONSENT",
  "NO_COMMITS",
  "OPERATION_IN_PROGRESS",
  "PLAN_INVALID",
  "PATH_OUTSIDE_REPO",
  "JOB_NOT_FOUND",
  "JOB_LIVE",
  "JOB_FINISHED",
  "LAND_CONFLICT",
  "LOCK_TIMEOUT",
  "ENGINE_UNAVAILABLE",
  "USAGE",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export class DriverError extends Error {
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "DriverError";
    this.code = code;
    this.details = details;
  }
}

export const isDriverError = (err: unknown): err is DriverError => {
  if (err instanceof DriverError) return true;
  if (typeof err !== "object" || err === null || !("name" in err)) return false;
  return err.name === "DriverError";
};
