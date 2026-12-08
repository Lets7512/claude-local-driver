import { randomBytes } from "node:crypto";
import { linkSync, readFileSync, renameSync, unlinkSync, writeFileSync, } from "node:fs";
import { join } from "node:path";
import { DriverError } from "../domain.js";
import { ensureDir } from "../util/atomic.js";
import { isAlive } from "../util/platform.js";
const LOCK_NAME = "land.lock";
const WAIT_MS = 200;
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
function timeoutMs() {
    const raw = process.env.CLD_LOCK_TIMEOUT_MS;
    if (raw === undefined)
        return DEFAULT_TIMEOUT_MS;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? value : DEFAULT_TIMEOUT_MS;
}
function parseHolder(text) {
    let value;
    try {
        value = JSON.parse(text);
    }
    catch {
        return undefined;
    }
    if (typeof value !== "object" || value === null)
        return undefined;
    if (!("pid" in value) || !("at" in value) || !("token" in value))
        return undefined;
    const { pid, at, token } = value;
    if (typeof pid !== "number" || typeof token !== "string")
        return undefined;
    return { pid, at: typeof at === "number" ? at : 0, token };
}
/** Whether the holder's pid is alive; pid 0 (and an unreadable lock) counts as stale. */
function isStale(holder) {
    if (holder === undefined)
        return true;
    if (!Number.isInteger(holder.pid) || holder.pid <= 0)
        return true;
    return !isAlive(holder.pid);
}
/**
 * Move a stale lock aside, then confirm the file we moved is still the one we
 * observed. If another process replaced the lock in between, put it back.
 */
function breakStale(lockPath, stateDir, observed) {
    const moved = join(stateDir, `.${LOCK_NAME}.stale.${process.pid}.${randomBytes(4).toString("hex")}`);
    try {
        renameSync(lockPath, moved);
    }
    catch (err) {
        const code = err.code;
        if (code === "ENOENT")
            return;
        throw err;
    }
    let content;
    try {
        content = readFileSync(moved, "utf8");
    }
    catch {
        content = undefined;
    }
    if (content !== observed) {
        // We raced a fresh holder: restore it when the lock is free again.
        try {
            linkSync(moved, lockPath);
        }
        catch {
            // Someone else owns the lock now; dropping the moved copy is enough.
        }
    }
    try {
        unlinkSync(moved);
    }
    catch {
        // Already gone.
    }
}
/** Remove the lock only when it still carries our token. */
function release(lockPath, token) {
    let text;
    try {
        text = readFileSync(lockPath, "utf8");
    }
    catch {
        return;
    }
    const holder = parseHolder(text);
    if (holder?.token !== token)
        return;
    try {
        unlinkSync(lockPath);
    }
    catch {
        // Another process already broke it.
    }
}
/**
 * Serialise work across processes with `.claude-local-driver/land.lock`. The lock file is
 * written whole to a unique temp file and hard-linked into place, so a reader
 * never sees half a lock. A dead or pid-0 holder is broken; the token's owner
 * is the only process that removes it. Waits up to 10 minutes by default
 * (`CLD_LOCK_TIMEOUT_MS` overrides it).
 */
export async function withLock(root, fn) {
    const stateDir = join(root, ".claude-local-driver");
    ensureDir(stateDir);
    const lockPath = join(stateDir, LOCK_NAME);
    const deadline = Date.now() + timeoutMs();
    const token = `${process.pid}-${Date.now().toString(36)}-${randomBytes(6).toString("hex")}`;
    for (;;) {
        const temp = join(stateDir, `.${LOCK_NAME}.${token}.tmp`);
        writeFileSync(temp, JSON.stringify({ pid: process.pid, at: Date.now(), token }));
        let acquired = false;
        try {
            linkSync(temp, lockPath);
            acquired = true;
        }
        catch (err) {
            const code = err.code;
            if (code !== "EEXIST" && code !== "EPERM") {
                try {
                    unlinkSync(temp);
                }
                catch {
                    // Best effort.
                }
                throw err;
            }
        }
        finally {
            try {
                unlinkSync(temp);
            }
            catch {
                // Already gone.
            }
        }
        if (acquired) {
            try {
                return await fn();
            }
            finally {
                release(lockPath, token);
            }
        }
        let observed;
        try {
            observed = readFileSync(lockPath, "utf8");
        }
        catch (err) {
            if (err.code === "ENOENT")
                continue;
            throw err;
        }
        const holder = parseHolder(observed);
        if (isStale(holder)) {
            breakStale(lockPath, stateDir, observed);
            continue;
        }
        if (Date.now() >= deadline) {
            throw new DriverError("LOCK_TIMEOUT", `Another process is landing changes (pid ${holder?.pid ?? "unknown"}). Waited ${Math.round(timeoutMs() / 1000)}s for .claude-local-driver/land.lock. Retry when it finishes.`, { root, pid: holder?.pid ?? null });
        }
        await new Promise((resolve) => {
            setTimeout(resolve, WAIT_MS);
        });
    }
}
//# sourceMappingURL=lock.js.map