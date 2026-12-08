/**
 * Report module barrel: every result block is a pure function over a domain record.
 * Record types are re-exported so callers render from one import.
 */

import type { ConsentRecord } from "../domain.js";
import { fitLine } from "../util/text.js";

export type {
  BatchRecord,
  Changed,
  ConsentRecord,
  JobRecord,
  JobStatus,
  PermissionBlock,
  ResearchRecord,
  ResearchStatus,
  ReviewRange,
} from "../domain.js";
export { BUDGET_TOKENS, NO_SUMMARY, failBlock, permissionOptions, renderJob } from "./job.js";
export { renderResearch } from "./research.js";
export { renderBatch } from "./batch.js";

const LINE_MAX = 200;

/** CONSENT: no job is created, so this is a four-line block rather than a job block. */
export function renderConsent(consent: ConsentRecord): string {
  return [
    `CONSENT repo=${consent.repo}`,
    `send: ${consent.send}`,
    `retention: ${consent.retention}`,
    `approve: ${consent.approve}`,
  ]
    .map((line) => fitLine(line, LINE_MAX))
    .join("\n");
}
