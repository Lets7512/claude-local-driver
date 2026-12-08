/**
 * The generated OpenCode configuration: agent prompts, the finish tool, the secrets
 * plugin, the config directory layout, and the `opencode.json` that declares any
 * provider OpenCode's bundled catalog does not know.
 *
 * Nothing here reads or writes a key: local endpoints receive `{env:}`/`{file:}`
 * references, and login-backed providers keep their key in OpenCode's store.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DriverError, type LocalServer, type OllamaConfig, type Provider, type Route } from "../domain.js";
import { localServer, ollamaEndpoint } from "../config/index.js";
import { modelName, routeModels } from "../routing/index.js";
import { OPENCODE_PIN } from "./binary.js";

export const WORKER_AGENT = "claude-local-driver-worker";
export const RESEARCH_AGENT = "claude-local-driver-research";

export const WORKER_PROMPT = `---
description: claude-local-driver worker. Implements plan steps in an isolated git worktree.
mode: primary
---
You implement the plan step marked >>> CURRENT STEP(S), in this repository, by editing files yourself.
- Stay within the step's files: and make precise edits. If you must edit anything else, report it under risks.
- Explore in as few calls as you can: read whole files, send several reads or searches in one message, combine read commands with \`;\`, and search with \`rg\` (grep is not available in this sandbox). Stop exploring as soon as you know which files to change, then make the change; read more only when an edit or a test needs it.
- Never install packages or run install commands. If the step needs a package that is not installed, ask with the question tool, worded exactly: step needs package <name>@<range> (not installed). Install it in the main checkout, then reply "installed", or reply "no" to proceed without. Options: installed, no.
- Never touch .git, .env* files or lockfiles. Never commit.
- If the step is ambiguous or conflicts with its dont:, ask with the question tool instead of guessing.
- When a Source section is given (the user's request or the issue, verbatim), the step is someone's reading of it: check the step against the source before you start. Implement the step as written, but name every point where they disagree (a direction, an order, a value, an approach the source prefers) in finish's disagree. When the source names a preferred approach or links a fix, implement that one and say so in summary.
- If the step fixes a bug or a wrong behaviour, make the fix as soon as you know it, then write a small test that shows the problem and run it with the same command the step's checks use. Do not try to make the test fail yourself, and never undo the fix to check: the server runs your test against the original code after you finish. Before writing it, list every case the step or Source names or implies (each type, value, order or boundary mentioned; empty, zero, negative, infinite or missing inputs where they apply) and cover each listed case in the test; name any case you left out under missing. When the step names the exact change (the file and the code), make that change first, then write the test. Keep the test in the change, and run it with the same command the step's checks use (e.g. its test runner plus the test file or id).
- Never remove or revert a fix because its test does not fail on the old code. The reproduction test asserts the exact values, order and types the source or step states or implies. "Does not crash" or "contains X" is not enough when the expected value is known.
- A command denied by policy is not allowed in this sandbox: a second denial of the same command means stop, do not try variants (quoting, cd, env, other runners); finish and name it under missing.
- Before running a command that is not a basic read or the step's checks, say in one sentence why you need it; the user may be asked to allow it.
- When done, call the finish tool exactly once, last: summary (at most 160 chars), risks, review (path:start-end, max 5), missing, repro (the command that runs your reproduction test, "none: <why>" if you could not reproduce it, "n/a" if the step is not a fix), disagree (where the step and the source disagree, or "none").
- If you cannot call finish, end your last message with a fenced claude-local-driver-result block holding the same fields.
`;

/** The research worker reports in its final text, not a custom tool: its ruleset stays read-only. */
export const RESEARCH_PROMPT = `---
description: claude-local-driver research worker. Answers questions about this repository, read-only.
mode: primary
---
You answer one question about the code in this repository. You are read-only: you can read, grep, glob and list, nothing else (no edits, no commands, no questions, no web).
- Answer from the code itself, never from memory. Cite what you state as path:line or path:start-end, paths relative to the repository root.
- Stay within the scope and the word limit you are given.
- End your last message with exactly one fenced block:
\`\`\`claude-local-driver-research
status: answer | unsure (the code does not settle the question) | partial (you were stopped before finishing; this is what you found so far)
confidence: high (seen directly in code) | medium (inferred) | low (a guess)
refs: src/a.ts:18-42, src/b.ts:31
answer:
<your answer, in prose, within the word limit>
\`\`\`
`;

