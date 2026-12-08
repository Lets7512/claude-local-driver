import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ensureDir } from "../util/atomic.js";
import { gitResult } from "./git.js";
import { withLock } from "./lock.js";
/**
 * Attempt to apply a job's patch to the checkout. The merge runs against a
 * throwaway index, so the user's index is never modified and a failed apply
 * never touches their working tree. Returns `undefined` on success, or git's
 * conflict text when the patch does not land.
 */
export async function land(root, job, patch, paths) {
    const absRoot = resolve(root);
    const stateDir = join(absRoot, ".claude-local-driver");
    ensureDir(stateDir);
    return withLock(absRoot, async () => {
        const suffix = `${job}-${process.pid}-${randomBytes(4).toString("hex")}`;
        const tempIndex = join(stateDir, `land-${suffix}.index`);
        const patchFile = join(stateDir, `land-${suffix}.patch`);
        const indexResult = gitResult(absRoot, ["rev-parse", "--git-path", "index"]);
        const isGitRepo = indexResult.ok;
        if (!isGitRepo) {
            try {
                writeFileSync(patchFile, patch.endsWith("\n") ? patch : `${patch}\n`);
                const check = gitResult(absRoot, ["apply", "--check", patchFile]);
                if (!check.ok) {
                    const verdict = `${check.stdout}\n${check.stderr}`.trim();
                    return verdict.length > 0 ? verdict : `git apply --check failed (exit ${check.status})`;
                }
                const applied = gitResult(absRoot, ["apply", "--whitespace=nowarn", patchFile]);
                if (!applied.ok) {
                    return `${applied.stdout}\n${applied.stderr}`.trim() || `git apply failed (exit ${applied.status})`;
                }
                return undefined;
            }
            finally {
                rmSync(patchFile, { force: true });
            }
        }
        const realIndex = resolve(absRoot, indexResult.stdout.trim());
        const env = { GIT_INDEX_FILE: tempIndex };
        try {
            if (existsSync(realIndex)) {
                copyFileSync(realIndex, tempIndex);
            }
            else {
                const seeded = gitResult(absRoot, ["read-tree", "HEAD"], env);
                if (!seeded.ok)
                    return seeded.stderr.trim() || "cannot seed a temporary index";
            }
            const present = paths.filter((path) => path.length > 0 && existsSync(join(absRoot, path)));
            if (present.length > 0) {
                const added = gitResult(absRoot, ["add", "-A", "--", ...present], env);
                if (!added.ok)
                    return added.stderr.trim() || "cannot stage the landing paths in a temporary index";
            }
            writeFileSync(patchFile, patch.endsWith("\n") ? patch : `${patch}\n`);
            const check = gitResult(absRoot, ["apply", "--3way", "--check", patchFile], env);
            const verdict = `${check.stdout}\n${check.stderr}`.trim();
            // git exits 0 for a clean three-way merge *and* for one that produced
            // conflicts; the verdict line is the real signal.
            if (!check.ok || /with conflicts/i.test(verdict)) {
                return verdict.length > 0 ? verdict : `git apply --check failed (exit ${check.status})`;
            }
            const applied = gitResult(absRoot, ["apply", "--3way", patchFile], env);
            if (!applied.ok) {
                return `${applied.stdout}\n${applied.stderr}`.trim() || `git apply failed (exit ${applied.status})`;
            }
            return undefined;
        }
        finally {
            for (const path of [tempIndex, `${tempIndex}.lock`, patchFile]) {
                rmSync(path, { force: true });
            }
        }
    });
}
/**
 * Paths named in git apply conflict output: three-way "Applied patch to 'x'
 * with conflicts", patch-failure lines, working-tree/index mismatches, and
 * unmerged `U` status lines.
 */
export function conflictPaths(text) {
    const patterns = [
        /Applied patch to '([^']+)' with conflicts?\./g,
        /^error: patch failed: (.+?):\d+/gm,
        /^error: (.+?): patch does not apply$/gm,
        /^error: (.+?): does not match index$/gm,
        /^U\t(.+)$/gm,
    ];
    const found = new Set();
    for (const pattern of patterns) {
        for (const match of text.matchAll(pattern)) {
            const path = match[1]?.trim();
            if (path !== undefined && path.length > 0)
                found.add(path);
        }
    }
    return [...found];
}
//# sourceMappingURL=land.js.map