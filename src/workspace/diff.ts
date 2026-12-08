import { randomBytes } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Changed } from "../domain.js";
import { gitRaw, gitResult } from "./git.js";
import { stageAll, type Worktree } from "./worktree.js";

/** The job's staged diff and the per-file counts the result block renders. */
export type WorktreeDiff = { patch: string; changed: Changed[] };

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

/** Paths left with unmerged index entries. */
function unmergedPaths(dir: string): string[] {
  const result = gitResult(dir, ["diff", "--name-only", "--diff-filter=U", "-z"]);
  if (!result.ok) return [];
  return unique(result.stdout.split("\0").filter((path) => path.length > 0));
}

function changedFiles(dir: string, base: string): Changed[] {
  const statuses = new Map<string, string>();
  const nameStatus = gitRaw(dir, ["diff", "--cached", "--no-renames", "--name-status", "-z", base]);
  const statusParts = nameStatus.split("\0");
  for (let index = 0; index + 1 < statusParts.length; index += 2) {
    const status = statusParts[index];
    const path = statusParts[index + 1];
    if (status === undefined || path === undefined || status.length === 0) continue;
    statuses.set(path, status);
  }

  const counts = new Map<string, { add: number; del: number }>();
  const order: string[] = [];
  const numstat = gitRaw(dir, ["diff", "--cached", "--no-renames", "--numstat", "-z", base]);
  for (const record of numstat.split("\0")) {
    if (record.length === 0) continue;
    const first = record.indexOf("\t");
    const second = first < 0 ? -1 : record.indexOf("\t", first + 1);
    if (first < 0 || second < 0) continue;
    const add = record.slice(0, first);
    const del = record.slice(first + 1, second);
    const path = record.slice(second + 1);
    if (path.length === 0) continue;
    counts.set(path, {
      add: add === "-" ? 0 : Number.parseInt(add, 10) || 0,
      del: del === "-" ? 0 : Number.parseInt(del, 10) || 0,
    });
    order.push(path);
  }

  return order.map((path) => {
    const count = counts.get(path) ?? { add: 0, del: 0 };
    return { status: statuses.get(path) ?? "M", path, add: count.add, del: count.del };
  });
}

/**
 * Stage the worktree against its recorded base and return both the binary
 * patch landing will apply and the per-file counts.
 */
export function worktreeDiff(worktree: Worktree): WorktreeDiff {
  stageAll(worktree.path, worktree.links);
  const patch = gitRaw(worktree.path, ["diff", "--cached", "--binary", "--no-color", worktree.base]);
  return { patch, changed: changedFiles(worktree.path, worktree.base) };
}

/**
 * Apply a patch onto the worktree with three-way merge, returning the paths
 * left conflicted (empty when it applied cleanly).
 */
export function reapply(worktree: Worktree, patch: string): string[] {
  const file = join(tmpdir(), `claude-local-driver-reapply-${process.pid}-${randomBytes(6).toString("hex")}.patch`);
  writeFileSync(file, patch.endsWith("\n") ? patch : `${patch}\n`);
  try {
    gitResult(worktree.path, ["apply", "--3way", "--whitespace=nowarn", file]);
    return unmergedPaths(worktree.path);
  } finally {
    rmSync(file, { force: true });
  }
}

/**
 * Paths whose staged content still contains conflict markers, as reported by
 * `git diff --cached --check` against the base tree.
 */
export function leftoverMarkers(worktree: Worktree): string[] {
  const result = gitResult(worktree.path, ["diff", "--cached", "--check", worktree.base]);
  const paths: string[] = [];
  for (const line of `${result.stdout}\n${result.stderr}`.split("\n")) {
    const match = /^(.+?):\d+: leftover conflict marker/.exec(line);
    if (match?.[1] !== undefined) paths.push(match[1]);
  }
  return unique(paths);
}
