/**
 * Job state on disk: `.claude-local-driver/jobs/<id>/`. Every record write is
 * atomic; a reader never sees half a result.
 */

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type {
  Clock,
  EngineEvent,
  FinishedReport,
  IdSource,
  JobRecord,
  ReviewRange,
  VerifyRun,
} from "../domain.js";
import { renderJob } from "../report/index.js";
import { ensureDir, readJsonFile, writeJsonAtomic, writeTextAtomic } from "../util/atomic.js";
import { pathWithin } from "../util/paths.js";
import { SystemClock } from "../util/log.js";

/** Paths whose name marks them as test files: they never count as "the fix" for a repro. */
export const TEST_FILE =
  /(?:^|\/)(?:__tests__|tests?|spec)(?:\/|$)|\.(?:test|spec)\.[^/]+$|(?:^|\/)test_[^/]+\.py$/;

/** A timestamp's milliseconds, whether it is a Date or the ISO string JSON gives back. */
export function timeMs(value: Date | string | undefined): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

/** Estimated tokens in a rendered block, the same chars/4 rule the renderer budgets against. */
export function blockTokensApprox(text: string): number {
  return Math.ceil(text.length / 4);
}

const liveIds = new Set<string>();

/** Keep an id out of the collision space while the job is running in this process. */
export function markLive(job: string): void {
  liveIds.add(job);
}

export function unmarkLive(job: string): void {
  liveIds.delete(job);
}

/** Whether this process is still running the job. */
export function isLiveJob(job: string): boolean {
  return liveIds.has(job);
}

export type JobDir = { job: string; dir: string };

/**
 * Create `.claude-local-driver/jobs/<id>/` with `mkdir`, which fails atomically if
 * another process already claimed the id. Ids handed out by `IdSource` repeat only
 * on a deterministic test source, so a small number of attempts is enough.
 */
export function newJobDir(
  root: string,
  ids: IdSource,
  live: Iterable<string> = [],
): JobDir {
  const jobsDir = join(root, ".claude-local-driver", "jobs");
  ensureDir(jobsDir);
  const busy = new Set([...liveIds, ...live]);
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const job = ids.next("j");
    if (busy.has(job)) continue;
    const dir = join(jobsDir, job);
    if (existsSync(dir)) continue;
    try {
      mkdirSync(dir);
      return { job, dir };
    } catch {
      // A racing process claimed the id; ask the source for another.
    }
  }
  const job = ids.next("j");
  const dir = join(jobsDir, job);
  mkdirSync(dir, { recursive: true });
  return { job, dir };
}

/** Restore the Date fields JSON turned into strings. */
function hydrate(value: JobRecord): JobRecord {
  const asDate = (raw: Date | string | undefined): Date | undefined => {
    if (raw === undefined) return undefined;
    return raw instanceof Date ? raw : new Date(raw);
  };
  const startedAt = asDate(value.timing?.startedAt) ?? new Date(0);
  const endedAt = asDate(value.timing?.endedAt ?? undefined) ?? null;
  const blockedAt = asDate(value.timing?.blockedAt);
  return {
    ...value,
    timing: {
      startedAt,
      endedAt,
      ms: value.timing?.ms ?? 0,
      ...(blockedAt === undefined ? {} : { blockedAt }),
    },
  };
}

/** Every job record in a repository, newest first. Damaged records are skipped. */
export function records(root: string): JobRecord[] {
  const jobsDir = join(root, ".claude-local-driver", "jobs");
  let entries: string[];
  try {
    entries = readdirSync(jobsDir);
  } catch {
    return [];
  }
  const found: JobRecord[] = [];
  for (const entry of entries) {
    if (!/^j[0-9a-z]{4}$/.test(entry)) continue;
    const value = readJsonFile<JobRecord>(join(jobsDir, entry, "result.json"));
    if (value === undefined || value.format !== "claude-local-driver/1") continue;
    if (value.job !== entry) continue;
    found.push(hydrate(value));
  }
  return found.sort((a, b) => timeMs(b.timing?.startedAt) - timeMs(a.timing?.startedAt));
}

/** The record in `.claude-local-driver/jobs/<id>/result.json`, or undefined. */
export function readRecord(root: string, job: string): JobRecord | undefined {
  if (!/^j[0-9a-z]{4}$/.test(job)) return undefined;
  const value = readJsonFile<JobRecord>(join(root, ".claude-local-driver", "jobs", job, "result.json"));
  return value?.format === "claude-local-driver/1" ? hydrate(value) : undefined;
}

type FinalizeOptions = {
  root?: string;
  worktree?: string | null;
  now?: number;
  clock?: Clock;
};

/** Keep only ranges that point at a real file, inside the tree, within its line count. */
function validRanges(
  ranges: readonly ReviewRange[],
  base: string | undefined,
): ReviewRange[] {
  if (base === undefined) return ranges.slice(0, 5);
  const kept: ReviewRange[] = [];
  for (const range of ranges) {
    if (kept.length >= 5) break;
    if (!Number.isInteger(range.start) || !Number.isInteger(range.end)) continue;
    if (range.start < 1 || range.end < range.start) continue;
    if (range.path.length === 0 || range.path.includes("\0")) continue;
    const abs = join(base, range.path);
    if (!pathWithin(base, abs) || !existsSync(abs)) continue;
    let lines: string[];
    try {
      lines = readFileSync(abs, "utf8").replace(/\r\n?/g, "\n").split("\n");
    } catch {
      continue;
    }
    const count = lines.at(-1) === "" ? lines.length - 1 : lines.length;
    if (range.end > count) continue;
    kept.push({ path: range.path, start: range.start, end: range.end });
  }
  return kept;
}