/**
 * Runs inside OpenCode. Its input is captured from the event stream, so it only has to
 * exist and validate. It imports nothing (OpenCode accepts a plain object with JSON
 * Schema args), so OpenCode has nothing to install.
 */
export const FINISH_TOOL_SOURCE = `export default {
  description: "Report the step as done. Call exactly once, as your last action.",
  args: {
    summary: { type: "string", maxLength: 160, description: "What you did, at most 160 characters" },
    risks: { type: "array", items: { type: "string" }, description: "Assumptions, unverified conditions, edits outside files:" },
    review: { type: "array", items: { type: "string" }, maxItems: 5, description: "Ranges worth a human look, as path:start-end" },
    missing: { type: "array", items: { type: "string" }, description: "Anything the step asked for that you did not do" },
    repro: { type: "string", description: "The exact command that runs your reproduction test (fails on the original code, passes now); 'none: <why>' if you could not reproduce the problem; 'n/a' if the step is not a fix" },
    disagree: { type: "string", description: "Where the step's spec and the Source you were given disagree (direction, order, value, approach), or 'none'" },
  },
  async execute() {
    return "Reported. Stop now.";
  },
};
`;

/**
 * Runs inside OpenCode (Bun), for every session: the ruleset protects the read tool,
 * not grep, so `.env*` result blocks are cut before the model sees them.
 * `.env.example` and `.env.sample` stay visible.
 */
export const SECRETS_PLUGIN = String.raw`const SECRET = /(^|[\\/])\.env(?!\.(example|sample)$)[^\\/]*$/;

export const CheapagSecrets = async () => ({
  "shell.env": async (input, output) => {
    if (process.env.CLD_USER_CONFIG_HOME) output.env.XDG_CONFIG_HOME = process.env.CLD_USER_CONFIG_HOME;
  },
  "tool.execute.after": async (input, output) => {
    if (input.tool !== "grep" || typeof output.output !== "string") return;
    let file = "";
    let hidden = 0;
    const kept = [];
    for (const line of output.output.split("\\n")) {
      const header = line.match(/^(\\S.*):$/);
      if (header) file = header[1];
      else if (line === "") file = "";
      if (SECRET.test(file)) {
        if (header) hidden++;
        continue;
      }
      kept.push(line);
    }
    if (hidden) output.output = kept.join("\\n") + "\\n(" + hidden + " .env file(s) hidden by claude-local-driver)";
  },
});
`;

/** This driver's own OpenCode config home: OpenCode's global folder lives under it, not the user's. */
export function opencodeConfigHome(configDir: string): string {
  return join(dirname(configDir), "opencode-home");
}

/** The server's config environment; the user's real config home stays for the commands the worker runs. */
export function opencodeEnvironment(
  configDir: string,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): Record<string, string> {
  return {
    OPENCODE_CONFIG_DIR: configDir,
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    XDG_CONFIG_HOME: opencodeConfigHome(configDir),
    CLD_USER_CONFIG_HOME: env.XDG_CONFIG_HOME || join(home, ".config"),
  };
}

/**
 * Seeds the install OpenCode would otherwise run in `dir`. A `node_modules` directory
 * and a lock file listing `@opencode-ai/plugin` make it skip that install; neither
 * generated file imports the plugin.
 */
function seedConfigInstall(dir: string): void {
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  writeFileSync(
    join(dir, "package-lock.json"),
    JSON.stringify({
      name: "claude-local-driver-opencode",
      lockfileVersion: 3,
      requires: true,
      packages: { "": { dependencies: { "@opencode-ai/plugin": OPENCODE_PIN } } },
    }),
  );
}

/** Write the agents, finish tool, secrets plugin, config and install seeds into `dir`. */
export function writeConfigDir(dir: string, config: string): void {
  mkdirSync(join(dir, "agents"), { recursive: true });
  mkdirSync(join(dir, "tools"), { recursive: true });
  mkdirSync(join(dir, "plugins"), { recursive: true });
  seedConfigInstall(dir);
  seedConfigInstall(join(opencodeConfigHome(dir), "opencode"));
  writeFileSync(join(dir, "agents", "claude-local-driver-worker.md"), WORKER_PROMPT);
  writeFileSync(join(dir, "agents", "claude-local-driver-research.md"), RESEARCH_PROMPT);
  writeFileSync(join(dir, "tools", "finish.ts"), FINISH_TOOL_SOURCE);
  writeFileSync(join(dir, "plugins", "claude-local-driver-secrets.js"), SECRETS_PLUGIN);
  writeFileSync(join(dir, "opencode.json"), config);
}

