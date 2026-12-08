import { copyFileSync, cpSync, lstatSync, readdirSync, readlinkSync, symlinkSync, } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { ensureDir } from "../util/atomic.js";
import { isDirectory, isRealDirectory, removeDir, removeLink, symlinkDir, } from "../util/paths.js";
import { normalisePath } from "../util/platform.js";
import { git, gitResult, hasCommits } from "./git.js";
const STATE_DIR = ".claude-local-driver";
/** Repository-relative form of a configured link dir, without a leading `./` or trailing slash. */
function linkName(raw) {
    return normalisePath(raw).replace(/^\.\/+/, "").replace(/\/+$/, "");
}
function lstatOrUndefined(path) {
    try {
        return lstatSync(path);
    }
    catch {
        return undefined;
    }
}
function worktreeDir(root, job) {
    return join(root, STATE_DIR, "worktrees", job);
}
/**
 * Stage everything the job changed, excluding the state directory and the
 * linked dependency directories (a symlink is not a change to commit).
 */
export function stageAll(worktreePath, links) {
    const pathspecs = [
        ".",
        `:(exclude)${STATE_DIR}`,
        ...links.map((link) => `:(exclude)${linkName(link)}`).filter((spec) => spec !== ":(exclude)"),
    ];
    git(worktreePath, ["add", "-A", "--", ...pathspecs]);
}
/** Copy untracked, non-ignored files from the checkout into the worktree. */
function copyUntracked(root, worktreePath, linkDirs) {
    const names = linkDirs.map(linkName).filter((name) => name.length > 0);
    const listed = git(root, ["ls-files", "--others", "--exclude-standard", "-z"]);
    for (const entry of listed.split("\0")) {
        if (entry.length === 0 || entry.endsWith("/"))
            continue; // nested repositories end in `/`
        const relative = normalisePath(entry);
        if (relative === STATE_DIR || relative.startsWith(`${STATE_DIR}/`))
            continue;
        if (names.some((name) => relative === name || relative.startsWith(`${name}/`)))
            continue;
        const source = join(root, entry);
        const destination = join(worktreePath, entry);
        if (lstatOrUndefined(destination) !== undefined)
            continue;
        const stat = lstatOrUndefined(source);
        if (stat === undefined)
            continue;
        ensureDir(dirname(destination));
        if (stat.isSymbolicLink()) {
            symlinkSync(readlinkSync(source), destination);
        }
        else if (stat.isFile()) {
            copyFileSync(source, destination);
        }
    }
}
/** Link the dependency directories that exist in the checkout and are not tracked in the worktree. */
function linkDependencies(root, worktreePath, linkDirs) {
    const links = [];
    const linked = [];
    for (const raw of linkDirs) {
        const name = linkName(raw);
        if (name.length === 0)
            continue;
        const source = resolve(root, name);
        if (!isDirectory(source))
            continue;
        const target = join(worktreePath, name);
        if (lstatOrUndefined(target) !== undefined)
            continue; // tracked dependency: stays a tracked file
        ensureDir(dirname(target));
        symlinkDir(source, target);
        links.push(name);
        linked.push(target);
    }
    return { links, linked };
}
/** Unlink the worktree's dependency links and forget the worktree registration. */
function abandonWorktree(root, worktree) {
    for (const path of worktree.linked)
        removeLink(path);
    for (const link of worktree.links)
        removeLink(join(worktree.path, link));
    const removed = gitResult(root, ["worktree", "remove", "--force", worktree.path]);
    if (!removed.ok)
        removeDir(worktree.path);
    gitResult(root, ["worktree", "prune"]);
}
/** Copy a non-git (or commitless) directory into `worktreePath`, skipping state, caches, build outputs and linkDirs. */
const COPY_SKIP = new Set([
    STATE_DIR,
    ".git",
    "dist",
    "build",
    "out",
    ".next",
    ".nuxt",
    "target",
    "coverage",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    ".turbo",
    ".cache",
]);
function copyDirectoryTree(root, worktreePath, linkDirs) {
    const skip = new Set([...COPY_SKIP, ...linkDirs.map(linkName).filter((n) => n.length > 0)]);
    for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (skip.has(entry.name))
            continue;
        const src = join(root, entry.name);
        const dst = join(worktreePath, entry.name);
        if (entry.isSymbolicLink()) {
            symlinkSync(readlinkSync(src), dst);
        }
        else if (entry.isDirectory()) {
            cpSync(src, dst, { recursive: true, dereference: false });
        }
        else if (entry.isFile()) {
            copyFileSync(src, dst);
        }
    }
}
/**
 * Create the job's detached worktree from HEAD, carrying the checkout's dirty
 * tracked files (via `stash create`, which never touches the checkout) and its
 * untracked files, then record the tree its diff is measured against.
 * Outside a git repository (or in one with no commits), copies the directory
 * into an isolated worktree with a local baseline commit.
 */
