/** Real clock: `Date.now()` plus timers that can be cancelled and unref'd. */
export class SystemClock {
    now() {
        return Date.now();
    }
    setTimeout(fn, ms) {
        const timer = setTimeout(fn, ms);
        timer.unref();
        return {
            cancel: () => clearTimeout(timer),
            unref: () => timer.unref(),
        };
    }
}
/** Resolve after `ms`, or as soon as `signal` aborts. */
export function sleep(ms, signal) {
    if (signal?.aborted === true)
        return Promise.resolve();
    return new Promise((resolvePromise) => {
        const finish = () => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", finish);
            resolvePromise();
        };
        const timer = setTimeout(finish, Math.max(0, ms));
        signal?.addEventListener("abort", finish, { once: true });
    });
}
/**
 * One JSON object per line. Fields that cannot be serialised are dropped so
 * logging can never break the caller.
 */
export function createLogger(stream = process.stderr) {
    const write = (level, message, fields) => {
        let line;
        try {
            line = `${JSON.stringify({ level, time: new Date().toISOString(), message, ...fields })}\n`;
        }
        catch {
            line = `${JSON.stringify({ level, time: new Date().toISOString(), message })}\n`;
        }
        try {
            stream.write(line);
        }
        catch {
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
//# sourceMappingURL=log.js.map