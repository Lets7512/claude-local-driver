/**
 * Job result block rendering (wireframe §4.7). Pure: no I/O, no clock, no process access.
 *
 * A block is one headline plus sections in a fixed order: summary, changed, risks, review, the
 * status's own sections, then the log. A layout is rebuilt with progressively smaller cuts while
 * its estimated token count (chars / 4) stays over the budget. Question/options, conflict, reason,
 * worktree and log lines are never cut.
 */

import type { JobRecord, JobStatus } from "../domain.js";
import { clip, fitLine, oneLine, wrapLine } from "../util/text.js";

/** The summary a worker that never reported gets (src/worker.ts). */
export const NO_SUMMARY = "(worker gave no summary)";

/** The default estimated-token budget of one job block (chars / 4). */
export const BUDGET_TOKENS = 400;

const LINE_MAX = 200;
const OPTION_LETTERS = ["a", "b", "c", "d"] as const;

type Section = "question" | "conflict" | "error" | "found" | "tried" | "reason" | "missing" | "worktree";

const STATUS_SECTIONS: Record<Exclude<JobStatus, "RUNNING">, Section[]> = {
  OK: [],
  PARTIAL: ["found", "missing", "worktree"],
  FAIL: ["error", "found", "tried", "reason", "worktree"],
  BLOCKED: ["question"],
  CONFLICT: ["conflict", "worktree"],
  CANCELLED: ["reason", "worktree"],
  TIMEOUT: ["found", "reason", "missing", "worktree"],
  BUDGET: ["found", "reason", "worktree"],
  PROVIDER: ["found", "reason", "worktree"],
};

// A batch block shows a settled job's action sections only; OK keeps its risks.
const COMPACT_SECTIONS: Partial<Record<Exclude<JobStatus, "RUNNING">, Section[]>> = {
  OK: [],
  PARTIAL: ["found", "missing", "worktree"],
  FAIL: ["error", "found", "tried", "reason", "worktree"],
};

/** How much of each cuttable section a layout keeps. */
type Cuts = {
  changed: number;
  tried: number;
  risks: number;
  review: number;
  error: number;
  summary: number;
};

const FULL: Cuts = { changed: 15, tried: Infinity, risks: 5, review: 5, error: Infinity, summary: 160 };

/** A FAIL before any job exists (bad input, setup). */
export function failBlock(reason: string): string {
  return `FAIL reason: ${reason}`;
}

/** The three lettered options a permission block offers; option b names the prefix the server would save. */
export function permissionOptions(prefix: string): string[] {
  return [
    "a) allow once",
    `b) always allow \`${prefix}\` in this repo (adds it to claude-local-driver.json allow_commands)`,
    "c) refuse",
  ];
}

/** A BLOCKED job paused on a command permission, rendered outside the ordinary job layout. */
function renderPermission(record: JobRecord): string {
  const permission = record.permission;
  if (!permission) return layout(record, FULL, false);
  const options = permissionOptions(permission.prefix).filter(
    (option) => permission.canAlwaysAllow !== false || !option.startsWith("b)"),
  );
  return [
    `BLOCKED ${record.job} step=${record.steps} permission`,
    `title: ${oneLine(permission.title)}`,
    `command: ${oneLine(permission.command)}`,
    `why: ${oneLine(permission.why)}`,
    ...options,
    "next: ask the user with AskUserQuestion, then reply(job, letter). Never pick for them.",
  ]
    .map((line) => fitLine(line, LINE_MAX))
    .join("\n");
}

/** Render one job block, cutting only while it stays over `budget` estimated tokens. */
export function renderJob(record: JobRecord, budget = BUDGET_TOKENS, compact = false): string {
  if (record.status === "RUNNING") {
    return fitLine(`RUNNING ${record.job} step=${record.steps} turns=${record.usage.turns}`, LINE_MAX);
  }
  if (record.status === "BLOCKED" && record.permission) return renderPermission(record);

  let cuts = FULL;
  let text = layout(record, cuts, compact);
  const over = (): boolean => text.length / 4 > budget;
  const cut = (next: Partial<Cuts>): void => {
    if (!over()) return;
    cuts = { ...cuts, ...next };
    text = layout(record, cuts, compact);
  };

  cut({ changed: 5 });
  cut({ tried: 1 });
  cut({ risks: 3 });
  cut({ review: 3 });
  for (let n = record.error?.length ?? 0; n > 12 && over(); ) {
    n -= 1;
    cut({ error: n });
  }
  cut({ summary: 100 });
  return text;
}

