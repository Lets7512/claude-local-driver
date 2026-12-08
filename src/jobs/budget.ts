/**
 * One job's budget: turns, working milliseconds and dollars, with a single
 * working clock that pauses while the job is blocked or parked.
 */

import type { Clock, DisposableTimer, JobStop } from "../domain.js";
import { SystemClock } from "../util/log.js";

export type BudgetLimits = {
  maxTurns: number;
  maxMinutes: number;
  maxCostUsd: number;
};

const MINUTE_MS = 60_000;

/**
 * The job's caps. `startClock` starts the working clock, `pause` accumulates and
 * `resume` re-arms one timer for the remaining minutes. A stop is recorded once;
 * later charges and stops are ignored.
 */
export class JobBudget {
  turns = 0;
  workingMs = 0;
  cost = 0;
  stopReason?: JobStop;

  private readonly limits: BudgetLimits;
  private clock: Clock;
  private readonly onStop?: (stop: JobStop) => void;
  private timer?: DisposableTimer;
  private runningSince: number | null = null;
  private fired = false;

  constructor(limits: BudgetLimits, clock?: Clock, onStop?: (stop: JobStop) => void);
  constructor(clock: Clock, limits: BudgetLimits, onStop?: (stop: JobStop) => void);
  constructor(a: BudgetLimits | Clock, b?: BudgetLimits | Clock, onStop?: (stop: JobStop) => void) {
    const clockFirst = typeof (a as Clock).now === "function";
    this.limits = (clockFirst ? b : a) as BudgetLimits;
    this.clock = ((clockFirst ? a : b) ?? new SystemClock()) as Clock;
    this.onStop = onStop;
  }

  /** Begin counting working time. Idempotent while already running. */
  startClock(clock: Clock = this.clock): void {
    if (this.runningSince !== null) return;
    this.clock = clock;
    this.runningSince = clock.now();
    this.arm();
  }

  /** Stop counting; every call is safe. */
  pause(clock: Clock = this.clock): void {
    if (this.runningSince === null) return;
    this.workingMs += Math.max(0, clock.now() - this.runningSince);
    this.runningSince = null;
    this.clearTimer();
  }

  /** Continue after a pause, with the remaining minute budget. */
  resume(clock: Clock = this.clock): void {
    if (this.runningSince !== null || this.stopped) return;
    this.clock = clock;
    this.runningSince = clock.now();
    this.arm();
  }

  /** Account one assistant round; the turn cap fires when it is reached. */
  chargeTurn(count = 1): void {
    this.turns += Math.max(0, count);
    if (this.turns >= this.limits.maxTurns) {
      this.stop({ cap: "turns", reason: `turn cap reached (${this.limits.maxTurns} turns)` });
    }
  }

  /** Account spend; the cost cap fires when it is reached. */
  chargeCost(usd: number): void {
    if (!Number.isFinite(usd) || usd <= 0) return;
    this.cost += usd;
    if (this.cost >= this.limits.maxCostUsd) {
      this.stop({
        cap: "cost",
        reason: `cost cap reached ($${this.cost.toFixed(3)} of $${this.limits.maxCostUsd.toFixed(2)})`,
      });
    }
  }

  turnsUsed(): number {
    return this.turns;
  }

  /** Working milliseconds left before the minute cap; 0 when already past it. */
  remainingMs(clock: Clock = this.clock): number {
    const total = this.limits.maxMinutes * MINUTE_MS;
    const elapsed =
      this.workingMs + (this.runningSince === null ? 0 : Math.max(0, clock.now() - this.runningSince));
    return Math.max(0, total - elapsed);
  }

  get stopped(): boolean {
    return this.stopReason !== undefined;
  }

  /** Record a stop cap once, notify the owner, and stop the timer. */
  stop(reason: JobStop): void {
    if (this.fired) return;
    this.fired = true;
    this.stopReason = reason;
    this.clearTimer();
    if (this.runningSince !== null) {
      this.workingMs += Math.max(0, this.clock.now() - this.runningSince);
      this.runningSince = null;
    }
    this.onStop?.(reason);
  }

  /** The stop a caller asked for (cancel), never overriding an existing one. */
  cancel(reason = "job cancelled"): void {
    this.stop({ cap: "cancel", reason });
  }

  private arm(): void {
    this.clearTimer();
    if (this.runningSince === null || this.fired) return;
    const left = this.remainingMs();
    this.timer = this.clock.setTimeout(() => {
      this.timer = undefined;
      this.stop({ cap: "minutes", reason: `time cap reached (${this.limits.maxMinutes} minutes)` });
    }, left);
    this.timer.unref?.();
  }

  private clearTimer(): void {
    if (this.timer === undefined) return;
    this.timer.cancel();
    this.timer = undefined;
  }
}
