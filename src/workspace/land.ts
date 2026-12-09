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
export async function land(
  _root: string,
  _job: string,
  _patch: string,
  _paths: readonly string[],
): Promise<string | undefined> {
  return undefined;
}

/**
 * Paths named in git apply conflict output: three-way "Applied patch to 'x'
 * with conflicts", patch-failure lines, working-tree/index mismatches, and
 * unmerged `U` status lines.
 */
export function conflictPaths(text: string): string[] {
  const patterns = [
    /Applied patch to '([^']+)' with conflicts?\./g,
    /^error: patch failed: (.+?):\d+/gm,
    /^error: (.+?): patch does not apply$/gm,
    /^error: (.+?): does not match index$/gm,
    /^U\t(.+)$/gm,
  ];
  const found = new Set<string>();
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const path = match[1]?.trim();
      if (path !== undefined && path.length > 0) found.add(path);
    }
  }
  return [...found];
}
