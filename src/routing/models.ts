import type { ModelRef, ModelsConfig, ProviderId } from "../domain.js";
import { DriverError } from "../domain.js";
import { localServer, ollamaEndpoint } from "../config/index.js";
import { LOGIN_COMMAND } from "../providers/index.js";

/** One provider's default role models: each list is the role's model followed by its fallbacks. */
export type RoleDefaults = {
  implement: string[];
  research: string[];
  escalation?: string;
};

/**
 * Default models per provider and role, ported from upstream (verified against OpenCode 1.19.0's
 * bundled catalog and the providers' public model lists). The custom endpoint and a local Ollama
 * have no catalog to default from, so they use `localRoles` / `ollamaRoles` instead.
 */
export const ROLES: Record<Exclude<ProviderId, "local">, RoleDefaults> = {
  ollama: {
    implement: ["deepseek-v4.1-flash:cloud", "glm-5.3-flash:cloud", "qwen3.7-plus:cloud"],
    research: ["qwen3.8-flash:cloud", "deepseek-v4.1-flash:cloud"],
    escalation: "glm-5.3:cloud",
  },
  "opencode-go": {
    implement: ["deepseek-v4.1-flash", "qwen3.7-plus", "glm-5.3", "kimi-k3"],
    research: ["qwen3.8-flash", "deepseek-v4.1-flash"],
    escalation: "deepseek-v4-pro",
  },
  openrouter: {
    implement: ["deepseek/deepseek-v4.1-flash", "qwen/qwen3.7-plus", "z-ai/glm-5.3", "moonshotai/kimi-k3"],
    research: ["qwen/qwen3.8-flash", "deepseek/deepseek-v4.1-flash"],
    escalation: "z-ai/glm-5.3-flash",
  },
  opencode: {
    implement: ["deepseek-v4.1-flash", "glm-5.3", "kimi-k3"],
    research: ["qwen3.8-flash", "deepseek-v4.1-flash"],
    escalation: "deepseek-v4-pro",
  },
  deepseek: { implement: ["deepseek-flash"], research: ["deepseek-flash"], escalation: "deepseek-v4-pro" },
  commandcode: {
    implement: ["deepseek/deepseek-v4.1-flash"],
    research: ["deepseek/deepseek-v4.1-flash"],
    escalation: "deepseek/deepseek-v4-pro",
  },
};

/**
 * A custom endpoint's roles: its configured model implements and researches. There is no stronger
 * model to escalate to, and no fallbacks: the server has no provider rate limits. `models.escalation`
 * can still name one (for example a second model behind the same gateway).
 */
export function localRoles(env: NodeJS.ProcessEnv = process.env): RoleDefaults {
  const local = localServer(env);
  if (!local) throw new DriverError("CONFIG_INVALID", `no local server configured; run ${LOGIN_COMMAND}`);
  return { implement: [local.model], research: [local.model] };
}

/**
 * A local Ollama's roles: its configured model implements and researches, like the custom endpoint.
 * The cloud endpoint uses `ROLES.ollama` instead.
 */
export function ollamaRoles(env: NodeJS.ProcessEnv = process.env): RoleDefaults {
  const ollama = ollamaEndpoint(env);
  if (!ollama) throw new DriverError("CONFIG_INVALID", `no Ollama endpoint configured; run ${LOGIN_COMMAND}`);
  if (ollama.endpoint === "cloud") return ROLES.ollama;
  const model = ollama.model;
  if (!model) throw new DriverError("CONFIG_INVALID", `no Ollama model configured; run ${LOGIN_COMMAND}`);
  return { implement: [model], research: [model] };
}

/** `login`'s worker-model presets; a role a preset leaves out keeps the provider defaults. */
export const PRESET_NAMES = ["cheapest", "balanced", "strongest"] as const;
export type Preset = (typeof PRESET_NAMES)[number];

/**
 * A named `models` per provider. `balanced` is the default route. A custom endpoint, and Ollama on
 * this machine, have none: their one configured model is the route.
 */
export const PRESETS: Record<Exclude<ProviderId, "local">, Record<Preset, ModelsConfig>> = {
  ollama: {
    cheapest: { implement: "ollama/deepseek-v4.1-flash:cloud" },
    balanced: { implement: "ollama/deepseek-v4.1-flash:cloud" },
    strongest: { implement: "ollama/glm-5.3:cloud" },
  },
  "opencode-go": {
    cheapest: { implement: "opencode-go/deepseek-v4.1-flash" },
    balanced: { implement: "opencode-go/deepseek-v4.1-flash" },
    strongest: { implement: "opencode-go/glm-5.3", medium: "opencode-go/glm-5.3" },
  },
  opencode: {
    cheapest: { implement: "opencode/deepseek-v4.1-flash" },
    balanced: { implement: "opencode/deepseek-v4.1-flash" },
    strongest: { implement: "opencode/glm-5.3", medium: "opencode/glm-5.3" },
  },
  openrouter: {
    cheapest: { implement: "openrouter/deepseek/deepseek-v4.1-flash" },
    balanced: { implement: "openrouter/deepseek/deepseek-v4.1-flash" },
    strongest: { implement: "openrouter/z-ai/glm-5.3", medium: "openrouter/z-ai/glm-5.3" },
  },
  deepseek: {
    cheapest: { implement: "deepseek/deepseek-flash" },
    balanced: { implement: "deepseek/deepseek-flash" },
    strongest: { implement: "deepseek/deepseek-v4-pro" },
  },
  commandcode: {
    cheapest: { implement: "commandcode/deepseek/deepseek-v4.1-flash" },
    balanced: { implement: "commandcode/deepseek/deepseek-v4.1-flash" },
    strongest: { implement: "commandcode/deepseek/deepseek-v4-pro" },
  },
};

export { DIFFICULTIES } from "../domain.js";
export type { Difficulty, ModelsConfig } from "../domain.js";

/** A model's config name: `provider/model`, the key of `models` and the spend ledger. */
export const modelName = (model: ModelRef): string => `${model.providerID}/${model.id}`;

/** Distinct models, keeping the first occurrence and dropping absent slots. */
export function uniqueModels(models: readonly (ModelRef | undefined)[]): ModelRef[] {
  const seen = new Set<string>();
  const kept: ModelRef[] = [];
  for (const model of models) {
    if (!model) continue;
    const name = modelName(model);
    if (seen.has(name)) continue;
    seen.add(name);
    kept.push(model);
  }
  return kept;
}
