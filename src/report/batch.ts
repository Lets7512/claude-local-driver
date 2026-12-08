/**
 * Batch result block rendering (wireframe §4.8). Pure: no I/O.
 *
 * Header counts rank jobs by urgency, then the integration fix job's block (it is not a group and
 * counts in the cost only), then every job block sorted by urgency — consecutive RUNNING jobs
 * collapse into adjacent one-liners — then the `full blocks` pointer and the `next:` advice.
 */

import type { BatchRecord, JobRecord, JobStatus } from "../domain.js";
import { fitLine } from "../util/text.js";
import { BUDGET_TOKENS, renderJob } from "./job.js";

const LINE_MAX = 200;

// Urgency order of the header counts and of the blocks.
const URGENCY: JobStatus[] = [
  "BLOCKED",
  "CONFLICT",
  "FAIL",
  "BUDGET",
  "PROVIDER",
  "TIMEOUT",
  "CANCELLED",
  "PARTIAL",
  "RUNNING",
  "OK",
];

const rank = (status: JobStatus): number => URGENCY.indexOf(status);

// A batch shows a compacted block for these; every other status renders as a full block.
const COMPACTED_STATUSES: Partial<Record<JobStatus, true>> = { OK: true, PARTIAL: true, FAIL: true };

/** Render one batch block; `fix` is the integration fix job, once a failing check started one. */
export function renderBatch(batch: BatchRecord, jobs: JobRecord[], fix?: JobRecord): string {
  const sorted = [...jobs].sort((a, b) => rank(a.status) - rank(b.status));

  const counts = URGENCY.map((status) => [status, sorted.filter((job) => job.status === status).length] as const).filter(
    ([, count]) => count > 0,
  );
  const cost = [...jobs, ...(fix ? [fix] : [])].reduce((sum, job) => sum + job.usage.costUsd, 0);
  const header = [
    [`BATCH ${batch.batch} groups=${batch.groups.length}`, ...counts.map(([status, count]) => `${status}=${count}`),
      `landed=${jobs.filter((job) => job.landed).length}`, `integration=${batch.integration}`, `cost=$${cost.toFixed(3)}`].join(" "),
  ];
  if (batch.notes.length) header.push(`note: ${batch.notes.join("; ")}`);
  if (batch.integrationError?.length) {
    header.push(`error: ${batch.integrationError[0]}`, ...batch.integrationError.slice(1));
  }

  const chunks: string[] = fix ? [renderJob(fix)] : [];
  let previousRunning = false;
  for (const job of sorted) {
    if (job.status === "RUNNING" && previousRunning) {
      chunks[chunks.length - 1] = `${chunks[chunks.length - 1]}\n${renderJob(job)}`;
    } else {
      chunks.push(renderJob(job, BUDGET_TOKENS, true));
    }
    previousRunning = job.status === "RUNNING";
  }

  const blocked = sorted.find((job) => job.status === "BLOCKED");
  const waiting =
    batch.integration === "running" || sorted.some((job) => job.status === "BLOCKED" || job.status === "RUNNING");
  const next = [
    blocked && `reply(job="${blocked.job}", ...)`,
    waiting && `jobs(action="wait", job="${batch.batch}")`,
  ]
    .filter(Boolean)
    .join(" then ");

  // Only blocks that were compacted have more to show.
  const settled = sorted.filter((job) => job.status in COMPACTED_STATUSES).map((job) => job.job);
  const full = settled.length ? fitLine(`full blocks: jobs show ${settled.join(", ")}`, LINE_MAX) : "";

  return [
    header.map((line) => fitLine(line, LINE_MAX)).join("\n"),
    chunks.join("\n\n"),
    full,
    next && fitLine(`next: ${next}`, LINE_MAX),
  ]
    .filter(Boolean)
    .join("\n");
}