function uniqueRisks(risks: readonly string[]): string[] {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const risk of risks) {
    const text = risk.trim();
    if (text.length === 0 || seen.has(text)) continue;
    seen.add(text);
    kept.push(text);
    if (kept.length >= 5) break;
  }
  return kept;
}

/**
 * The single builder every status path ends in: status-appropriate fields survive,
 * risks keep report order, review ranges are validated against the tree (at most
 * five), tests follow whether test files changed, and usage/timing are filled in.
 */
export function finalizeRecord(record: JobRecord, options: FinalizeOptions | string = {}): JobRecord {
  const chosen: FinalizeOptions = typeof options === "string" ? { root: options } : options;
  const clock = chosen.clock ?? new SystemClock();
  const now = chosen.now ?? clock.now();
  const base = chosen.worktree ?? chosen.root;
  const next: JobRecord = {
    ...record,
    risks: uniqueRisks(record.risks ?? []),
    review: validRanges(record.review ?? [], base),
    usage: {
      turns: record.usage?.turns ?? 0,
      ...(record.usage?.calls === undefined ? {} : { calls: record.usage.calls }),
      costUsd: record.usage?.costUsd ?? 0,
    },
    timing: {
      startedAt: record.timing?.startedAt ?? new Date(now),
      endedAt: record.timing?.endedAt ?? null,
      ms: record.timing?.ms ?? 0,
      ...(record.timing?.blockedAt === undefined ? {} : { blockedAt: record.timing.blockedAt }),
    },
  };

  if (next.changed.some((change) => TEST_FILE.test(change.path))) {
    next.tests = next.verify.some((run) => !run.ok) ? "fail" : "pass";
  } else if (next.verify.length === 0) {
    next.tests = "none";
  } else {
    next.tests = "none";
  }

  switch (next.status) {
    case "OK":
      next.error = undefined;
      next.check = undefined;
      next.reason = undefined;
      next.conflict = undefined;
      break;
    case "PARTIAL":
    case "TIMEOUT":
    case "BUDGET":
    case "PROVIDER":
      next.error = undefined;
      next.conflict = undefined;
      break;
    case "FAIL":
      next.conflict = undefined;
      break;
    case "CANCELLED":
      next.error = undefined;
      next.conflict = undefined;
      break;
    case "CONFLICT":
      next.error = undefined;
      break;
    default:
      break;
  }

  if (next.status !== "RUNNING" && next.timing.endedAt === null) {
    next.timing = {
      ...next.timing,
      endedAt: new Date(now),
      ms: Math.max(0, now - timeMs(next.timing.startedAt)),
    };
  }
  return next;
}

/** Writer for one job folder; every public method is atomic on its own file. */
export class RecordWriter {
  readonly dir: string;
  private readonly clock: Clock;

  constructor(dir: string, clock?: Clock);
  constructor(root: string, job: string, clock?: Clock);
  constructor(dir: string, clockOrJob?: Clock | string, clockMaybe?: Clock) {
    if (typeof clockOrJob === "string") {
      this.dir = join(dir, ".claude-local-driver", "jobs", clockOrJob);
      this.clock = clockMaybe ?? new SystemClock();
    } else {
      this.dir = dir;
      this.clock = clockOrJob ?? new SystemClock();
    }
    ensureDir(this.dir);
  }

  /** `result.json` (the record) and `result.txt` (the rendered block). */
  write(record: JobRecord): void {
    const text = renderJob(record);
    writeJsonAtomic(join(this.dir, "result.json"), record);
    writeTextAtomic(join(this.dir, "result.txt"), `${text}\n`);
    writeTextAtomic(join(this.dir, "tokens.txt"), `${blockTokensApprox(text)}\n`);
  }

  request(value: unknown): void {
    writeJsonAtomic(join(this.dir, "request.json"), value);
  }

  progress(turns: number, message: string): void {
    this.append("progress.txt", `${new Date(this.clock.now()).toISOString()} turn=${turns} ${message}\n`);
  }

  event(event: EngineEvent): void {
    this.append("events.jsonl", `${JSON.stringify(event)}\n`);
  }

  verify(runs: readonly VerifyRun[]): void {
    const text = runs
      .map((run) => `$ ${run.cmd}\n(exit ${run.code ?? "null"}${run.signal ? `, ${run.signal}` : ""}, ${run.ms}ms)\n${run.output}\n`)
      .join("\n");
    writeTextAtomic(join(this.dir, "verify.log"), text);
  }

  diff(patch: string): void {
    writeTextAtomic(join(this.dir, "diff.patch"), patch);
  }

  finish(report: FinishedReport | undefined): void {
    if (report === undefined) return;
    writeJsonAtomic(join(this.dir, "finish.json"), report);
  }

  /** On OK the raw event log is replaced by its gzip. */
  gzipEvents(): void {
    const source = join(this.dir, "events.jsonl");
    if (!existsSync(source)) return;
    const target = join(this.dir, "events.jsonl.gz");
    try {
      writeFileAtomicBuffer(target, gzipSync(readFileSync(source)));
      rmSync(source, { force: true });
    } catch {
      // A job that cannot compress its log still keeps the raw one.
    }
  }

  private append(name: string, text: string): void {
    try {
      appendFileSync(join(this.dir, name), text);
    } catch {
      // Logging can never fail a job.
    }
  }
}

function writeFileAtomicBuffer(path: string, data: Buffer): void {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, data);
  try {
    renameSync(temp, path);
  } catch {
    rmSync(temp, { force: true });
  }
}
