import type { Clock, DisposableTimer, Logger } from "../domain.js";

/** Real clock: `Date.now()` plus timers that can be cancelled and unref'd. */
export class SystemClock implements Clock {
  now(): number {
    return Date.now();
  }

  setTimeout(fn: () => void, ms: number): DisposableTimer {
    const timer = setTimeout(fn, ms);
    timer.unref();
    return {
      cancel: () => clearTimeout(timer),
      unref: () => timer.unref(),
    };
  }
}

/** Resolve after `ms`, or as soon as `signal` aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted === true) return Promise.resolve();
  return new Promise<void>((resolvePromise) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolvePromise();
    };
    const timer = setTimeout(finish, Math.max(0, ms));
    signal?.addEventListener("abort", finish, { once: true });
  });
}

type Level = "debug" | "info" | "warn" | "error";

/**
 * One JSON object per line. Fields that cannot be serialised are dropped so
 * logging can never break the caller.
 */
export function createLogger(stream: Pick<NodeJS.WriteStream, "write"> = process.stderr): Logger {
  const write = (level: Level, message: string, fields?: Record<string, unknown>): void => {
    let line: string;
    try {
      line = `${JSON.stringify({ level, time: new Date().toISOString(), message, ...fields })}\n`;
    } catch {
      line = `${JSON.stringify({ level, time: new Date().toISOString(), message })}\n`;
    }
    try {
      stream.write(line);
    } catch {
      // A closed or broken log stream must not abort the job.
    }
  };

  return {
    debug: (message, fields) => write("debug", message, fields),
    info: (message, fields) => write("info", message, fields),
    warn: (message, fields) => write("warn", message, fields),
    error: (message, fields) => write("error", message, fields),
  };
}
