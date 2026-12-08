import type { ProviderId } from "../domain.js";

export type ProviderDefinition = {
  id: ProviderId;
  label: string;
};

/**
 * Fixed display and preference order. Every scan over providers keeps this
 * order, so two machines with the same state always pick the same provider.
 */
export const PROVIDERS: readonly ProviderDefinition[] = [
  { id: "opencode-go", label: "OpenCode Go" },
  { id: "openrouter", label: "OpenRouter" },
  { id: "deepseek", label: "DeepSeek" },
  { id: "ollama", label: "Ollama" },
  { id: "commandcode", label: "Command Code" },
  { id: "opencode", label: "OpenCode Zen" },
  { id: "local", label: "Custom endpoint" },
];

const LABELS = new Map<ProviderId, string>(PROVIDERS.map((entry) => [entry.id, entry.label]));

/** Human-readable name for a provider id. */
export function providerLabel(id: ProviderId): string {
  return LABELS.get(id) ?? id;
}

/** The command that saves a login and writes the provider blocks. */
export const LOGIN_COMMAND = "npx -y --allow-git=all github:Lets7512/claude-local-driver login";

/** The exact `FAIL` line returned when no worker provider is usable. */
export const NO_PROVIDER = `FAIL reason: no worker provider; run ${LOGIN_COMMAND}`;
