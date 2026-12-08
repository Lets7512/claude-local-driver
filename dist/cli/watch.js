/**
 * `claude-local-driver watch [job…]`: a polling tail of the project's job logs.
 *
 * One line per finished worker tool and a verdict per job. A job that finished
 * before the watcher started is skipped, so an old log never replays as live work.
 * Polling (not `fs.watch`) because a worktree is removed under the watcher and the
 * filesystem events differ by platform.
 */
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, sep } from "node:path";
export const POLL_MS = 750;
const STATE = ".claude-local-driver";
export function watchState(root) {
    return { root, jobs: new Map() };
}
/** The first word of a job's result.txt, or undefined when it is missing or empty. */
function firstWord(file) {
    try {
        return readFileSync(file, "utf8").split(/\s+/)[0] || undefined;
    }
    catch {
        return undefined;
    }
}
function isFinal(word) {
    return word !== "RUNNING" && word !== "BLOCKED";
}
function readJson(file) {
    try {
        const value = JSON.parse(readFileSync(file, "utf8"));
        return typeof value === "object" && value !== null && !Array.isArray(value)
            ? value
            : undefined;
    }
    catch {
        return undefined;
    }
}
function jobDirectories(root) {
    const base = join(root, STATE, "jobs");
    try {
        return readdirSync(base)
            .filter((name) => /^j[0-9a-z]{4}$/.test(name))
            .filter((name) => {
            try {
                return lstatSync(join(base, name)).isDirectory();
            }
            catch {
                return false;
            }
        })
            .sort();
    }
    catch {
        return [];
    }
}
/** The display target of one tool event: a repository-relative path, or a short command. */
export function toolTarget(tool, input, worktree) {
    const field = (key) => {
        const value = input?.[key];
        return typeof value === "string" ? value : undefined;
    };
    if (tool === "bash")
        return (field("command") ?? "").split(/\r?\n/)[0]?.slice(0, 40) ?? "";
    const path = field("filePath") ?? field("path") ?? "";
    return worktree.length > 0 && path.startsWith(worktree + sep) ? path.slice(worktree.length + 1) : path;
}
/** One events.jsonl line as a display line, or undefined when it is not a finished tool. */
function toolLine(id, line, worktree) {
    if (line.length === 0)
        return undefined;
    let event;
    try {
        event = JSON.parse(line);
    }
    catch {
        return undefined;
    }
    if (event.type !== "tool")
        return undefined;
    if (event.status !== "completed" && event.status !== "error")
        return undefined;
    const tool = typeof event.tool === "string" ? event.tool : "";
    const target = toolTarget(tool, event.input, worktree);
    return `  ${id}  ${tool}${target.length > 0 ? ` ${target}` : ""}${event.status === "error" ? " ✗" : ""}`;
}
/** The `▶ id · steps 1 · model` line, from the job's request file when it is readable. */
function startLine(id, dir) {
    const request = readJson(join(dir, "request.json"));
    if (request === undefined)
        return `▶ ${id}`;
    const steps = request.steps === undefined ? "" : ` · steps ${String(request.steps)}`;
    const model = typeof request.requestedModel === "string" ? request.requestedModel.split("/").pop() : undefined;
    return `▶ ${id}${steps}${model ? ` · ${model}` : ""}`;
}
/** One poll over the job folders, returning the lines to print since the previous call. */
export function scan(state) {
    const lines = [];
    const base = join(state.root, STATE, "jobs");
    for (const id of jobDirectories(state.root)) {
        const dir = join(base, id);
        const resultFile = join(dir, "result.txt");
        const worktree = join(state.root, STATE, "worktrees", id);
        let job = state.jobs.get(id);
        if (job === undefined) {
            // A job that already finished before watch started is never shown; a live one was just created.
            const word = firstWord(resultFile);
            if (word !== undefined && isFinal(word)) {
                state.jobs.set(id, { offset: 0, started: true, verdict: true, skipped: true });
                continue;
            }
            job = { offset: 0, started: false, verdict: false, skipped: false };
            state.jobs.set(id, job);
        }
        if (job.skipped)
            continue;
        if (!job.started) {
            job.started = true;
            lines.push(startLine(id, dir));
        }
        const eventsFile = join(dir, "events.jsonl");
        const buffer = (() => {
            try {
                return readFileSync(eventsFile);
            }
            catch {
                return undefined;
            }
        })();
        if (buffer !== undefined && buffer.length > job.offset) {
            const text = buffer.subarray(job.offset).toString("utf8");
            const lastNewline = text.lastIndexOf("\n");
            if (lastNewline !== -1) {
                job.offset += Buffer.byteLength(text.slice(0, lastNewline + 1));
                for (const line of text.slice(0, lastNewline).split("\n")) {
                    const shown = toolLine(id, line, worktree);
                    if (shown !== undefined)
                        lines.push(shown);
                }
            }
        }
        if (!job.verdict) {
            const word = firstWord(resultFile);
            if (word !== undefined && isFinal(word)) {
                job.verdict = true;
                let result = "";
                try {
                    result = (readFileSync(resultFile, "utf8").split("\n")[0] ?? "").trimEnd();
                }
                catch {
                    result = "";
                }
                lines.push(`■ ${id} ${result}`);
            }
        }
    }
    return lines;
}
/**
 * `watch <job…>`: follow the given jobs' progress and results, and return once every
 * one is final. Used by Codex, which streams a running command's output live.
 */
export async function follow(root, ids, out = process.stdout, pollMs = POLL_MS) {
    const base = join(root, STATE, "jobs");
    const printed = new Map();
    const final = new Set();
    for (;;) {
        for (const id of ids) {
            if (final.has(id))
                continue;
            const dir = join(base, id);
            if (!exists(dir)) {
                out.write(`✗ no job ${id}\n`);
                final.add(id);
                continue;
            }
            const progressFile = join(dir, "progress.txt");
            let line = "";
            try {
                line = readFileSync(progressFile, "utf8").trim();
            }
            catch {
                line = "";
            }
            if (line.length > 0 && line !== printed.get(id)) {
                printed.set(id, line);
                out.write(`  ${id}  ${line}\n`);
            }
            const word = firstWord(join(dir, "result.txt"));
            if (word !== undefined && isFinal(word)) {
                final.add(id);
                let result = "";
                try {
                    result = readFileSync(join(dir, "result.txt"), "utf8").trim();
                }
                catch {
                    result = "";
                }
                out.write(`\n${result}\n`);
            }
        }
        if (ids.every((id) => final.has(id)))
            return 0;
        await new Promise((resolve) => {
            setTimeout(resolve, pollMs);
        });
    }
}
function exists(path) {
    try {
        lstatSync(path);
        return true;
    }
    catch {
        return false;
    }
}
/** `watch`: print each new line of the project's job logs until interrupted. */
export async function watch(root, out = process.stdout, pollMs = POLL_MS) {
    out.write(`watching ${join(root, STATE, "jobs")} (Ctrl-C to stop)\n`);
    const state = watchState(root);
    for (;;) {
        for (const line of scan(state))
            out.write(`${line}\n`);
        await new Promise((resolve) => {
            setTimeout(resolve, pollMs);
        });
    }
}
//# sourceMappingURL=watch.js.map