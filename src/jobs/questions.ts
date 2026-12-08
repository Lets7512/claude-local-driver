/**
 * BLOCKED jobs: a worker question or a command-permission ask pauses the job and
 * registers it in one process-wide table until `reply` resolves it.
 */

import { readJsonFile } from "../util/atomic.js";
import { isAlive } from "../util/platform.js";
import { DriverError, type Clock, type DisposableTimer, type JobRecord, type PermissionAnswer, type PermissionRequest, type Question } from "../domain.js";
import { join, resolve } from "node:path";

const OPTION_LETTERS = ["a", "b", "c", "d"] as const;
const NUMBERED = /^(\d+)\s*(?:([a-d]))\s*$/i;
const NUMBERED_TEXT = /^(\d+)\s*:\s*(.+)$/s;
const PLAIN_LETTER = /^([a-d])$/i;

export type AskResult = {
  answers: string[];
  permission?: PermissionAnswer;
  expired?: boolean;
};

/** A letter's permission answer, for the three options a permission block shows. */
export function permissionChoice(
  answer: string,
  canAlwaysAllow = true,
): PermissionAnswer | undefined {
  const text = answer.trim().toLowerCase();
  if (text === "a" || text === "once") return "once";
  if (text === "b" || text === "always") return canAlwaysAllow ? "always" : undefined;
  if (text === "c" || text === "reject" || text === "refuse" || text === "no") return "reject";
  return undefined;
}

const optionAt = (question: Question, letter: string): string | undefined => {
  const index = OPTION_LETTERS.indexOf(letter.toLowerCase() as (typeof OPTION_LETTERS)[number]);
  if (index < 0) return undefined;
  return question.options[index];
};

function answerFor(question: Question, letter: string, raw: string): string {
  const option = optionAt(question, letter);
  if (option === undefined) {
    throw new DriverError(
      "USAGE",
      `question "${question.text}" has no option ${letter.toLowerCase()}`,
    );
  }
  return option;
}

/**
 * Parse a reply into one answer per question. One question accepts a bare letter
 * or free text; several accept `1a, 2b` and `1a, 2: free text`, and every number
 * must be answered exactly once.
 */
export function parseAnswers(answer: string, questions: readonly Question[]): string[] {
  const text = answer.trim();
  if (questions.length === 0) return [];
  if (text.length === 0) {
    throw new DriverError("USAGE", "the answer is empty");
  }

  if (questions.length === 1) {
    const question = questions[0] as Question;
    const plain = PLAIN_LETTER.exec(text);
    if (plain !== null && question.options.length > 0) {
      return [answerFor(question, plain[1] ?? "", text)];
    }
    const numbered = NUMBERED.exec(text);
    if (numbered !== null && question.options.length > 0) {
      if ((numbered[1] ?? "") !== "1") {
        throw new DriverError("USAGE", `there is only question 1, not ${numbered[1]}`);
      }
      return [answerFor(question, numbered[2] ?? "", text)];
    }
    const numberedText = NUMBERED_TEXT.exec(text);
    if (numberedText !== null) {
      if ((numberedText[1] ?? "") !== "1") {
        throw new DriverError("USAGE", `there is only question 1, not ${numberedText[1]}`);
      }
      return [(numberedText[2] ?? "").trim()];
    }
    return [text];
  }

  const answers: string[] = new Array(questions.length).fill("");
  const seen = new Set<number>();
  for (const rawPart of text.split(",")) {
    const part = rawPart.trim();
    if (part.length === 0) continue;
    const numbered = NUMBERED.exec(part);
    if (numbered !== null) {
      const number = Number(numbered[1]);
      const question = questions[number - 1];
      if (question === undefined) {
        throw new DriverError("USAGE", `there is no question ${numbered[1]}`);
      }
      if (seen.has(number)) {
        throw new DriverError("USAGE", `question ${number} is answered twice`);
      }
      seen.add(number);
      answers[number - 1] = answerFor(question, numbered[2] ?? "", part);
      continue;
    }
    const numberedText = NUMBERED_TEXT.exec(part);
    if (numberedText !== null) {
      const number = Number(numberedText[1]);
      const question = questions[number - 1];
      if (question === undefined) {
        throw new DriverError("USAGE", `there is no question ${numberedText[1]}`);
      }
      if (seen.has(number)) {
        throw new DriverError("USAGE", `question ${number} is answered twice`);
      }
      seen.add(number);
      answers[number - 1] = (numberedText[2] ?? "").trim();
      continue;
    }
    throw new DriverError(
      "USAGE",
      `cannot read "${part}": answer each question as 1a, 1b, or 1: free text`,
    );
  }

  const missing = questions.map((_, index) => index + 1).filter((number) => !seen.has(number));
  if (missing.length > 0) {
    throw new DriverError("USAGE", `no answer for question ${missing.join(", ")}`);
  }
  return answers;
}

