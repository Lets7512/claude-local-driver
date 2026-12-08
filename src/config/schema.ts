/**
 * Validation for the two config files: the user's `claude-local-driver/config.json` and a repository's
 * `claude-local-driver.json`. Every value is checked at this boundary, so the rest of the driver consumes a
 * `Config` whose types are real rather than asserted.
 */

import { isAbsolute } from "node:path";
import {
  PROVIDER_IDS,
  DriverError,
  type Config,
  type HardTasks,
  type Limits,
  type LocalServer,
  type ModelsConfig,
  type OllamaConfig,
  type OnBlockedCommand,
  type Retention,
  type TakeOver,
} from "../domain.js";

export const PRESET_NAMES = ["cheapest", "balanced", "strongest"] as const;
export type Preset = (typeof PRESET_NAMES)[number];

export const HARD_TASKS: readonly HardTasks[] = ["delegate", "self", "sonnet"];
export const TAKE_OVER: readonly TakeOver[] = ["ask", "sonnet", "self"];
export const ON_BLOCKED_COMMAND: readonly OnBlockedCommand[] = ["ask", "deny"];

export const OLLAMA_KEY_ENV = "OLLAMA_API_KEY";
export const OLLAMA_LOCAL_URL = "http://127.0.0.1:11434/v1";
export const OLLAMA_CLOUD_URL = "https://ollama.com/v1";

const OLLAMA_URLS = { local: OLLAMA_LOCAL_URL, cloud: OLLAMA_CLOUD_URL } as const;

/** Build output is never linked: a job must build its own. */
const BUILD_OUTPUT = /^(dist|build|out|\.next|\.nuxt|target|coverage)$/;
const MODEL_NAME = /^[\w.-]+\/\S+$/;
const URL_SHAPE = /^https?:\/\/\S+$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const DEFAULT_CONFIG: Config = {
  link_dirs: ["node_modules", ".venv", "venv", "vendor"],
  allow_commands: ["npx tsc --noEmit"],
  limits: {
    max_turns: 25,
    max_minutes: 20,
    max_cost_usd: 0.5,
    max_parallel: 3,
    max_blocked_minutes: 60,
    repro_by_turns: 30,
    takeover_calls: 15,
  },
  retention: { unlanded_worktree_days: 2, job_log_days: 7 },
  models: {},
  escalation_skip_at: 0.8,
  guard_lines: 20,
  hard_tasks: "delegate",
  takeover: "ask",
  on_blocked_command: "ask",
};

/** What one file may set; `limits`, `retention` and `models` merge key by key across files. */
export type FileConfig = {
  test_cmd?: string;
  integration_cmd?: string;
  link_dirs?: string[];
  allow_commands?: string[];
  limits?: Partial<Limits>;
  retention?: Partial<Retention>;
  models?: ModelsConfig;
  preset?: Preset;
  escalation_skip_at?: number;
  guard_lines?: number;
  hard_tasks?: HardTasks;
  takeover?: TakeOver;
  on_blocked_command?: OnBlockedCommand;
};

export function invalidConfig(file: string, message: string): DriverError {
  return new DriverError("CONFIG_INVALID", `${file}: ${message}`);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function oneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

function isPositiveWhole(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Whether a URL's host is this machine or a private network, where plain http is fine. */
export function privateHost(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return false;
  }
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host === "::1") return true;
  if (host.includes(":")) return /^f[cd]/.test(host) || host.startsWith("fe80:"); // IPv6 unique-local and link-local
  if (!host.includes(".")) return true; // single-label machine names, e.g. gpu-box
  if (/\.(lan|home|internal|home\.arpa)$/.test(host)) return true;
  const octets = host.split(".").map(Number);
  if (octets.length !== 4) return false;
  const [a, b] = octets;
  if (a === undefined || b === undefined) return false;
  if (!octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) return false;
  return (
    a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

function parsePrice(file: string, scope: string, raw: unknown): { input: number; output: number } | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    throw invalidConfig(file, `${scope}.price must be { "input": <USD per million tokens>, "output": <USD per million tokens> }`);
  }
  const { input, output } = raw;
  if (!isNonNegativeNumber(input) || !isNonNegativeNumber(output)) {
    throw invalidConfig(file, `${scope}.price must be { "input": <USD per million tokens>, "output": <USD per million tokens> }`);
  }
  return { input, output };
}

