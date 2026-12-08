import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Provider, ProviderId } from "../domain.js";
import { chosenProvider, localServer, ollamaConfig } from "../config/index.js";
import { PROVIDERS } from "./registry.js";

/** Login-backed providers in registry order; ollama and local never live in auth.json. */
const LOGIN_PROVIDERS: readonly ProviderId[] = PROVIDERS.map((entry) => entry.id).filter(
  (id) => id !== "local" && id !== "ollama",
);

function nonEmpty(value: string | undefined): value is string {
  return value !== undefined && value.length > 0;
}

function homeDir(env: NodeJS.ProcessEnv): string {
  if (nonEmpty(env.HOME)) return env.HOME;
  if (nonEmpty(env.USERPROFILE)) return env.USERPROFILE;
  return homedir();
}

/** `<XDG_DATA_HOME|~/.local/share>/opencode/auth.json`, where the engine keeps logins. */
export function authFile(env: NodeJS.ProcessEnv = process.env): string {
  const dataHome = nonEmpty(env.XDG_DATA_HOME)
    ? env.XDG_DATA_HOME
    : join(homeDir(env), ".local", "share");
  return join(dataHome, "opencode", "auth.json");
}

/** Top-level ids in auth.json, or `undefined` when the file is missing or damaged. */
function authIds(env: NodeJS.ProcessEnv): Set<string> | undefined {
  let text: string;
  try {
    text = readFileSync(authFile(env), "utf8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  return new Set(Object.keys(parsed));
}

/** Providers with an engine login, in registry order; an unreadable file means none. */
export function savedProviders(env: NodeJS.ProcessEnv = process.env): ProviderId[] {
  const ids = authIds(env);
  if (ids === undefined) return [];
  return LOGIN_PROVIDERS.filter((id) => ids.has(id));
}

/** Whether the user config carries a usable `local` block. */
export function localConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    return localServer(env) !== undefined;
  } catch {
    return false;
  }
}

/** Whether the user config carries an `ollama` block or opted into Ollama cloud. */
export function ollamaConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  if (nonEmpty(env.OLLAMA_API_KEY) && env.OLLAMA_API_KEY.trim().length > 0) return true;
  try {
    return ollamaConfig(env) !== undefined;
  } catch {
    return false;
  }
}

function configuredProvider(env: NodeJS.ProcessEnv): ProviderId | undefined {
  try {
    const chosen = chosenProvider(env);
    return PROVIDERS.find((entry) => entry.id === chosen)?.id;
  } catch {
    return undefined;
  }
}

/** Every provider this machine could actually run, in registry order. */
export function usableProviders(env: NodeJS.ProcessEnv = process.env): ProviderId[] {
  const saved = new Set(savedProviders(env));
  const local = localConfigured(env);
  const ollama = ollamaConfigured(env);
  return PROVIDERS.map((entry) => entry.id)
    .filter((id) => saved.has(id) || (id === "local" && local) || (id === "ollama" && ollama));
}

/**
 * The provider a job should run on: the configured choice while it is still
 * usable, then Ollama, then a custom endpoint, then the first saved login.
 */
export function detectProvider(env: NodeJS.ProcessEnv = process.env): Provider | undefined {
  const usable = usableProviders(env);
  const chosen = configuredProvider(env);
  if (chosen !== undefined && usable.includes(chosen)) {
    const via = chosen === "local" || chosen === "ollama" ? "config" : "login";
    return { provider: chosen, via };
  }
  if (usable.includes("ollama")) return { provider: "ollama", via: "config" };
  if (usable.includes("local")) return { provider: "local", via: "config" };
  const login = LOGIN_PROVIDERS.find((id) => usable.includes(id));
  return login === undefined ? undefined : { provider: login, via: "login" };
}
