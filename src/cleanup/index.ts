/**
 * `claude-local-driver clean [--all]`, and the retention cleanup the server runs on
 * start. It only ever touches `.claude-local-driver/jobs/<id>`,
 * `.claude-local-driver/worktrees/<id>` and `.claude-local-driver/batches/<b…>.json`:
 * consent, the generated engine config and the land lock are never cleaned.
 *
 * A crashed server's RUNNING/BLOCKED jobs are recovered to CANCELLED first, so they
 * age like any other; in-flight jobs and folders with no readable record yet are kept.
 */

import { existsSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Config, Retention } from "../domain.js";
import { isPlainObject, loadConfig } from "../config/index.js";
import { recoverJobs } from "../jobs/index.js";
import { ensureDir, readJsonFile } from "../util/atomic.js";
import { isRealDirectory, removeDir, removeLink } from "../util/paths.js";
import { isAlive } from "../util/platform.js";
import { redact } from "../util/text.js";
import { gitResult, projectRoot } from "../workspace/index.js";

const DAY_MS = 86_400_000;
const LOG_ID = /^[jr][0-9a-z]{4}$/;
const BATCH_FILE = /^b[0-9a-z]{4}\.json$/;
/** A record-less folder this young is a job being created, so even `--all` leaves it. */
const UNKNOWN_GRACE_MS = 60 * 60_000;
export const STATE = ".claude-local-driver";

export type Cleaned = { removed: string[]; kept: string[] };

type JobInfo = { live: boolean; status: string | undefined; since: number };

function mtime(path: string): number | undefined {
  try {
    return lstatSync(path).mtimeMs;
  } catch {
    return undefined;
  }
}

function idsIn(dir: string): string[] {
  if (!isRealDirectory(dir)) return [];
  return readdirSync(dir).filter((name) => LOG_ID.test(name) && isRealDirectory(join(dir, name)));
}

/** Whether a job/research folder is in flight and the age its retention counts from. */
function jobInfo(dir: string, id: string, now: number): JobInfo {
  const recordPath = join(dir, id, id.startsWith("r") ? "research.json" : "result.json");
  const raw = readJsonFile<unknown>(recordPath);
  const record = isPlainObject(raw) ? raw : undefined;
  const status = typeof record?.status === "string" ? record.status : undefined;
  const pid = typeof record?.pid === "number" ? record.pid : 0;
  const timing = isPlainObject(record?.timing) ? record.timing : undefined;
  const ended = typeof timing?.endedAt === "string" ? Date.parse(timing.endedAt) : Number.NaN;
  const started = typeof timing?.startedAt === "string" ? Date.parse(timing.startedAt) : Number.NaN;
  const at = Number.isNaN(ended) ? started : ended;
  const folderMtime = mtime(dir) ?? now;
  const unknown = record === undefined && now - folderMtime < UNKNOWN_GRACE_MS;
  const live =
    unknown || ((status === "RUNNING" || status === "BLOCKED") && pid > 0 && isAlive(pid));
  return { live, status: status ?? (unknown ? "STARTING" : undefined), since: Number.isNaN(at) ? folderMtime : at };
}

function daysBetween(now: number, since: number): number {
  return Math.max(0, Math.floor((now - since) / DAY_MS));
}

/**
 * Remove expired worktrees, job logs and batch records. A worktree is unlinked first,
 * so removal can never reach through into the real dependency directories.
 */