function parseTokenLimit(file: string, scope: string, key: "context" | "output", raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (!isPositiveWhole(raw)) throw invalidConfig(file, `${scope}.${key} must be a positive whole number of tokens`);
  return raw;
}

function parseKeyFile(file: string, scope: string, raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !isAbsolute(raw)) throw invalidConfig(file, `${scope}.api_key_file must be an absolute path`);
  return raw;
}

function parseKeyEnv(file: string, scope: string, raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !ENV_NAME.test(raw)) {
    throw invalidConfig(file, `${scope}.api_key_env must be an environment variable name, e.g. MY_GATEWAY_KEY`);
  }
  return raw;
}

export function parseLocalServer(file: string, raw: unknown): LocalServer {
  if (!isPlainObject(raw)) throw invalidConfig(file, "local must be an object");
  const { base_url, model, api_key_file, api_key_env, context, output, price } = raw;
  if (typeof base_url !== "string" || !URL_SHAPE.test(base_url)) {
    throw invalidConfig(file, "local.base_url must be an http(s) URL, e.g. http://127.0.0.1:8080/v1");
  }
  if (typeof model !== "string" || !model.trim()) {
    throw invalidConfig(file, "local.model must be the server's model id");
  }
  const keyFile = parseKeyFile(file, "local", api_key_file);
  const keyEnv = parseKeyEnv(file, "local", api_key_env);
  if (keyFile !== undefined && keyEnv !== undefined) {
    throw invalidConfig(file, "local takes api_key_file or api_key_env, not both");
  }
  const pricing = parsePrice(file, "local", price);
  const contextLimit = parseTokenLimit(file, "local", "context", context);
  const outputLimit = parseTokenLimit(file, "local", "output", output);
  return {
    base_url: base_url.replace(/\/+$/, ""),
    model: model.trim(),
    ...(keyFile !== undefined && { api_key_file: keyFile }),
    ...(keyEnv !== undefined && { api_key_env: keyEnv }),
    ...(pricing !== undefined && { price: pricing }),
    ...(contextLimit !== undefined && { context: contextLimit }),
    ...(outputLimit !== undefined && { output: outputLimit }),
  };
}

export function parseOllama(file: string, raw: unknown): OllamaConfig {
  if (!isPlainObject(raw)) throw invalidConfig(file, "ollama must be an object");
  const { endpoint, model, base_url, api_key_env, context, output, price } = raw;
  if (endpoint !== "local" && endpoint !== "cloud") {
    throw invalidConfig(file, 'ollama.endpoint must be "local" or "cloud"');
  }
  const fallback = OLLAMA_URLS[endpoint];
  const base = base_url === undefined ? fallback : base_url;
  if (typeof base !== "string" || !URL_SHAPE.test(base)) {
    throw invalidConfig(file, `ollama.base_url must be an http(s) URL, e.g. ${fallback}`);
  }
  if (base.startsWith("http:") && !privateHost(base)) {
    throw invalidConfig(file, "ollama.base_url with plain http must be this machine or a private network; use https");
  }
  let modelId: string | undefined;
  if (model !== undefined) {
    if (typeof model !== "string" || !model.trim()) throw invalidConfig(file, "ollama.model must be a model id");
    modelId = model.trim();
  }
  if (endpoint === "local" && modelId === undefined) {
    throw invalidConfig(file, 'ollama.model must be the local server\'s model id, e.g. "llama3.2"');
  }
  const keyEnv = parseKeyEnv(file, "ollama", api_key_env) ?? (endpoint === "cloud" ? OLLAMA_KEY_ENV : undefined);
  const pricing = parsePrice(file, "ollama", price);
  const contextLimit = parseTokenLimit(file, "ollama", "context", context);
  const outputLimit = parseTokenLimit(file, "ollama", "output", output);
  return {
    endpoint,
    base_url: base.replace(/\/+$/, ""),
    ...(modelId !== undefined && { model: modelId }),
    ...(keyEnv !== undefined && { api_key_env: keyEnv }),
    ...(pricing !== undefined && { price: pricing }),
    ...(contextLimit !== undefined && { context: contextLimit }),
    ...(outputLimit !== undefined && { output: outputLimit }),
  };
}

