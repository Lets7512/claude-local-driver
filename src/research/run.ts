/**
 * Research: a read-only worker in a throwaway worktree answers one question
 * about the repository. Its brief is parsed, its citations validated, its
 * claimed reproduction checked against commands it actually ran, and the
 * answer recorded under `.claude-local-driver/jobs/<r…>/`.
 *
 * The worktree is removed before the block is returned; a cleanup failure is a
 * line in that block, never a replacement for the answer.
 */

import { mkdirSync } from "node:fs";
import { join, relative } from "node:path";
import type {
  Chain,
  Clock,
  Config,
  Engine,
  EngineEvent,
  EngineSession,
  IdSource,
  JobId,
  JobRecord,
  Logger,
  Progress,
  Provider,
  ResearchId,
  ResearchRecord,
  ResearchStatus,
  Route,
  Totals,
  TurnResult,
} from "../domain.js";
import { loadConfig } from "../config/index.js";
import { consentGate } from "../consent/index.js";
import { RecordWriter, isLiveJob, records } from "../jobs/index.js";
import { projectScripts, researchRuleset } from "../permissions/index.js";
import { failBlock, renderConsent, renderResearch } from "../report/index.js";
import { chain, modelName, runRouted } from "../routing/index.js";
import { checkAllows } from "../verify/index.js";
import {
  callRoot,
  createWorktree,
  hasCommits,
  jobWorktree,
  operationInProgress,
  removeWorktree,
  worktreeDiff,
  type Worktree,
} from "../workspace/index.js";
import { ensureDir, redact, writeJsonAtomic, writeTextAtomic } from "../util/index.js";
import { parseAnswer, verifyRepro, type Answer } from "./parse.js";
import { resolveScope } from "./refs.js";

export type ResearchInput = {
  question: string;
  paths?: string[];
  max_words?: number;
  root?: string;
};

export type ResearchContext = {
  provider: Provider;
  engineFor(route: Route): Promise<Engine>;
  clock: Clock;
  ids: IdSource;
  logger: Logger;
  progress: Progress;
  signal?: AbortSignal;
};

const DEFAULT_WORDS = 200;
const MAX_WORDS = 600;
const PARTIAL_MS = 30_000;

/** The fenced block the worker must end with, exported so the prompt and tests agree. */
export const BRIEF_FORMAT = [
  "```claude-local-driver-research",
  "status: answer | unsure | partial",
  "confidence: high | medium | low",
  "refs: src/a.ts:18-42, src/b.ts:31",
  "repro: not attempted, or `cmd` → what it showed",
  "dead ends: what was ruled out, or none",
  "answer:",
  "<your answer, in prose, within the word limit>",
  "```",
].join("\n");

const REPRO_RULE =
  "Give a command in backticks only if you actually ran it; otherwise write `repro: not attempted`. " +
  "A claimed command the server did not see run is marked unverified and lowers confidence.";

const PARTIAL_PROMPT = [
  "The turn cap was reached. Stop now and answer from what you have already read.",
  "Do not use any tools. Reply with exactly one fenced block and status: partial.",
].join("\n");

function wordCap(requested: number | undefined): number {
  const value = requested !== undefined && Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : DEFAULT_WORDS;
  return Math.min(value, MAX_WORDS);
}

function promptFor(question: string, scope: readonly string[], maxWords: number): string {
  return [
    "# Research",
    question,
    "",
    `Scope: ${scope.join(", ")}`,
    `Answer in at most ${maxWords} words. Cite code as path:line or path:start-end, relative to the repository root.`,
    REPRO_RULE,
    "",
    "End with exactly one block:",
    BRIEF_FORMAT,
  ].join("\n");
}

function researchDir(root: string, ids: IdSource): { id: ResearchId; dir: string } {
  const jobsDir = join(root, ".claude-local-driver", "jobs");
  ensureDir(jobsDir);
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const id = ids.next("r");
    try {
      const dir = join(jobsDir, id);
      mkdirSync(dir);
      return { id, dir };
    } catch {
      // Another process claimed this id; ask the source for another.
    }
  }
  const id = ids.next("r");
  const dir = join(jobsDir, id);
  mkdirSync(dir, { recursive: true });
  return { id, dir };
}

