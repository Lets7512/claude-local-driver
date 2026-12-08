import { basename, join } from "node:path";
import { isPlainObject, loadConfig, localServer, ollamaConfig } from "../config/index.js";
import {
  PROVIDER_IDS,
  type Consent,
  type ProviderId,
  type Route,
} from "../domain.js";
import { effectiveModels, fullRoute, modelName, routeModels } from "../routing/index.js";
import { ensureDir, readJsonFile, writeJsonAtomic } from "../util/atomic.js";

/** Providers whose upstream is picked per request, so the approved route is pinned. */
const ROUTE_CHECKED: readonly ProviderId[] = ["openrouter", "local", "ollama"];
const MODES: readonly Consent["mode"][] = ["all", "zdr-only", "models"];

const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry): entry is string => typeof entry === "string");

function parseConsent(raw: unknown): Consent | undefined {
  if (!isPlainObject(raw)) return undefined;
  const { mode, provider, models, route, approvedAt } = raw;
  if (typeof mode !== "string" || !(MODES as readonly string[]).includes(mode)) return undefined;
  if (typeof provider !== "string" || !(PROVIDER_IDS as readonly string[]).includes(provider)) return undefined;
  if (typeof approvedAt !== "string") return undefined;
  if (models !== undefined && !isStringList(models)) return undefined;
  if (route !== undefined && !isStringList(route)) return undefined;
  return {
    mode: mode as Consent["mode"],
    provider: provider as ProviderId,
    ...(models === undefined ? {} : { models }),
    ...(route === undefined ? {} : { route }),
    approvedAt,
  };
}

export function consentPath(root: string): string {
  return join(root, ".claude-local-driver", "consent.json");
}

/** The stored consent for this repository, or `undefined` when absent or damaged. */
export function readConsent(root: string): Consent | undefined {
  return parseConsent(readJsonFile<unknown>(consentPath(root)));
}

/** The route this repository resolves to right now, before consent filtering. */
export function currentRoute(root: string, provider: ProviderId): Route {
  const config = loadConfig(root);
  return fullRoute(
    provider,
    effectiveModels(provider, { preset: config.preset, models: config.models }),
  );
}

/** A local endpoint's address, which is part of what a user approved. */
function endpointOf(provider: ProviderId): string | undefined {
  if (provider === "local") return localServer()?.base_url;
  if (provider === "ollama" && ollamaConfig()?.endpoint === "local") {
    return ollamaConfig()?.base_url;
  }
  return undefined;
}

/** The route as stable strings; local endpoints carry the address they point at. */
export function routeNames(provider: ProviderId, route: Route): string[] {
  const endpoint = endpointOf(provider);
  return routeModels(route).map((model) => {
    const name = modelName(model);
    return endpoint === undefined ? name : `${name}@${endpoint}`;
  });
}

export function writeConsent(root: string, consent: Consent): void {
  const next: Consent = {
    mode: consent.mode,
    provider: consent.provider,
    approvedAt: consent.approvedAt,
  };
  if (consent.models !== undefined) next.models = [...consent.models];
  if (consent.mode !== "models") {
    next.route = routeNames(consent.provider, currentRoute(root, consent.provider));
  }
  const path = consentPath(root);
  ensureDir(join(root, ".claude-local-driver"));
  writeJsonAtomic(path, next);
}

/**
 * Approve the route the repository resolves to now, keeping the consent's mode and
 * provider. Used after the user re-runs the approval after a move.
 */
export function acceptRoute(root: string): Consent | undefined {
  const consent = readConsent(root);
  if (!consent) return undefined;
  writeConsent(root, { ...consent, approvedAt: new Date().toISOString() });
  return readConsent(root);
}

/**
 * Whether the approved route no longer matches. Only OpenRouter, a custom endpoint and a
 * local Ollama have a route chosen per request; the other providers run a fixed table.
 */
export function routeMoved(root: string, consent: Consent): boolean {
  if (consent.route === undefined || consent.route.length === 0) return false;
  if (!ROUTE_CHECKED.includes(consent.provider)) return false;
  if (consent.provider === "ollama" && ollamaConfig()?.endpoint !== "local") return false;
  const now = routeNames(consent.provider, currentRoute(root, consent.provider));
  return now.length !== consent.route.length || now.some((name, index) => name !== consent.route?.[index]);
}

/** Repositories are identified by their directory name in a consent record. */
export function repoName(root: string): string {
  return basename(root) || root;
}