function parseLinkDirs(file: string, raw: unknown): string[] {
  if (!Array.isArray(raw)) throw invalidConfig(file, "link_dirs must be a list of directory paths");
  const dirs: string[] = [];
  for (const dir of raw) {
    if (typeof dir !== "string" || !dir.trim()) throw invalidConfig(file, "link_dirs must be a list of directory paths");
    dirs.push(dir);
  }
  return dirs.map((dir) => {
    const parts = dir.split(/[\\/]+/).filter((part) => part.length > 0 && part !== ".");
    if (isAbsolute(dir) || /^[A-Za-z]:[\\/]/.test(dir) || parts.length === 0 || parts.includes("..")) {
      throw invalidConfig(file, `link_dirs entry "${dir}" must be a path inside the repository`);
    }
    const last = parts[parts.length - 1];
    if (last !== undefined && BUILD_OUTPUT.test(last)) {
      throw invalidConfig(file, `link_dirs entry "${dir}" is build output, which is never linked`);
    }
    return parts.join("/");
  });
}

function parseLimits(file: string, raw: unknown): Partial<Limits> {
  if (!isPlainObject(raw)) throw invalidConfig(file, "limits must be an object");
  const caps: Partial<Limits> = {};
  for (const key of ["max_turns", "max_minutes", "max_cost_usd", "max_parallel", "max_blocked_minutes", "repro_by_turns", "takeover_calls"] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    const whole = key !== "max_minutes" && key !== "max_cost_usd";
    if (typeof value !== "number" || !Number.isFinite(value) || (whole && !Number.isInteger(value))) {
      throw invalidConfig(file, `limits.${key} must be a ${whole ? "whole number" : "number"}`);
    }
    if (key === "takeover_calls" ? value < 0 : value <= 0) {
      throw invalidConfig(file, `limits.${key} must be ${key === "takeover_calls" ? "0 or more" : "positive"}`);
    }
    caps[key] = value;
  }
  return caps;
}

function parseRetention(file: string, raw: unknown): Partial<Retention> {
  if (!isPlainObject(raw)) throw invalidConfig(file, "retention must be an object");
  const keep: Partial<Retention> = {};
  for (const key of ["unlanded_worktree_days", "job_log_days"] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (!isNonNegativeNumber(value)) throw invalidConfig(file, `retention.${key} must be a number of days (0 or more)`);
    keep[key] = value;
  }
  return keep;
}

function parseModels(file: string, raw: unknown): ModelsConfig {
  if (!isPlainObject(raw)) throw invalidConfig(file, "models must be an object");
  const roles: ModelsConfig = {};
  for (const role of ["implement", "medium", "hard", "research", "escalation"] as const) {
    const value = raw[role];
    if (value === undefined) continue;
    if (typeof value !== "string" || !MODEL_NAME.test(value)) {
      throw invalidConfig(file, `models.${role} must be a provider/model name, e.g. opencode-go/deepseek-v4.1-flash`);
    }
    roles[role] = value;
  }
  const fallback = raw.fallback;
  if (fallback !== undefined) {
    if (!Array.isArray(fallback)) throw invalidConfig(file, "models.fallback must be a list of provider/model names");
    const names: string[] = [];
    for (const name of fallback) {
      if (typeof name !== "string" || !MODEL_NAME.test(name)) {
        throw invalidConfig(file, "models.fallback must be a list of provider/model names");
      }
      names.push(name);
    }
    roles.fallback = names;
  }
  const variants = raw.variants;
  if (variants !== undefined) {
    if (!isPlainObject(variants)) {
      throw invalidConfig(file, "models.variants must map provider/model names to an effort, e.g. {\"opencode-go/deepseek-v4.1-flash\": \"high\"}");
    }
    const mapped: Record<string, string> = {};
    for (const [name, effort] of Object.entries(variants)) {
      if (typeof effort !== "string") {
        throw invalidConfig(file, "models.variants must map provider/model names to an effort, e.g. {\"opencode-go/deepseek-v4.1-flash\": \"high\"}");
      }
      mapped[name] = effort;
    }
    roles.variants = mapped;
  }
  return roles;
}

/**
 * Validate one config file. `kind` separates the user file (where the provider and endpoint blocks
 * live) from a repository file, which may never point the worker at another provider.
 */
