/**
 * Config discovery and precedence. The user's file sets the provider and endpoints; a repository's
 * `claude-local-driver.json` overrides ordinary settings. Caps, retention and models merge key by key.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PROVIDER_IDS, DriverError, type Config, type LocalServer, type OllamaConfig, type ProviderId } from "../domain.js";
import {
  DEFAULT_CONFIG,
  OLLAMA_CLOUD_URL,
  OLLAMA_KEY_ENV,
  invalidConfig,
  isPlainObject,
  parseConfigFile,
  parseLocalServer,
  parseOllama,
  type FileConfig,
} from "./schema.js";

export {
  DEFAULT_CONFIG,
  HARD_TASKS,
  OLLAMA_CLOUD_URL,
  OLLAMA_KEY_ENV,
  OLLAMA_LOCAL_URL,
  ON_BLOCKED_COMMAND,
  PRESET_NAMES,
  TAKE_OVER,
  invalidConfig,
  isPlainObject,
  parseConfigFile,
  parseLocalServer,
  parseOllama,
  privateHost,
  type FileConfig,
  type Preset,
} from "./schema.js";

/** The user-level config every repository's `claude-local-driver.json` overrides. */
export function userConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_CONFIG_HOME?.trim() || join(env.HOME?.trim() || homedir(), ".config");
  return join(base, "claude-local-driver", "config.json");
}

function readJsonFile(file: string): unknown {
  if (!existsSync(file)) return undefined;
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    throw new DriverError("CONFIG_INVALID", `${file}: cannot be read: ${(err as Error).message}`);
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new DriverError("CONFIG_INVALID", `${file}: not valid JSON: ${(err as Error).message}`);
  }
}

function readUserObject(env: NodeJS.ProcessEnv): { file: string; value: Record<string, unknown> } | undefined {
  const file = userConfigPath(env);
  const value = readJsonFile(file);
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) throw invalidConfig(file, "must hold a JSON object");
  return { file, value };
}

function readConfigFile(file: string, kind: "user" | "repo"): FileConfig {
  const value = readJsonFile(file);
  return value === undefined ? {} : parseConfigFile(file, value, kind);
}

/** The provider the user picked; undefined when unset, unknown, or the file is damaged. */
export function chosenProvider(env: NodeJS.ProcessEnv = process.env): ProviderId | undefined {
  try {
    const user = readUserObject(env);
    const provider = user?.value.provider;
    if (typeof provider !== "string") return undefined;
    const id = provider.trim();
    return PROVIDER_IDS.find((candidate) => candidate === id);
  } catch {
    return undefined;
  }
}

/** The user config's `local` endpoint; undefined when unset; throws on a damaged entry. */
export function localServer(env: NodeJS.ProcessEnv = process.env): LocalServer | undefined {
  const user = readUserObject(env);
  if (user === undefined || user.value.local === undefined) return undefined;
  return parseLocalServer(user.file, user.value.local);
}

/** The user config's `ollama` block; undefined when unset; throws on a damaged entry. */
export function ollamaConfig(env: NodeJS.ProcessEnv = process.env): OllamaConfig | undefined {
  const user = readUserObject(env);
  if (user === undefined || user.value.ollama === undefined) return undefined;
  return parseOllama(user.file, user.value.ollama);
}

/**
 * The Ollama endpoint in effect: the configured block, else Ollama Cloud when `OLLAMA_API_KEY` is
 * set (the key alone is an implicit opt-in). Undefined when neither.
 */
export function ollamaEndpoint(env: NodeJS.ProcessEnv = process.env): OllamaConfig | undefined {
  const configured = ollamaConfig(env);
  if (configured !== undefined) return configured;
  const key = env[OLLAMA_KEY_ENV];
  if (typeof key !== "string" || !key.trim()) return undefined;
  return { endpoint: "cloud", base_url: OLLAMA_CLOUD_URL, api_key_env: OLLAMA_KEY_ENV };
}

/** The user file, then `<root>/claude-local-driver.json`; the repository wins key by key. */
export function loadConfig(root: string, env: NodeJS.ProcessEnv = process.env): Config {
  const user = readConfigFile(userConfigPath(env), "user");
  const repo = readConfigFile(join(root, "claude-local-driver.json"), "repo");
  return {
    ...DEFAULT_CONFIG,
    ...user,
    ...repo,
    link_dirs: [...(repo.link_dirs ?? user.link_dirs ?? DEFAULT_CONFIG.link_dirs)],
    allow_commands: [...(repo.allow_commands ?? user.allow_commands ?? DEFAULT_CONFIG.allow_commands)],
    limits: { ...DEFAULT_CONFIG.limits, ...user.limits, ...repo.limits },
    retention: { ...DEFAULT_CONFIG.retention, ...user.retention, ...repo.retention },
    models: { ...(user.models ?? {}), ...(repo.models ?? {}) },
  };
}

/** "Always allow": append a command prefix to the repository file, keeping every other key and its order. */
export function addAllowCommand(root: string, prefix: string): void {
  const command = prefix.trim();
  if (!command) throw new DriverError("CONFIG_INVALID", "allow_commands entry must be a non-empty command");
  const file = join(root, "claude-local-driver.json");
  const value = readJsonFile(file);
  if (value !== undefined && !isPlainObject(value)) throw invalidConfig(file, "must hold a JSON object");
  const json: Record<string, unknown> = value ?? {};
  const existing = json.allow_commands;
  const list: unknown[] = Array.isArray(existing) ? existing : [];
  if (!list.includes(command)) json.allow_commands = [...list, command];
  writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);
}