export function createWorktree(root, job, linkDirs = []) {
    const absRoot = resolve(root);
    const path = worktreeDir(absRoot, job);
    ensureDir(dirname(path));
    if (lstatOrUndefined(path) !== undefined)
        removeDir(path);
    const isGitWithCommits = gitResult(absRoot, ["rev-parse", "--git-dir"]).ok && hasCommits(absRoot);
    if (!isGitWithCommits) {
        ensureDir(path);
        const worktree = { path, head: "", stash: "", base: "", links: [], linked: [] };
        try {
            copyDirectoryTree(absRoot, path, linkDirs);
            const dependencies = linkDependencies(absRoot, path, linkDirs);
            worktree.links = dependencies.links;
            worktree.linked = dependencies.linked;
            git(path, ["init", "-q"]);
            git(path, ["config", "user.name", "claude-local-driver"]);
            git(path, ["config", "user.email", "driver@local"]);
            git(path, ["config", "commit.gpgsign", "false"]);
            stageAll(path, worktree.links);
            git(path, ["commit", "-qm", "baseline", "--allow-empty"]);
            const base = git(path, ["rev-parse", "HEAD"]);
            worktree.head = base;
            worktree.base = base;
            return worktree;
        }
        catch (err) {
            abandonWorktree(absRoot, worktree);
            throw err;
        }
    }
    const head = git(absRoot, ["rev-parse", "HEAD"]);
    const stash = git(absRoot, ["stash", "create"]);
    gitResult(absRoot, ["worktree", "prune"]);
    git(absRoot, ["worktree", "add", "--detach", path, head]);
    const worktree = { path, head, stash, base: "", links: [], linked: [] };
    try {
        if (stash.length > 0)
            git(path, ["stash", "apply", stash]);
        copyUntracked(absRoot, path, linkDirs);
        const dependencies = linkDependencies(absRoot, path, linkDirs);
        worktree.links = dependencies.links;
        worktree.linked = dependencies.linked;
        stageAll(path, worktree.links);
        worktree.base = git(path, ["write-tree"]);
        return worktree;
    }
    catch (err) {
        abandonWorktree(absRoot, worktree);
        throw err;
    }
}
/** Remove the worktree's links, then the worktree itself. Best effort. */
export function removeWorktree(root, worktree) {
    abandonWorktree(resolve(root), worktree);
}
/**
 * Rebuild the in-memory worktree record for a job folder that still exists in
 * the checkout (for example after a server restart).
 */
export function jobWorktree(root, job, base, linkDirs = []) {
    const absRoot = resolve(root);
    const path = worktreeDir(absRoot, job);
    if (!isRealDirectory(path))
        return undefined;
    const links = [];
    const linked = [];
    for (const raw of linkDirs) {
        const name = linkName(raw);
        if (name.length === 0)
            continue;
        const target = join(path, name);
        if (lstatOrUndefined(target)?.isSymbolicLink() !== true)
            continue;
        links.push(name);
        linked.push(target);
    }
    let head = "";
    const result = gitResult(path, ["rev-parse", "HEAD"]);
    if (result.ok)
        head = result.stdout.trim();
    return { path, head, stash: "", base, links, linked };
}
//# sourceMappingURL=worktree.js.map