export function cleanup(
  root: string,
  retention: Retention,
  linkDirs: string[] = [],
  opts: { all?: boolean; now?: number } = {},
): Cleaned {
  const now = opts.now ?? Date.now();
  const removed: string[] = [];
  const kept: string[] = [];
  const state = join(root, STATE);
  // A symlinked state dir (or subdir) would put what we delete outside the repository.
  if (!isRealDirectory(state)) return { removed, kept };

  const jobsDir = join(state, "jobs");
  const treesDir = join(state, "worktrees");
  const old = (since: number, limitDays: number): boolean =>
    opts.all === true || now - since >= limitDays * DAY_MS;
  let removedTree = false;

  for (const id of idsIn(treesDir)) {
    const path = join(treesDir, id);
    const info = jobInfo(jobsDir, id, now);
    if (info.live) {
      kept.push(`worktree ${id}: ${info.status ?? "in-flight"} job in flight`);
    } else if (!old(info.since, retention.unlanded_worktree_days)) {
      kept.push(`worktree ${id}: ${daysBetween(now, info.since)}d old, kept ${retention.unlanded_worktree_days}d`);
    } else {
      for (const dir of linkDirs) removeLink(join(path, dir));
      const viaGit = gitResult(root, ["worktree", "remove", "--force", path]);
      if (!viaGit.ok) removeDir(path);
      removedTree = true;
      removed.push(`worktree ${id}: ${opts.all === true ? "--all" : `unlanded, ${daysBetween(now, info.since)}d old`}`);
    }
  }
  if (removedTree) gitResult(root, ["worktree", "prune"]);

  for (const id of idsIn(jobsDir)) {
    const info = jobInfo(jobsDir, id, now);
    if (info.live) {
      kept.push(`job ${id}: ${info.status ?? "in-flight"} job in flight`);
    } else if (isRealDirectory(join(treesDir, id))) {
      // The record explains its worktree, so it stays while the worktree does.
      kept.push(`job ${id}: its worktree is kept`);
    } else if (!old(info.since, retention.job_log_days)) {
      kept.push(`job ${id}: ${daysBetween(now, info.since)}d old, kept ${retention.job_log_days}d`);
    } else {
      removeDir(join(jobsDir, id));
      removed.push(`job ${id}: ${opts.all === true ? "--all" : `${daysBetween(now, info.since)}d old`}`);
    }
  }

  // A batch record goes with its last job folder; a batch that never got a job goes by age.
  const batchesDir = join(state, "batches");
  if (isRealDirectory(batchesDir)) {
    for (const name of readdirSync(batchesDir).filter((entry) => BATCH_FILE.test(entry))) {
      const file = join(batchesDir, name);
      const raw = readJsonFile<unknown>(file);
      const jobs = isPlainObject(raw) && Array.isArray(raw.jobs)
        ? raw.jobs.filter((job): job is string => typeof job === "string")
        : [];
      const id = name.slice(0, -".json".length);
      if (jobs.some((job) => /^j[0-9a-z]{4}$/.test(job) && existsSync(join(jobsDir, job)))) continue;
      const since = mtime(file) ?? now;
      if (jobs.length === 0 && !old(since, retention.job_log_days)) continue;
      rmSync(file, { force: true });
      removed.push(
        `batch ${id}: ${jobs.length > 0 ? "its jobs are gone" : opts.all === true ? "--all" : `${daysBetween(now, since)}d old`}`,
      );
    }
  }
  return { removed, kept };
}

/** Clean the repository containing `cwd` with its configured retention; throws outside a repo or on a bad config. */
export function cleanProject(cwd: string, all = false): Cleaned {
  const root = projectRoot(cwd);
  const config = loadConfig(root);
  ensureDir(join(root, STATE));
  return cleanup(root, config.retention, config.link_dirs, { all });
}

/**
 * Re-runs cleanup every `everyMs` while the server lives. Unref'ed, so housekeeping can never keep
 * the process alive; every error is one stderr line.
 */
export function startPeriodicCleanup(root: string, config: Config, everyMs: number): NodeJS.Timeout {
  const timer = setInterval(() => {
    try {
      cleanup(root, config.retention, config.link_dirs);
    } catch (err) {
      process.stderr.write(`claude-local-driver: periodic cleanup failed: ${(err as Error).message.replace(/\s+/g, " ")}\n`);
    }
  }, everyMs);
  timer.unref();
  return timer;
}

/** One-line offer to gitignore the state dir when the repository does not; never edits the file. */
export function gitignoreHint(root: string): string | undefined {
  const result = gitResult(root, ["check-ignore", "-q", `${STATE}/`]);
  if (result.status !== 1) return undefined;
  return `hint: ${STATE}/ (runtime state) is not gitignored; add a \`${STATE}/\` line to .gitignore so it is never committed`;
}