export function parseConfigFile(file: string, raw: unknown, kind: "user" | "repo"): FileConfig {
  if (!isPlainObject(raw)) throw invalidConfig(file, "must hold a JSON object");

  const {
    test_cmd,
    integration_cmd,
    link_dirs,
    allow_commands,
    limits,
    retention,
    models,
    preset,
    escalation_skip_at,
    guard_lines,
    hard_tasks,
    takeover,
    on_blocked_command,
    provider,
    local,
    ollama,
  } = raw;

  if (kind === "repo") {
    for (const key of ["provider", "local", "ollama", "preset"] as const) {
      if (raw[key] !== undefined) throw invalidConfig(file, `${key} can only be set in the user config, never in a repo`);
    }
  } else {
    if (provider !== undefined) {
      if (typeof provider !== "string" || !provider.trim()) {
        throw invalidConfig(file, "provider must be a provider id, e.g. opencode-go");
      }
      if (!(PROVIDER_IDS as readonly string[]).includes(provider)) {
        throw invalidConfig(file, `provider must be one of ${PROVIDER_IDS.join(", ")}`);
      }
    }
    if (local !== undefined) parseLocalServer(file, local);
    if (ollama !== undefined) parseOllama(file, ollama);
  }

  let chosenPreset: Preset | undefined;
  if (kind === "user" && preset !== undefined) {
    if (!oneOf(PRESET_NAMES, preset)) throw invalidConfig(file, `preset must be one of ${PRESET_NAMES.join(", ")}`);
    chosenPreset = preset;
  }

  let testCommand: string | undefined;
  if (test_cmd !== undefined) {
    if (typeof test_cmd !== "string" || !test_cmd.trim()) throw invalidConfig(file, "test_cmd must be a non-empty string");
    testCommand = test_cmd;
  }

  let integrationCommand: string | undefined;
  if (integration_cmd !== undefined && integration_cmd !== null) {
    if (typeof integration_cmd !== "string" || !integration_cmd.trim()) {
      throw invalidConfig(file, "integration_cmd must be a non-empty string");
    }
    integrationCommand = integration_cmd;
  }

  let allowed: string[] | undefined;
  if (allow_commands !== undefined) {
    if (!Array.isArray(allow_commands)) throw invalidConfig(file, "allow_commands must be a list of commands");
    const commands: string[] = [];
    for (const command of allow_commands) {
      if (typeof command !== "string" || !command.trim()) throw invalidConfig(file, "allow_commands must be a list of commands");
      commands.push(command.trim());
    }
    allowed = commands;
  }

  if (escalation_skip_at !== undefined) {
    if (typeof escalation_skip_at !== "number" || !(escalation_skip_at > 0 && escalation_skip_at <= 1)) {
      throw invalidConfig(file, "escalation_skip_at must be a number above 0 and at most 1");
    }
  }
  if (guard_lines !== undefined && !isPositiveWhole(guard_lines)) {
    throw invalidConfig(file, "guard_lines must be a positive whole number");
  }
  if (hard_tasks !== undefined && !oneOf(HARD_TASKS, hard_tasks)) {
    throw invalidConfig(file, `hard_tasks must be one of ${HARD_TASKS.join(", ")}`);
  }
  if (takeover !== undefined && !oneOf(TAKE_OVER, takeover)) {
    throw invalidConfig(file, `takeover must be one of ${TAKE_OVER.join(", ")}`);
  }
  if (on_blocked_command !== undefined && !oneOf(ON_BLOCKED_COMMAND, on_blocked_command)) {
    throw invalidConfig(file, `on_blocked_command must be one of ${ON_BLOCKED_COMMAND.join(", ")}`);
  }

  return {
    ...(testCommand !== undefined && { test_cmd: testCommand }),
    ...(integrationCommand !== undefined && { integration_cmd: integrationCommand }),
    ...(link_dirs !== undefined && { link_dirs: parseLinkDirs(file, link_dirs) }),
    ...(allowed !== undefined && { allow_commands: allowed }),
    ...(limits !== undefined && { limits: parseLimits(file, limits) }),
    ...(retention !== undefined && { retention: parseRetention(file, retention) }),
    ...(models !== undefined && { models: parseModels(file, models) }),
    ...(chosenPreset !== undefined && { preset: chosenPreset }),
    ...(escalation_skip_at !== undefined && { escalation_skip_at }),
    ...(guard_lines !== undefined && { guard_lines }),
    ...(hard_tasks !== undefined && { hard_tasks }),
    ...(takeover !== undefined && { takeover }),
    ...(on_blocked_command !== undefined && { on_blocked_command }),
  };
}
