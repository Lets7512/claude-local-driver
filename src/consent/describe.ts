import type { ProviderId, Route } from "../domain.js";
import { loadConfig } from "../config/index.js";
import { providerLabel } from "../providers/index.js";
import { effectiveModels, foreignModels, fullRoute, modelName, presetOf } from "../routing/index.js";

/** The preset that governs this repository right now; `custom` for a local endpoint. */
export function presetHere(provider: ProviderId, cwd = process.cwd()): string {
  const config = loadConfig(cwd);
  const detected = presetOf(
    provider,
    effectiveModels(provider, { preset: config.preset, models: config.models }),
  );
  // Identical presets (cheapest and balanced often are) resolve to `balanced`; the chosen one stands.
  return detected === "custom" || config.preset === undefined ? detected : config.preset;
}

/** The model that fills a role once foreign names are dropped. */
function roleModel(role: string, route: Route): string {
  switch (role) {
    case "escalation":
      return route.escalation === undefined ? "no escalation model" : modelName(route.escalation);
    case "research":
      return modelName(route.research ?? route.implement);
    case "fallback":
      return route.fallbacks.length === 0
        ? "no fallback model"
        : route.fallbacks.map(modelName).join(", ");
    case "medium":
      return modelName(route.medium ?? route.implement);
    case "hard":
      return modelName(route.hard ?? route.implement);
    default:
      return modelName(route.implement);
  }
}

/**
 * One warning line per configured model that belongs to another provider, naming the
 * model that actually runs in its place.
 */
export function modelWarnings(provider: ProviderId, root = process.cwd()): string[] {
  const config = loadConfig(root);
  const route = fullRoute(
    provider,
    effectiveModels(provider, { preset: config.preset, models: config.models }),
  );
  return foreignModels(provider, config.models).map(
    (entry) =>
      `${entry.role}: ${entry.name} is not a ${providerLabel(provider)} model; ` +
      `${roleModel(entry.role, route)} runs instead`,
  );
}
