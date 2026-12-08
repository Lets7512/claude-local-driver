import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync, } from "node:fs";
import { randomBytes } from "node:crypto";
/** Create a directory (and parents) if it does not exist. */
export function ensureDir(dir) {
    mkdirSync(dir, { recursive: true });
}
/**
 * Write `text` to `path` such that a reader sees either the old contents or the
 * whole new contents, never a partial write.
 */
export function writeTextAtomic(path, text) {
    const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    const fd = openSync(tmp, "w");
    try {
        writeSync(fd, text);
        fsyncSync(fd);
    }
    finally {
        closeSync(fd);
    }
    try {
        renameSync(tmp, path);
    }
    catch (err) {
        try {
            unlinkSync(tmp);
        }
        catch {
            // The temporary file is already gone.
        }
        throw err;
    }
}
/** Atomic JSON write: two-space indent plus a trailing newline. */
export function writeJsonAtomic(path, value) {
    writeTextAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}
/**
 * Read JSON, returning `undefined` for a missing, empty or malformed file.
 * Never throws.
 */
export function readJsonFile(path) {
    let text;
    try {
        text = readFileSync(path, "utf8");
    }
    catch {
        return undefined;
    }
    if (text.trim().length === 0)
        return undefined;
    try {
        return JSON.parse(text);
    }
    catch {
        return undefined;
    }
}
/** Read UTF-8 text, or `undefined` when the file cannot be read. */
export function readTextFile(path) {
    try {
        return readFileSync(path, "utf8");
    }
    catch {
        return undefined;
    }
}
//# sourceMappingURL=atomic.js.map