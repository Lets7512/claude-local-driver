import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
/**
 * Fixed display and preference order. Every scan over providers keeps this
 * order, so two machines with the same state always pick the same provider.
 */
export const PROVIDERS = [
    { id: "opencode-go", label: "OpenCode Go" },
    { id: "openrouter", label: "OpenRouter" },
    { id: "deepseek", label: "DeepSeek" },
    { id: "ollama", label: "Ollama" },
    { id: "commandcode", label: "Command Code" },
    { id: "opencode", label: "OpenCode Zen" },
    { id: "local", label: "Custom endpoint" },
];
const LABELS = new Map(PROVIDERS.map((entry) => [entry.id, entry.label]));
/** Human-readable name for a provider id. */
export function providerLabel(id) {
    return LABELS.get(id) ?? id;
}
function localLoginCommand() {
    const cli = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", "cli.mjs");
    if (existsSync(cli)) {
        const quoted = /\s/.test(cli) ? `"${cli}"` : cli;
        return `node ${quoted} login`;
    }
    return "claude-local-driver login";
}
/** The command that saves a login and writes the provider blocks, pointing at the installed plugin. */
export const LOGIN_COMMAND = localLoginCommand();
/** The exact `FAIL` line returned when no worker provider is usable. */
export const NO_PROVIDER = `FAIL reason: no worker provider; run ${LOGIN_COMMAND} or /claude-local-driver:locallm`;
//# sourceMappingURL=registry.js.map