export type BlockedEntry = {
  job: string;
  root: string;
  since: Date;
  questions: Question[];
  permission?: PermissionRequest;
  canAlwaysAllow: boolean;
  resolve: (result: AskResult) => void;
  timer?: DisposableTimer;
};

const blocked = new Map<string, BlockedEntry>();
const gates = new Map<string, InteractionGate>();

/** Every job waiting on a reply in this process. */
export function blockedJobs(): string[] {
  return [...blocked.keys()];
}

/** Why a BLOCKED record is not waiting here, or undefined when this process is holding it. */
export function notWaitingReason(root: string, job: string): string | undefined {
  const entry = blocked.get(job);
  if (entry !== undefined && resolve(entry.root) === resolve(root)) return undefined;
  const value = readJsonFile<JobRecord>(join(root, ".claude-local-driver", "jobs", job, "result.json"));
  if (value === undefined || value.status !== "BLOCKED") return "not blocked";
  if (Number.isInteger(value.pid) && isAlive(value.pid)) {
    return `waiting in another process (pid ${value.pid})`;
  }
  return "the server that ran it is not running";
}

export type InteractionOptions = {
  job: string;
  root: string;
  clock: Clock;
  /** The configured `limits.max_blocked_minutes`. */
  blockedMs: number;
  record: () => JobRecord;
  update: (patch: Partial<JobRecord>) => void;
  onPause?: () => void;
  onResume?: () => void;
  /** Called at BLOCKED, after the record is written. */
  onBlock?: () => void;
  /** Called once an "always allow" reply arrives, with the saved prefix. */
  onAlways?: (prefix: string) => void;
};

/**
 * One job's interaction surface: questions and permission asks become a BLOCKED
 * record and a promise that `reply` resolves.
 */
export class InteractionGate {
  readonly job: string;
  private readonly options: InteractionOptions;
  private expiredReason?: string;

  constructor(options: InteractionOptions) {
    this.job = options.job;
    this.options = options;
    gates.set(this.job, this);
  }

  /** The gate for a job blocked in this process, if any. */
  static find(job: string): InteractionGate | undefined {
    return gates.get(job);
  }

  /** Forget a finished job's gate. */
  static forget(job: string): void {
    gates.delete(job);
  }

  /** Set when the blocked timer expired or `stopAll` resolved the wait. */
  get expired(): boolean {
    return this.expiredReason !== undefined;
  }

  get expiredBecause(): string | undefined {
    return this.expiredReason;
  }

