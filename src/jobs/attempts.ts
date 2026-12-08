/**
 * The verify/fix/escalation loop: one prompt then verify, up to two self-fixes in
 * the same session, then one escalation on a stronger model. Only the escalation
 * may name another model, and an environment failure stops the loop at once.
 */

import type { FinishedReport, JobStop, ModelRef, TurnResult, VerifyRun } from "../domain.js";
import { sameFailure } from "../verify/index.js";
import type { JobBudget } from "./budget.js";

export type AttemptKind = "initial" | "self-fix" | "escalation";

export type PromptOutcome = {
  result: TurnResult;
  stop?: JobStop;
  finish?: FinishedReport;
  errors?: string[];
};

export type VerifyAttempt = {
  runs: VerifyRun[];
  failed?: VerifyRun;
  /** Why the check could not run at all (missing runtime, killed by us). */
  env?: string;
  tail: string[];
};

export type AttemptDeps = {
  budget: JobBudget;
  /** The job's total turn cap (difficulty scaled). */
  turnCap: number;
  /** A fresh cap for the escalation attempt, `min(max_turns, 15)`. */
  escalationCap: number;
  initialPrompt: string;
  runPrompt: (kind: AttemptKind, prompt: string, capTurns: number, model?: ModelRef) => Promise<PromptOutcome>;
  verify: () => Promise<VerifyAttempt>;
  fixPrompt: (number: number, attempt: VerifyAttempt) => string;
  escalationPrompt: (attempt: VerifyAttempt) => string;
  /** Why the escalation is skipped; the runner owns consent and spend checks. */
  escalationSkip?: () => string | undefined;
  /** Whether the worktree has a diff; a turn-cap stop only escalates with one. */
  hasDiff: () => boolean;
  tried: string[];
  maxFixes?: number;
};

export type AttemptOutcome = {
  stop?: JobStop;
  finish?: FinishedReport;
  errors: string[];
  runs: VerifyRun[];
  failed?: VerifyRun;
  env?: string;
  passed: boolean;
  escalationRan: boolean;
  tail: string[];
};

const EMPTY_VERIFY: VerifyAttempt = { runs: [], tail: [] };

function outcome(
  state: {
    stop?: JobStop;
    finish?: FinishedReport;
    errors: string[];
    attempt: VerifyAttempt;
    escalationRan: boolean;
  },
): AttemptOutcome {
  return {
    ...(state.stop === undefined ? {} : { stop: state.stop }),
    ...(state.finish === undefined ? {} : { finish: state.finish }),
    errors: state.errors,
    runs: state.attempt.runs,
    ...(state.attempt.failed === undefined ? {} : { failed: state.attempt.failed }),
    ...(state.attempt.env === undefined ? {} : { env: state.attempt.env }),
    passed: state.attempt.failed === undefined && state.attempt.env === undefined,
    escalationRan: state.escalationRan,
    tail: state.attempt.tail,
  };
}

/** Push a `tried:` line once. */
function tried(lines: string[], line: string): void {
  if (!lines.includes(line)) lines.push(line);
}

/** A failure line for a fix attempt, distinguishing the same failure from a new one. */
function fixLine(number: number, previous: readonly string[], next: VerifyAttempt): string {
  if (next.env !== undefined) return `fix ${number}: environment: ${next.env}`;
  if (next.failed === undefined) return `fix ${number}: passed`;
  return sameFailure(previous, next.tail)
    ? `fix ${number}: same failure`
    : `fix ${number}: different failure`;
}

/**
 * A turn-cap stop escalates only when there is a diff and a failing check; the
 * escalation round gets its own cap of `min(maxTurns, 15)`.
 */
export function escFromTurnCap(hasDiff: boolean, failing: boolean, maxTurns: number): number | undefined {
  return hasDiff && failing ? Math.min(maxTurns, 15) : undefined;
}

/**
 * Run the prompts and checks. `runPrompt` executes one prompt with the absolute
 * turn cap given (caps count across attempts); `verify` runs the checks and
 * returns their compressed tail.
 */
export async function runAttempts(deps: AttemptDeps): Promise<AttemptOutcome> {
  const errors: string[] = [];
  let finish: FinishedReport | undefined;
  let stop: JobStop | undefined;
  let attempt: VerifyAttempt = EMPTY_VERIFY;

  const take = (step: PromptOutcome): void => {
    if (step.stop !== undefined) stop = step.stop;
    if (step.finish !== undefined) finish = step.finish;
    if (step.errors !== undefined) errors.push(...step.errors);
  };

  take(await deps.runPrompt("initial", deps.initialPrompt, deps.turnCap));
  attempt = await deps.verify();

  if (attempt.failed === undefined && attempt.env === undefined) {
    return outcome({ stop, finish, errors, attempt, escalationRan: false });
  }
  if (attempt.env !== undefined) {
    return outcome({ stop, finish, errors, attempt, escalationRan: false });
  }
  if (stop !== undefined && stop.cap !== "turns") {
    return outcome({ stop, finish, errors, attempt, escalationRan: false });
  }

  const maxFixes = deps.maxFixes ?? 2;
  let previous = attempt.tail;
  for (let number = 1; number <= maxFixes; number += 1) {
    if (stop !== undefined) break; // a turn cap or an earlier cap stops the fixes
    take(await deps.runPrompt("self-fix", deps.fixPrompt(number, attempt), deps.turnCap));
    attempt = await deps.verify();
    tried(deps.tried, fixLine(number, previous, attempt));
    if (attempt.failed === undefined && attempt.env === undefined) {
      return outcome({ stop, finish, errors, attempt, escalationRan: false });
    }
    if (attempt.env !== undefined) {
      return outcome({ stop, finish, errors, attempt, escalationRan: false });
    }
    previous = attempt.tail;
  }

  if (attempt.failed === undefined && attempt.env === undefined) {
    return outcome({ stop, finish, errors, attempt, escalationRan: false });
  }
  if (attempt.env !== undefined) {
    return outcome({ stop, finish, errors, attempt, escalationRan: false });
  }
  // A turn-cap stop only escalates when there is something to land.
  if (stop?.cap === "turns" && escFromTurnCap(deps.hasDiff(), true, deps.escalationCap) === undefined) {
    return outcome({ stop, finish, errors, attempt, escalationRan: false });
  }

  const skip = deps.escalationSkip?.();
  if (skip !== undefined) {
    tried(deps.tried, skip);
    return outcome({ stop, finish, errors, attempt, escalationRan: false });
  }

  const cap = deps.budget.turnsUsed() + deps.escalationCap;
  const escalated = await deps.runPrompt("escalation", deps.escalationPrompt(attempt), cap);
  take(escalated);
  const escalatedVerify = await deps.verify();
  const line =
    escalatedVerify.env !== undefined
      ? `esc: environment: ${escalatedVerify.env}`
      : escalatedVerify.failed === undefined
        ? "esc: passed"
        : sameFailure(attempt.tail, escalatedVerify.tail)
          ? "esc: same failure"
          : "esc: different failure";
  tried(deps.tried, line);
  return outcome({ stop, finish, errors, attempt: escalatedVerify, escalationRan: true });
}
