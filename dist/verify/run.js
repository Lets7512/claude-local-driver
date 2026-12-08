import { spawn } from "node:child_process";
import { gitBash, killProcessGroup } from "../util/platform.js";
/** Appended to the output of a run this process stopped, so it is not mistaken for a broken environment. */
export const STOPPED_MARKER = "claude-local-driver: verify stopped";
const BACKSTOP_MS = 5 * 60_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const KILL_GRACE_MS = 1_000;
const livePids = new Set();
let exitHookInstalled = false;
function trackPid(pid) {
    if (pid === undefined)
        return;
    livePids.add(pid);
    if (exitHookInstalled)
        return;
    exitHookInstalled = true;
    process.on("exit", () => {
        for (const live of livePids)
            killProcessGroup(live, "SIGKILL");
    });
}
function appendBuffer(state, chunk) {
    if (chunk.length === 0)
        return;
    state.chunks.push(chunk);
    state.bytes += chunk.length;
    while (state.bytes > MAX_OUTPUT_BYTES && state.chunks.length > 0) {
        const excess = state.bytes - MAX_OUTPUT_BYTES;
        const head = state.chunks[0];
        if (head === undefined)
            break;
        if (head.length <= excess) {
            state.chunks.shift();
            state.bytes -= head.length;
        }
        else {
            state.chunks[0] = head.subarray(excess);
            state.bytes -= excess;
        }
    }
}
function runOne(cwd, cmd, signal) {
    return new Promise((resolve) => {
        const started = Date.now();
        const buffers = { chunks: [], bytes: 0 };
        let child;
        let settled = false;
        let stopped = false;
        let timedOut = false;
        let backstop;
        let killTimer;
        const finish = (code, sig) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(backstop);
            clearTimeout(killTimer);
            if (signal !== undefined)
                signal.removeEventListener("abort", onAbort);
            if (stopped || timedOut)
                appendBuffer(buffers, Buffer.from(`\n${STOPPED_MARKER}\n`));
            // The shell may be gone while a background child still holds the group.
            if (child?.pid !== undefined) {
                livePids.delete(child.pid);
                killProcessGroup(child.pid, "SIGKILL");
            }
            resolve({
                cmd,
                ok: !stopped && !timedOut && code === 0,
                ms: Date.now() - started,
                output: Buffer.concat(buffers.chunks).toString("utf8"),
                code,
                signal: sig,
            });
        };
        const stop = (reason) => {
            if (settled)
                return;
            if (reason === "abort") {
                if (stopped)
                    return;
                stopped = true;
            }
            else {
                if (timedOut)
                    return;
                timedOut = true;
            }
            const pid = child?.pid;
            if (pid === undefined)
                return;
            killProcessGroup(pid, "SIGTERM");
            killTimer = setTimeout(() => killProcessGroup(pid, "SIGKILL"), KILL_GRACE_MS);
            killTimer.unref?.();
        };
        const onAbort = () => stop("abort");
        const env = { ...process.env, CI: "1", FORCE_COLOR: "0" };
        const base = {
            cwd,
            env,
            stdio: ["ignore", "pipe", "pipe"],
            detached: process.platform !== "win32",
            windowsHide: true,
        };
        let spawned;
        try {
            const windowsBash = process.platform === "win32" ? gitBash() : undefined;
            if (windowsBash === undefined) {
                spawned = spawn(cmd, { ...base, shell: true });
            }
            else {
                spawned = spawn(windowsBash, ["-c", cmd], base);
            }
        }
        catch (err) {
            appendBuffer(buffers, Buffer.from(`${err.message}\n`));
            finish(null, null);
            return;
        }
        child = spawned;
        spawned.stdout?.on("data", (chunk) => appendBuffer(buffers, chunk));
        spawned.stderr?.on("data", (chunk) => appendBuffer(buffers, chunk));
        spawned.on("error", (err) => {
            appendBuffer(buffers, Buffer.from(`${err.message}\n`));
            finish(null, null);
        });
        spawned.on("close", (code, sig) => finish(code, sig));
        trackPid(spawned.pid);
        backstop = setTimeout(() => stop("timeout"), BACKSTOP_MS);
        if (signal !== undefined) {
            if (signal.aborted)
                stop("abort");
            else
                signal.addEventListener("abort", onAbort, { once: true });
        }
    });
}
/**
 * Run the checks in order in `cwd`, stopping at the first failure or abort.
 * `onStart` is called before each command so the caller can show progress.
 */
export async function runVerify(cwd, cmds, onStart, signal) {
    const runs = [];
    for (const cmd of cmds) {
        if (signal?.aborted)
            break;
        onStart(cmd);
        const run = await runOne(cwd, cmd, signal);
        runs.push(run);
        if (!run.ok)
            break;
    }
    return runs;
}
//# sourceMappingURL=run.js.map