  /**
   * Pause the job on a question or permission ask. `always` says whether "always
   * allow" may be offered for a permission request.
   */
  ask(
    questions: Question[] = [],
    permission?: PermissionRequest,
    always = permission?.canAlwaysAllow !== false,
  ): Promise<AskResult> {
    if (blocked.has(this.job)) {
      return Promise.reject(new DriverError("JOB_LIVE", `job ${this.job} is already waiting for a reply`));
    }
    let resolveAnswer!: (result: AskResult) => void;
    const promise = new Promise<AskResult>((resolve) => {
      resolveAnswer = resolve;
    });
    const since = new Date(this.options.clock.now());
    const entry: BlockedEntry = {
      job: this.job,
      root: this.options.root,
      since,
      questions,
      ...(permission === undefined ? {} : { permission }),
      canAlwaysAllow: always,
      resolve: resolveAnswer,
    };
    blocked.set(this.job, entry);

    this.options.onPause?.();
    this.options.update({
      status: "BLOCKED",
      ...(questions.length === 1 && questions[0] !== undefined
        ? { question: { text: questions[0].text, options: [...questions[0].options], answer: null } }
        : {}),
      ...(questions.length > 1
        ? { questions: questions.map((question) => ({ text: question.text, options: [...question.options], answer: null })) }
        : {}),
      ...(permission === undefined
        ? {}
        : {
            permission: {
              title: permission.title,
              command: permission.command,
              why: permission.why,
              prefix: permission.prefix,
              canAlwaysAllow: always,
              answer: null,
            },
          }),
      timing: { ...this.options.record().timing, blockedAt: since },
    });
    this.options.onBlock?.();

    entry.timer = this.options.clock.setTimeout(() => {
      this.expire(entry, `no reply within ${Math.round(this.options.blockedMs / 60_000)} minutes`);
    }, Math.max(0, this.options.blockedMs));
    entry.timer.unref?.();
    return promise;
  }

  /** Resolve this job with a raw reply; throws (and leaves it BLOCKED) on a bad answer. */
  reply(answer: string): AskResult;
  /** Resolve `job` (this gate's or another registered one) with `answer`. */
  reply(job: string, answer: string): AskResult;
  reply(first: string, second?: string): AskResult {
    if (second !== undefined && first !== this.job) {
      const other = gates.get(first);
      if (other === undefined) {
        throw new DriverError("JOB_FINISHED", `job ${first} is not waiting for a reply`);
      }
      return other.reply(second);
    }
    const answer = second ?? first;
    const entry = blocked.get(this.job);
    if (entry === undefined) {
      throw new DriverError("JOB_FINISHED", `job ${this.job} is not waiting for a reply`);
    }
    let result: AskResult;
    if (entry.permission !== undefined) {
      const choice = permissionChoice(answer, entry.canAlwaysAllow);
      if (choice === undefined) {
        throw new DriverError(
          "USAGE",
          entry.canAlwaysAllow
            ? "reply a (allow once), b (always allow) or c (refuse)"
            : "reply a (allow once) or c (refuse)",
        );
      }
      this.options.update({
        permission: {
          title: entry.permission.title,
          command: entry.permission.command,
          why: entry.permission.why,
          prefix: entry.permission.prefix,
          canAlwaysAllow: entry.canAlwaysAllow,
          answer: choice,
        },
      });
      if (choice === "always") this.options.onAlways?.(entry.permission.prefix);
      result = { answers: [], permission: choice };
    } else {
      const answers = parseAnswers(answer, entry.questions);
      const first = entry.questions[0];
      this.options.update(
        entry.questions.length === 1 && first !== undefined
          ? { questions: undefined, question: { text: first.text, options: [...first.options], answer: answers[0] ?? "" } }
          : {
              question: undefined,
              questions: entry.questions.map((question, index) => ({
                text: question.text,
                options: [...question.options],
                answer: answers[index] ?? "",
              })),
            },
      );
      result = { answers };
    }
    this.settle(entry, result);
    return result;
  }

  /** Resolve the wait as expired, with no answer. */
  expire(entry?: BlockedEntry, reason = "the job was stopped"): void {
    const target = entry ?? blocked.get(this.job);
    if (target === undefined) return;
    this.expiredReason = reason;
    this.settle(target, { answers: [], expired: true });
  }

  /** End every blocked job in this process, as a server shutdown would. */
  static stopAll(reason = "the job was stopped"): void {
    for (const entry of [...blocked.values()]) {
      entry.timer?.cancel();
      blocked.delete(entry.job);
      gates.delete(entry.job);
      entry.resolve({ answers: [], expired: true });
    }
  }

  stopAll(reason = "the job was stopped"): void {
    InteractionGate.stopAll(reason);
  }

  private settle(entry: BlockedEntry, result: AskResult): void {
    if (!blocked.delete(this.job)) return;
    entry.timer?.cancel();
    gates.delete(this.job);
    this.options.update({ status: "RUNNING" });
    this.options.onResume?.();
    entry.resolve(result);
  }

}
