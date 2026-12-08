import { spawnSync } from "node:child_process";
import { accessSync, constants, readdirSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
/**
 * Whether a process exists. A process owned by another user answers `EPERM`
 * instead of `ESRCH`, which still means it is alive.
 */
export function isAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0)
        return false;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (err) {
        return err.code === "EPERM";
    }
}
/**
 * Kill a process and, on POSIX, its whole process group. Never throws.
 */
export function killProcessGroup(pid, signal = "SIGTERM") {
    if (pid === undefined || !Number.isInteger(pid) || pid <= 0)
        return;
    if (process.platform === "win32") {
        try {
            spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
        }
        catch {
            // taskkill missing or already gone: nothing else to do.
        }
        return;
    }
    try {
        process.kill(-pid, signal);
    }
    catch {
        try {
            process.kill(pid, signal);
        }
        catch {
            // Already dead, or not ours.
        }
    }
}
function isExecutableFile(file, windows) {
    try {
        if (!statSync(file).isFile())
            return false;
        if (!windows)
            accessSync(file, constants.X_OK);
        return true;
    }
    catch {
        return false;
    }
}
/**
 * Resolve a command name against `PATH`. Windows lookup is case-insensitive and
 * falls back to `PATHEXT` for extensionless names.
 */
export function which(name, platform = process.platform, env = process.env) {
    if (name.length === 0)
        return undefined;
    const windows = platform === "win32";
    if (isAbsolute(name) || name.includes("/") || (windows && name.includes("\\"))) {
        return isExecutableFile(name, windows) ? name : undefined;
    }
    const pathValue = env.PATH ?? env.Path ?? "";
    const dirs = pathValue.split(windows ? ";" : ":").filter((dir) => dir.length > 0);
    const hasExtension = name.includes(".");
    const extensions = windows && !hasExtension
        ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter((ext) => ext.length > 0)
        : [];
    const candidates = [name, ...extensions.map((ext) => `${name}${ext}`)];
    const wanted = new Set(candidates.map((candidate) => candidate.toLowerCase()));
    for (const dir of dirs) {
        if (windows) {
            let entries;
            try {
                entries = readdirSync(dir);
            }
            catch {
                continue;
            }
            for (const entry of entries) {
                if (!wanted.has(entry.toLowerCase()))
                    continue;
                const full = join(dir, entry);
                if (isExecutableFile(full, windows))
                    return full;
            }
            continue;
        }
        for (const candidate of candidates) {
            const full = join(dir, candidate);
            if (isExecutableFile(full, windows))
                return full;
        }
    }
    return undefined;
}
/**
 * Locate a real bash for shell commands. On Windows a bare `bash` is never
 * accepted (it may be the WSL shim, whose paths do not exist for native tools);
 * only an explicit Git for Windows `bash.exe` is returned.
 */
export function gitBash(platform = process.platform, env = process.env) {
    if (platform !== "win32")
        return which("bash", platform, env);
    const candidates = [];
    const explicit = env.CLAUDE_CODE_GIT_BASH_PATH;
    if (explicit !== undefined && explicit.length > 0)
        candidates.push(explicit);
    const git = which("git", platform, env);
    const roots = [];
    if (git !== undefined)
        roots.push(resolve(dirname(git), ".."));
    if (env.ProgramFiles !== undefined)
        roots.push(join(env.ProgramFiles, "Git"));
    if (env["ProgramFiles(x86)"] !== undefined)
        roots.push(join(env["ProgramFiles(x86)"], "Git"));
    if (env.LOCALAPPDATA !== undefined)
        roots.push(join(env.LOCALAPPDATA, "Programs", "Git"));
    for (const root of roots)
        candidates.push(join(root, "bin", "bash.exe"));
    for (const candidate of candidates) {
        if (isExecutableFile(candidate, true))
            return candidate;
    }
    return undefined;
}
/** Rewrite OS path separators to `/`. */
export function normalisePath(p) {
    return p.replace(/\\/g, "/");
}
//# sourceMappingURL=platform.js.map