/**
 * Job runner barrel: the lifecycle, budget, attempts, records, reproduction,
 * questions, delegation and the `jobs`/`land`/`reply` tools.
 */

export { JobBudget, type BudgetLimits } from "./budget.js";
export {
  escFromTurnCap,
  runAttempts,
  type AttemptDeps,
  type AttemptKind,
  type AttemptOutcome,
  type PromptOutcome,
  type VerifyAttempt,
} from "./attempts.js";
export {
  TEST_FILE,
  RecordWriter,
  blockTokensApprox,
  finalizeRecord,
  isLiveJob,
  markLive,
  newJobDir,
  readRecord,
  records,
  unmarkLive,
  type JobDir,
} from "./record.js";
export { checkRepro, type ReproResult, type ReproVerdict } from "./repro.js";
export {
  InteractionGate,
  blockedJobs,
  notWaitingReason,
  parseAnswers,
  permissionChoice,
  type AskResult,
  type InteractionOptions,
} from "./questions.js";
export {
  blockedFor,
  delegate,
  jobsTool,
  landJobs,
  recoverJobs,
  replyTool,
  runGroup,
  type JobToolContext,
  type JobsInput,
  type LandInput,
  type ReplyInput,
} from "./runner.js";
export type {
  BatchRun,
  DelegateContext,
  DelegateResult,
  GroupRun,
  JobHandle,
  JobInput,
  SharedContext,
} from "./contract.js";
