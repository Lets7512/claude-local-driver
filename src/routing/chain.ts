import type { Chain, EngineSession, ModelRef, ProviderId, ProviderLimit, TurnResult } from "../domain.js";
import { providerLabel } from "../providers/index.js";
import { capUse } from "./ledger.js";
import { modelName } from "./models.js";

/** A role's model chain within one job: the first model, the one running now, and what was hit. */
export function chain(first: ModelRef, fallbacks: ModelRef[]): Chain {
  return { first, current: first, rest: [...fallbacks], limits: [], used: [] };
}

const RETRY = "The previous attempt hit a provider capacity error. Continue the current step from where it left off.";
const CONTINUE = "The previous model hit a usage limit and was stopped. Continue the current step from where it left off.";

/** A provider error worth retrying: an overload, a rate limit, a timeout, or a 5xx. Auth errors are not. */
const TRANSIENT = /overloaded|at capacity|rate limit|too many requests|timed? ?out|try again|temporar|upstream request failed|ECONN|socket hang up|fetch failed/i;

function isTransient(result: Pick<TurnResult, "error" | "httpStatus">): boolean {
  const status = result.httpStatus;
  return (
    status === 408 ||
    status === 429 ||
    (status !== undefined && status >= 500) ||
    (result.error !== undefined && TRANSIENT.test(result.error))
  );
}

/** The BUDGET reason once every allowed model is limited, quoting the earliest reset the provider gave. */
export function exhausted(provider: ProviderId, limits: ProviderLimit[]): string {
  const ids = [...new Set(limits.map((limit) => limit.model.slice(limit.model.indexOf("/") + 1)))].join(", ");
  // A next only seconds away is the engine's backoff without a retry-after, not a provider reset.
  const resets = limits
    .map((limit) => limit.next)
    .filter((next) => Number.isFinite(next) && next > Date.now() + 60_000);
  const earliest = resets.length > 0 ? Math.min(...resets) : undefined;
  const last = limits.at(-1);
  const when = earliest === undefined ? (last?.message ?? "unknown reset") : `~${clock(earliest)}`;
  const go = limits.find((limit) => limit.reason === "account_rate_limit" || limit.reason === "free_tier_limit");
  if (go) {
    const window =
      go.reason === "free_tier_limit"
        ? "free tier"
        : (go.message.match(/^(.+?) usage limit reached/i)?.[1]?.toLowerCase() ?? "usage");
    return `Go ${window} window exhausted for ${ids} (resets ${when})`;
  }
  return `${providerLabel(provider)} rate limit on every allowed model: ${ids} (retry ${when})`;
}

/** Local time as HH:MM, with the date in front when it is not today. */
export function clock(ms: number): string {
  const date = new Date(ms);
  const hhmm = date.toTimeString().slice(0, 5);
  return date.toDateString() === new Date().toDateString()
    ? hhmm
    : `${date.toLocaleDateString("en-US", { month: "short", day: "numeric" })} ${hhmm}`;
}

/**
 * One prompt on the chain's current model. On a provider limit the worker has already aborted the
 * session, so the same session continues on the next fallback. A transient error is retried once in
 * a rotated session, then returns `provider`: the user chooses, there is no silent fallback.
 *
 * With `escalation`, the prompt runs on that model alone: its limit is returned as-is, never fallen
 * back from, and a transient error is not retried.
 */
export async function runRouted(
  session: Pick<EngineSession, "prompt" | "rotate">,
  prompt: string,
  c: Chain,
  provider: ProviderId,
  escalation?: ModelRef,
  interrupt?: AbortSignal,
): Promise<TurnResult & { budget?: string; provider?: string }> {
  // the first model is the session's own; once moved, every prompt names the fallback explicitly
  const target = (): ModelRef | undefined =>
    escalation ?? (c.current === c.first ? undefined : c.current);
  const run = (text: string): Promise<TurnResult> => {
    const model = target();
    return model === undefined
      ? session.prompt(text, { interrupt })
      : session.prompt(text, { model, interrupt });
  };

  let text = prompt;
  let result = await run(text);
  if (escalation !== undefined && result.limit !== undefined) c.limits.push(result.limit);

  while (escalation === undefined) {
    if (isTransient(result)) {
      // The engine's own retries are past, and Go pins a session to one backend cell: retry once in
      // a rotated session, then leave the choice to the user.
      if (await session.rotate()) result = await run(RETRY);
      if (isTransient(result)) {
        const others = c.rest.length > 0 ? c.rest.map((model) => model.id).join(", ") : "none";
        const why =
          result.error ?? (result.httpStatus === undefined ? "no error detail" : `HTTP ${result.httpStatus}`);
        return {
          ...result,
          provider: `${c.current.id} is failing (last error: ${why.slice(0, 120)}); other models: ${others}`,
        };
      }
    }
    if (result.limit === undefined) break;
    c.limits.push(result.limit);
    const next = c.rest.shift();
    if (next === undefined) return { ...result, budget: exhausted(provider, c.limits) };
    c.current = next;
    c.used.push(modelName(next));
    text = CONTINUE;
    result = await run(text);
  }

  if (provider === "openrouter" && result.httpStatus === 402) {
    return { ...result, budget: "OpenRouter credits exhausted" };
  }
  return result;
}

/**
 * Why the escalation attempt is skipped, as its `tried:` line, or undefined to run it: not allowed
 * by consent, limited earlier in this job, or at `skipAt` of a tracked cap.
 */
export function escalationSkip(
  escalation: ModelRef | undefined,
  c: Chain,
  skipAt: number,
  spent: Record<string, number>,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (escalation === undefined && c.first.providerID === "local") {
    return "esc: skipped, no escalation model for the local server (set models.escalation, or allow it with /claude-local-driver:allow)";
  }
  if (escalation === undefined) return "esc: skipped, the escalation model is not allowed by this repo's consent";
  const name = modelName(escalation);
  if (c.limits.some((limit) => limit.model === name)) {
    return `esc: skipped, ${escalation.id} hit its usage limit in this job`;
  }
  const use = capUse(name, spent[name] ?? 0, env);
  if (use !== undefined && use.used >= skipAt) {
    return `esc: skipped, ${escalation.id} at ${Math.round(use.used * 100)}% of its tracked ${use.window} cap ($${use.capUsd.toFixed(2)})`;
  }
  return undefined;
}