function layout(record: JobRecord, cuts: Cuts, compact: boolean): string {
  const status = record.status as Exclude<JobStatus, "RUNNING">;
  const compacted = compact && status in COMPACT_SECTIONS;
  const sections = compacted ? (COMPACT_SECTIONS[status] ?? []) : STATUS_SECTIONS[status];
  const has = (section: Section): boolean => sections.includes(section);

  const add = record.changed.reduce((sum, change) => sum + change.add, 0);
  const del = record.changed.reduce((sum, change) => sum + change.del, 0);
  const headline = [
    record.status,
    record.job,
    `step=${record.steps}`,
    `files=${record.changed.length}`,
    `+${add}/-${del}`,
    record.tests && `tests=${record.tests}`,
    record.check && `check=${record.check}`,
    `turns=${record.usage.turns}`,
    `cost=$${record.usage.costUsd.toFixed(3)}`,
    record.selfFix && `fix=${record.selfFix}`,
    record.models.escalated && "esc=1",
    record.models.final !== record.models.requested && `model=${record.models.final}`,
    record.redo && "redo=1",
    record.billing && `billing=${record.billing}`,
    record.repro && `repro=${record.repro}`,
    record.test && `test=${record.test}`,
  ]
    .filter(Boolean)
    .join(" ");

  const lines: string[] = [headline];
  const kept = new Set<string>();

  // A worker with no summary has nothing to put there: `found:` leads instead.
  const lead = !compacted && record.summary === NO_SUMMARY && has("found") && Boolean(record.found);
  if (lead) lines.push(...wrapLine(`found: ${oneLine(record.found ?? "")}`, LINE_MAX));

  if (!compacted && record.summary && !lead) {
    lines.push(`summary: ${clip(oneLine(record.summary), cuts.summary)}`);
  }

  // A BLOCKED block counts its files in the headline but lists them only once the job settles.
  if (!compacted && record.changed.length && record.status !== "BLOCKED") {
    lines.push(
      "changed:",
      ...record.changed
        .slice(0, cuts.changed)
        .map(
          (change) =>
            `  ${change.status} ${change.path}${change.add ? ` +${change.add}` : ""}${change.del ? ` -${change.del}` : ""}`,
        ),
    );
    if (record.changed.length > cuts.changed) {
      lines.push(`  … +${record.changed.length - cuts.changed} more`);
    }
  }

  if ((!compacted || record.status === "OK") && record.risks.length) {
    lines.push("risks:", ...record.risks.slice(0, cuts.risks).map((risk) => `  - ${clip(oneLine(risk), 120)}`));
  }

  if (!compacted && record.review.length) {
    lines.push(
      `review: ${record.review
        .slice(0, cuts.review)
        .map((range) => `${range.path}:${range.start}-${range.end}`)
        .join(", ")}`,
    );
  }

  const asked = record.questions ?? (record.question ? [record.question] : []);
  if (has("question")) {
    asked.forEach((question, index) => {
      const rendered = [
        `question${asked.length > 1 ? ` ${index + 1}` : ""}: ${oneLine(question.text)}`,
      ];
      if (question.options.length) {
        rendered.push(
          "options:",
          ...question.options.slice(0, 4).map((option, i) => `  ${OPTION_LETTERS[i] ?? ""}) ${oneLine(option)}`),
        );
      }
      // question/options lines are never elided
      for (const line of rendered) kept.add(line);
      lines.push(...rendered);
    });
  }

  if (has("conflict") && record.conflict?.length) {
    lines.push("conflict:", ...record.conflict.map((line) => `  ${oneLine(line)}`));
  }

  if (has("error") && record.error?.length) {
    const errors = record.error.slice(0, cuts.error);
    if (errors.length < record.error.length) {
      errors[errors.length - 1] = `  … +${record.error.length - errors.length + 1} more lines (see log)`;
    }
    if (record.check === "env") {
      lines.push(`error: environment: the check could not run (${errors[0] ?? ""})`, ...errors.slice(1));
    } else {
      lines.push(`error: ${errors[0] ?? ""}`, ...errors.slice(1));
    }
  }

  if (has("found") && record.found && !lead) {
    lines.push(...wrapLine(`found: ${oneLine(record.found)}`, LINE_MAX));
  }

  if (has("tried") && record.tried.length) {
    lines.push("tried:", ...record.tried.slice(-cuts.tried).map((entry) => `  - ${oneLine(entry)}`));
  }

  if (has("reason") && record.reason) lines.push(`reason: ${oneLine(record.reason)}`);

  if (record.status === "PROVIDER") {
    lines.push(
      "next: ask the user: continue with Claude, or switch the worker to another model (delegate again with model: <id>)",
    );
  }

  if (has("missing") && record.missing.length) {
    lines.push("missing:", ...record.missing.map((entry) => `  - ${oneLine(entry)}`));
  }

  if (has("worktree") && record.worktree) lines.push(`worktree: ${record.worktree}/`);

  if (record.cleanupError) {
    lines.push(
      `cleanup error: ${oneLine(record.cleanupError)} (the change landed; only its worktree folder was left behind)`,
    );
  }

  if (!compacted) lines.push(`log: .claude-local-driver/jobs/${record.job}/`);

  return lines.map((line) => (kept.has(line) ? line.replaceAll("\t", "  ") : fitLine(line, LINE_MAX))).join("\n");
}
