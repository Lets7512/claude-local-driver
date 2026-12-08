/**
 * One job's budget: turns, working milliseconds and dollars, with a single
 * working clock that pauses while the job is blocked or parked.
 */
import { SystemClock } from "../util/log.js";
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
    stopReason;
    limits;
    clock;
    onStop;
    timer;
    runningSince = null;
    fired = false;
    constructor(a, b, onStop) {
        const clockFirst = typeof a.now === "function";
        this.limits = (clockFirst ? b : a);
        this.clock = ((clockFirst ? a : b) ?? new SystemClock());
        this.onStop = onStop;
    }
    /** Begin counting working time. Idempotent while already running. */
    startClock(clock = this.clock) {
        if (this.runningSince !== null)
            return;
        this.clock = clock;
        this.runningSince = clock.now();
        this.arm();
    }
    /** Stop counting; every call is safe. */
    pause(clock = this.clock) {
        if (this.runningSince === null)
            return;
        this.workingMs += Math.max(0, clock.now() - this.runningSince);
        this.runningSince = null;
        this.clearTimer();
    }
    /** Continue after a pause, with the remaining minute budget. */
    resume(clock = this.clock) {
        if (this.runningSince !== null || this.stopped)
            return;
        this.clock = clock;
        this.runningSince = clock.now();
        this.arm();
    }
    /** Account one assistant round; the turn cap fires when it is reached. */
    chargeTurn(count = 1) {
        this.turns += Math.max(0, count);
        if (this.turns >= this.limits.maxTurns) {
            this.stop({ cap: "turns", reason: `turn cap reached (${this.limits.maxTurns} turns)` });
        }
    }
    /** Account spend; the cost cap fires when it is reached. */
    chargeCost(usd) {
        if (!Number.isFinite(usd) || usd <= 0)
            return;
        this.cost += usd;
        if (this.cost >= this.limits.maxCostUsd) {
            this.stop({
                cap: "cost",
                reason: `cost cap reached ($${this.cost.toFixed(3)} of $${this.limits.maxCostUsd.toFixed(2)})`,
            });
        }
    }
    turnsUsed() {
        return this.turns;
    }
    /** Working milliseconds left before the minute cap; 0 when already past it. */
    remainingMs(clock = this.clock) {
        const total = this.limits.maxMinutes * MINUTE_MS;
        const elapsed = this.workingMs + (this.runningSince === null ? 0 : Math.max(0, clock.now() - this.runningSince));
        return Math.max(0, total - elapsed);
    }
    get stopped() {
        return this.stopReason !== undefined;
    }
    /** Record a stop cap once, notify the owner, and stop the timer. */
    stop(reason) {
        if (this.fired)
            return;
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
    cancel(reason = "job cancelled") {
        this.stop({ cap: "cancel", reason });
    }
    arm() {
        this.clearTimer();
        if (this.runningSince === null || this.fired)
            return;
        const left = this.remainingMs();
        this.timer = this.clock.setTimeout(() => {
            this.timer = undefined;
            this.stop({ cap: "minutes", reason: `time cap reached (${this.limits.maxMinutes} minutes)` });
        }, left);
        this.timer.unref?.();
    }
    clearTimer() {
        if (this.timer === undefined)
            return;
        this.timer.cancel();
        this.timer = undefined;
    }
}
//# sourceMappingURL=budget.js.map