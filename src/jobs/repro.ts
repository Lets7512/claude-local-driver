/**
 * The reproduction check: a fix's claimed command must pass on the fixed tree
 * and fail when the non-test changes are put back to the baseline. Files are
 * swapped in memory and restored in `finally`; the worktree is never stashed.
 */

import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Changed, VerifyRun } from "../domain.js";
import { runVerify } from "../verify/index.js";
import { gitResult } from "../workspace/index.js";
import type { Worktree } from "../workspace/index.js";
import { TEST_FILE } from "./record.js";

export type ReproVerdict = "fail→pass" | "unverified" | "none";

export type ReproResult = { repro?: ReproVerdict; risk?: string };

const ENV_PREFIX = /^(?:export\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/;

/** Whether a claimed command is exactly, or an argument-carrying extension of, an allowed check. */
function startsWithAllowed(claim: string, allowed: readonly string[]): boolean {
  const stripped = claim.replace(ENV_PREFIX, "").trim();
  return allowed.some(
    (check) =>
      claim === check ||
      claim.startsWith(`${check} `) ||
      stripped === check ||
      stripped.startsWith(`${check} `),
  );
}

type Saved = { path: string; exists: boolean; content?: Buffer };

function save(path: string): Saved {
  try {
    return { path, exists: true, content: readFileSync(path) };
  } catch {
    return { path, exists: false };
  }
}

function restore(saved: readonly Saved[]): void {
  for (const file of saved) {
    try {
      if (file.exists && file.content !== undefined) writeFileSync(file.path, file.content);
      else rmSync(file.path, { force: true });
    } catch {
      // The runner reports a failed restore as the job's cleanup error.
    }
  }
}

/** Replace a changed file with its baseline content (or remove it when it did not exist). */
function swapToBaseline(worktree: Worktree, relative: string): Saved {
  const path = join(worktree.path, relative);
  const saved = save(path);
  const baseline = gitResult(worktree.path, ["show", `${worktree.base}:${relative}`]);
  try {
    if (baseline.ok) writeFileSync(path, baseline.stdout);
    else rmSync(path, { force: true });
  } catch {
    // A read-only or nested path is left as-is; the restore pass still runs.
  }
  return saved;
}

async function runOnce(cwd: string, cmd: string, signal?: AbortSignal): Promise<VerifyRun | undefined> {
  const runs = await runVerify(cwd, [cmd], () => {}, signal);
  return runs[0];
}

/**
 * Check a worker's claimed reproduction against the fix. `claim` must start with
 * one of the job's allowed checks, pass on the fixed tree, and fail once every
 * changed file outside the tests is back at the baseline.
 */
export async function checkRepro(
  worktree: Worktree,
  claim: string | undefined,
  allowed: readonly string[],
  passed: readonly VerifyRun[] | boolean,
  changed: readonly (Changed | string)[],
  signal?: AbortSignal,
): Promise<ReproResult> {
  const command = claim?.trim() ?? "";
  if (command.length === 0) {
    return { repro: "none", risk: "the worker reported no reproduction command" };
  }
  if (!startsWithAllowed(command, allowed)) {
    return {
      repro: "unverified",
      risk: `reproduction \`${command}\` is not one of this job's checks, so it was not verified`,
    };
  }
  if (signal?.aborted === true) {
    return { repro: "unverified", risk: `reproduction \`${command}\` was not verified: the job stopped` };
  }

  const evidence = Array.isArray(passed) ? passed : [];
  let fixed: VerifyRun | undefined = evidence.find((run) => run.cmd === command && run.ok);
  if (fixed === undefined) fixed = await runOnce(worktree.path, command, signal);
  if (fixed === undefined || !fixed.ok) {
    return { repro: "unverified", risk: `reproduction \`${command}\` did not pass on the fixed code` };
  }

  const swapped: Saved[] = [];
  try {
    for (const entry of changed) {
      const change: Changed = typeof entry === "string" ? { status: "M", path: entry, add: 0, del: 0 } : entry;
      if (TEST_FILE.test(change.path)) continue;
      if (change.status === "D") continue; // a deleted file has no baseline to restore into
      swapped.push(swapToBaseline(worktree, change.path));
    }
    const baseline = await runOnce(worktree.path, command, signal);
    if (baseline === undefined) {
      return { repro: "unverified", risk: `reproduction \`${command}\` could not be run against the baseline` };
    }
    if (!baseline.ok) {
      return { repro: "fail→pass" };
    }
    return {
      repro: "unverified",
      risk: `reproduction \`${command}\` still passes without the changes, so it does not show the bug`,
    };
  } finally {
    restore(swapped);
  }
}