function toolText(input: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = input[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}

/** Jobs not landed that are live or still hold a worktree with changes, oldest first. */
export function unlandedJobs(root: string): JobId[] {
  const found: JobRecord[] = [];
  for (const record of records(root)) {
    if (record.landed) continue;
    if (isLiveJob(record.job) || worktreeHasChanges(root, record)) found.push(record);
  }
  return found.map((record) => record.job).reverse();
}

function worktreeHasChanges(root: string, record: JobRecord): boolean {
  if (record.worktree === null) return false;
  try {
    const worktree = jobWorktree(root, record.job, record.baseline.tree ?? "");
    if (worktree === undefined) return false;
    return worktreeDiff(worktree).changed.length > 0;
  } catch {
    return false;
  }
}

/**
 * Answer one question about `input.root` (or the current repository). Every
 * pre-flight failure is a `FAIL reason:` block; once a session exists the
 * result is always a rendered research block.
 */
export async function research(input: ResearchInput, ctx: ResearchContext): Promise<string> {
  let root: string;
  try {
    root = callRoot(input.root);
  } catch (err) {
    return failBlock((err as Error).message);
  }

  let route: Route;
  try {
    const gate = consentGate(root, ctx.provider.provider);
    if (gate.kind === "block") return renderConsent(gate.record);
    if (gate.kind === "fail") return failBlock(gate.reason);
    route = gate.route;
  } catch (err) {
    return failBlock((err as Error).message);
  }

  const question = input.question.trim();
  if (question.length === 0) return failBlock("a research question is required");

  const resolved = resolveScope(root, input.paths);
  if ("fail" in resolved) return failBlock(resolved.fail);
  const { scope } = resolved;

  let config: Config;
  try {
    config = loadConfig(root);
  } catch (err) {
    return failBlock((err as Error).message);
  }

  if (!hasCommits(root)) return failBlock("the repository has no commits; commit the current tree first");
  const operation = operationInProgress(root);
  if (operation !== undefined) return failBlock(`${operation} in ${root}; finish it first`);

  const maxWords = wordCap(input.max_words);
  let engine: Engine;
  try {
    engine = await ctx.engineFor(route);
  } catch (err) {
    return failBlock((err as Error).message);
  }

  const release = engine.hold();
  try {
    return await runResearch({ root, question, scope, maxWords, config, route, engine, ctx });
  } finally {
    release();
  }
}

type RunInput = {
  root: string;
  question: string;
  scope: string[];
  maxWords: number;
  config: Config;
  route: Route;
  engine: Engine;
  ctx: ResearchContext;
};

async function runResearch(run: RunInput): Promise<string> {
  const { root, config, route, engine, ctx } = run;
  const { id, dir } = researchDir(root, ctx.ids);
  const writer = new RecordWriter(dir, ctx.clock);

  let worktree: Worktree;
  try {
    worktree = createWorktree(root, id, config.link_dirs);
  } catch (err) {
    return failBlock(`cannot create the research worktree: ${(err as Error).message}`);
  }

  const requested = route.research ?? route.implement;
  const routed = chain(requested, route.researchFallbacks);
  const commands = new Set<string>();
  const files = new Set<string>();
  let session: EngineSession | undefined;
  let totals: Totals | undefined;
  let parsed: Answer | undefined;
  let partial = false;
  let budget: string | undefined;
  let failure: string | undefined;
  let cleanupError: string | undefined;
  let turns = 0;
  let capped = false;
  const capAbort = new AbortController();

  const onEvent = (event: EngineEvent): void => {
    writer.event(redacted(event));
    if (event.type !== "tool") return;
    const tool = event.tool.toLowerCase();
    if (event.status === "running" && event.turn > turns) {
      turns = event.turn;
      if (config.limits.max_turns > 0 && turns > config.limits.max_turns && !capped) {
        capped = true;
        capAbort.abort();
      }
      try {
        ctx.progress(turns, `research turn ${turns} tool ${event.tool}`);
      } catch {
        // A broken progress sink never fails research.
      }
    }
    const command = /bash|shell/.test(tool) ? toolText(event.input, ["command"]) : undefined;
    if (command !== undefined) for (const part of checkAllows(command)) commands.add(part);
    const file = tool === "read" ? toolText(event.input, ["filePath", "file_path", "path"]) : undefined;
    if (file !== undefined) files.add(file);
  };

  try {
    const rules = researchRuleset({
      scripts: projectScripts(worktree.path).scripts,
      allowCommands: config.allow_commands,
    });
    session = await engine.start({
      directory: worktree.path,
      model: requested,
      agent: "research",
      rules,
      onEvent,
      ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
    });

    const first = await runRouted(session, promptFor(run.question, run.scope, run.maxWords), routed, ctx.provider.provider, undefined, capAbort.signal);
    let text = first.text;
    if (capped) {
      partial = true;
      if (ctx.signal?.aborted !== true) {
        const recovered = await recoverPartial(session, routed, run);
        if (recovered.text.trim().length > 0) text = recovered.text;
      }
    } else if (first.budget !== undefined) {
      budget = first.budget;
    } else if (first.provider !== undefined) {
      failure = first.provider;
    } else if (first.error !== undefined) {
      failure = first.error;
    }

    try {
      totals = session.totals();
    } catch {
      totals = undefined;
    }

    parsed = parseAnswer(text, root, run.scope, run.maxWords);
    if (parsed !== undefined) {
      parsed = { ...verifyRepro(parsed, [...commands]), partial: partial || parsed.partial };
    } else if (budget === undefined && failure === undefined) {
      failure = capped ? "the turn cap was reached before the worker answered" : "the worker returned no answer";
    }
  } catch (err) {
    failure = (err as Error).message;
  } finally {
    try {
      await engine.release(worktree.path);
    } catch {
      // Releasing engine state is best effort.
    }
    try {
      removeWorktree(root, worktree);
    } catch (err) {
      cleanupError = (err as Error).message;
    }
  }

  const status: ResearchStatus =
    budget !== undefined
      ? "BUDGET"
      : failure !== undefined
        ? "FAIL"
        : (parsed?.status ?? "UNSURE");
  const partialFlag = partial || parsed?.partial === true;
  const record: ResearchRecord = {
    format: "claude-local-driver/1",
    job: id,
    status,
    ...(partialFlag ? { partial: true } : {}),
    filesRead: files.size,
    usage: {
      turns: totals?.turns ?? turns,
      ...(totals?.calls === undefined ? {} : { calls: totals.calls }),
      costUsd: totals?.usage.costUsd ?? 0,
    },
    models: { requested: modelName(routed.first), final: modelName(routed.current) },
    answer: parsed?.answer ?? "",
    refs: parsed?.refs ?? [],
    ...(parsed?.repro === undefined ? {} : { repro: parsed.repro }),
    ...(parsed?.deadEnds === undefined ? {} : { deadEnds: parsed.deadEnds }),
    ...(parsed === undefined ? {} : { confidence: parsed.confidence }),
    ...((budget ?? failure) === undefined ? {} : { reason: budget ?? failure }),
    ...(cleanupError === undefined ? {} : { cleanupError }),
    ...(cleanupError === undefined
      ? {}
      : { worktree: relative(root, worktree.path).replace(/\\/g, "/") }),
    unlanded: unlandedJobs(root),
  };

  const text = renderResearch(record);
  writeJsonAtomic(join(dir, "research.json"), record);
  writeTextAtomic(join(dir, "result.txt"), `${text}\n`);
  if (status === "ANSWER") writer.gzipEvents();
  return text;
}

function redacted(event: EngineEvent): EngineEvent {
  try {
    return JSON.parse(redact(JSON.stringify(event))) as EngineEvent;
  } catch {
    return event;
  }
}

function recoverPartial(
  session: EngineSession,
  routed: Chain,
  run: RunInput,
): Promise<TurnResult> {
  const stop = new AbortController();
  const timer = run.ctx.clock.setTimeout(() => stop.abort(), PARTIAL_MS);
  timer.unref?.();
  const model = routed.current === routed.first ? undefined : routed.current;
  return session
    .prompt(`${PARTIAL_PROMPT}\n\n${BRIEF_FORMAT}`, {
      ...(model === undefined ? {} : { model }),
      interrupt: stop.signal,
      afterStop: true,
    })
    .finally(() => timer.cancel());
}

