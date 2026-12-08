import {
  type Consent,
  type ConsentRecord,
  type ModelRef,
  type ProviderId,
  type Route,
} from "../domain.js";
import { localServer, ollamaConfig } from "../config/index.js";
import { providerLabel } from "../providers/index.js";
import { modelName, routeModels } from "../routing/index.js";
import { currentRoute, readConsent, repoName, routeMoved } from "./store.js";

export type Gate =
  | { kind: "block"; record: ConsentRecord }
  | { kind: "fail"; reason: string }
  | { kind: "route"; route: Route };

const ALLOW_COMMAND = "/claude-local-driver:allow";

/** Whether this consent lets a model run at all. `zdr-only` filters no ids; OpenRouter adds zdr. */
function allows(consent: Consent, model: ModelRef): boolean {
  if (model.providerID !== consent.provider) return false;
  if (consent.mode !== "models") return true;
  return (consent.models ?? []).includes(modelName(model));
}

/** Route every model through a zero-data-retention upstream. */
function withZdr(model: ModelRef): ModelRef {
  const options = model.options ?? {};
  const existing = options["provider"];
  const provider = typeof existing === "object" && existing !== null ? existing : {};
  return {
    ...model,
    options: { ...options, provider: { ...provider, zdr: true } },
  };
}

function filterRoute(consent: Consent, full: Route): Route | undefined {
  if (!allows(consent, full.implement)) return undefined;

  const implement = full.implement;
  const escalation =
    full.escalation !== undefined && allows(consent, full.escalation) ? full.escalation : undefined;
  const fallbacks = full.fallbacks.filter(
    (model) =>
      allows(consent, model) &&
      modelName(model) !== modelName(implement) &&
      (escalation === undefined || modelName(model) !== modelName(escalation)),
  );

  const medium =
    full.medium !== undefined && allows(consent, full.medium) ? full.medium : undefined;
  const hard = full.hard !== undefined && allows(consent, full.hard) ? full.hard : undefined;

  // Research keeps its own chain; when none of it survives, it runs the implement chain.
  const ownResearch =
    full.research !== undefined && allows(consent, full.research) ? full.research : undefined;
  const ownResearchFallbacks = full.researchFallbacks.filter((model) => allows(consent, model));
  let research = ownResearch;
  let researchFallbacks = ownResearchFallbacks;
  if (research === undefined && ownResearchFallbacks.length > 0) {
    research = ownResearchFallbacks[0];
    researchFallbacks = ownResearchFallbacks.slice(1);
  } else if (research === undefined) {
    research = implement;
    researchFallbacks = [...fallbacks];
  }

  const route: Route = { implement, fallbacks, research, researchFallbacks };
  if (escalation !== undefined) route.escalation = escalation;
  if (medium !== undefined) route.medium = medium;
  if (hard !== undefined) route.hard = hard;
  return route;
}

/**
 * Resolve this repository's route under its stored consent. Runs before any job, worktree,
 * engine boot or provider call.
 */
export function consentGate(root: string, provider: ProviderId): Gate {
  const full = currentRoute(root, provider);
  const consent = readConsent(root);
  if (consent === undefined || consent.provider !== provider || routeMoved(root, consent)) {
    return { kind: "block", record: consentRecord(root, provider, full) };
  }
  const filtered = filterRoute(consent, full);
  if (filtered === undefined) {
    return {
      kind: "fail",
      reason:
        `no ${provider} implement model allowed by consent mode "${consent.mode}"; ` +
        `widen it and run ${ALLOW_COMMAND}`,
    };
  }
  if (provider === "openrouter" && consent.mode === "zdr-only") {
    return { kind: "route", route: zdrRoute(filtered) };
  }
  return { kind: "route", route: filtered };
}

function zdrRoute(route: Route): Route {
  const next: Route = {
    implement: withZdr(route.implement),
    fallbacks: route.fallbacks.map(withZdr),
    researchFallbacks: route.researchFallbacks.map(withZdr),
  };
  if (route.escalation !== undefined) next.escalation = withZdr(route.escalation);
  if (route.research !== undefined) next.research = withZdr(route.research);
  if (route.medium !== undefined) next.medium = withZdr(route.medium);
  if (route.hard !== undefined) next.hard = withZdr(route.hard);
  return next;
}

function sendLine(provider: ProviderId, full: Route): string {
  const names = routeModels(full).map(modelName).join(", ");
  if (provider === "openrouter") {
    return `OpenRouter picks the upstream per request: ${names}; data collection is denied`;
  }
  if (provider === "ollama") {
    if (ollamaConfig()?.endpoint === "local") {
      return `nothing leaves this machine: local Ollama serves ${names}`;
    }
    return `Ollama Cloud: ${names}`;
  }
  if (provider === "local") {
    const endpoint = localServer()?.base_url ?? "an unset endpoint";
    return `custom endpoint ${endpoint}: ${names}`;
  }
  return `${providerLabel(provider)}: ${names}`;
}

function retentionLine(provider: ProviderId, full: Route): string {
  if (provider === "openrouter") {
    return "upstream-dependent: zero retention is up to the upstream OpenRouter selects";
  }
  if (provider === "ollama") {
    return ollamaConfig()?.endpoint === "local"
      ? "no remote retention: the model runs on this machine"
      : "Ollama Cloud: retention terms not stated";
  }
  if (provider === "local") {
    const endpoint = localServer()?.base_url ?? "an unset endpoint";
    return `up to the endpoint ${endpoint}`;
  }
  const names = routeModels(full).map(modelName);
  return `per model: ${names
    .map((name) =>
      provider === "opencode-go" && /deepseek|qwen/i.test(name)
        ? `${name} zero retention`
        : `${name} retention not stated`,
    )
    .join(", ")}`;
}

/** The CONSENT block's content: what leaves the repository and how to approve it. */
export function consentRecord(root: string, provider: ProviderId, full: Route): ConsentRecord {
  return {
    repo: repoName(root),
    send: sendLine(provider, full),
    retention: retentionLine(provider, full),
    approve: `run ${ALLOW_COMMAND} to approve`,
  };
}