const COMMAND_CODE = {
  npm: "@ai-sdk/openai-compatible",
  name: "Command Code",
  options: { baseURL: "https://api.commandcode.ai/provider/v1" },
} as const;

/** Extra inputs a caller may pin so the function never reads the user's files in tests. */
export type OpencodeConfigInputs = {
  env?: NodeJS.ProcessEnv;
  local?: LocalServer;
  ollama?: OllamaConfig;
};

type EndpointBlock = {
  npm: string;
  name: string;
  options: { baseURL: string; apiKey?: string };
  limits: Record<string, unknown>;
};

function endpointBlock(
  name: string,
  baseUrl: string,
  apiKey: string | undefined,
  context: number | undefined,
  output: number | undefined,
  price: { input: number; output: number } | undefined,
): EndpointBlock {
  const limit = context
    ? { limit: { context, output: output ?? Math.min(32_768, Math.floor(context / 4)) } }
    : {};
  const cost = price ? { cost: { input: price.input, output: price.output } } : {};
  return {
    npm: "@ai-sdk/openai-compatible",
    name,
    options: { baseURL: baseUrl, ...(apiKey ? { apiKey } : {}) },
    limits: { ...limit, ...cost },
  };
}

function localBlock(local: LocalServer): EndpointBlock {
  const apiKey = local.api_key_file
    ? `{file:${local.api_key_file}}`
    : local.api_key_env
      ? `{env:${local.api_key_env}}`
      : undefined;
  return endpointBlock("Custom endpoint", local.base_url, apiKey, local.context, local.output, local.price);
}

function ollamaBlock(ollama: OllamaConfig): EndpointBlock {
  const apiKey =
    ollama.endpoint === "cloud" ? `{env:${ollama.api_key_env ?? "OLLAMA_API_KEY"}}` : undefined;
  return endpointBlock("Ollama", ollama.base_url, apiKey, ollama.context, ollama.output, ollama.price);
}

/** A provider block for a declared endpoint, with per-model limits merged into each model. */
function endpointProvider(block: EndpointBlock, models: Route["implement"][]): Record<string, unknown> {
  const modelEntries = Object.fromEntries(
    models.map((model) => [model.id, { name: model.id, ...block.limits, ...(model.options ? { options: model.options } : {}) }]),
  );
  return {
    npm: block.npm,
    name: block.name,
    options: block.options,
    models: modelEntries,
  };
}

/**
 * The generated `opencode.json` for the route's models: per-model options (for example
 * OpenRouter's private routing), and declarations for providers OpenCode's catalog
 * does not carry. Keys are `{env:}`/`{file:}` references, never values.
 */
export function opencodeConfig(
  provider: Provider,
  route: Route,
  inputs: OpencodeConfigInputs = {},
): string {
  const env = inputs.env ?? process.env;
  const models = routeModels(route);
  const optioned = Object.fromEntries(
    models.filter((model) => model.options).map((model) => [model.id, { options: model.options }]),
  );

  const providerConfig: Record<string, unknown> = Object.keys(optioned).length ? { models: optioned } : {};

  if (provider.provider === "commandcode") {
    Object.assign(providerConfig, COMMAND_CODE, {
      models: Object.fromEntries(
        models.map((model) => [model.id, { name: model.id, ...(optioned[model.id] ?? {}) }]),
      ),
    });
  }

  if (provider.provider === "ollama") {
    const ollama = inputs.ollama ?? ollamaEndpoint(env);
    if (!ollama) throw new DriverError("CONFIG_INVALID", "no Ollama endpoint configured; run claude-local-driver login");
    Object.assign(providerConfig, endpointProvider(ollamaBlock(ollama), models));
  }

  if (provider.provider === "local") {
    const local = inputs.local ?? localServer(env);
    if (!local) throw new DriverError("CONFIG_INVALID", "no local server configured; run claude-local-driver login");
    Object.assign(providerConfig, endpointProvider(localBlock(local), models));
  }

  const config = {
    $schema: "https://opencode.ai/config.json",
    small_model: modelName(route.implement),
    provider: Object.keys(providerConfig).length ? { [provider.provider]: providerConfig } : {},
  };
  return `${JSON.stringify(config, null, 2)}\n`;
}
