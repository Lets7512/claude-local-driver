import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  authFile,
  detectProvider,
  localConfigured,
  ollamaConfigured,
  savedProviders,
  usableProviders,
} from "../src/providers/detect.js";
import { LOGIN_COMMAND, NO_PROVIDER, PROVIDERS, providerLabel } from "../src/providers/registry.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A clean HOME and XDG tree, plus any auth/config fixtures the test needs. */
function makeEnv(fixtures: { auth?: unknown; config?: unknown } = {}): NodeJS.ProcessEnv {
  const root = mkdtempSync(join(tmpdir(), "claude-local-driver-providers-"));
  roots.push(root);
  const env: NodeJS.ProcessEnv = {
    HOME: join(root, "home"),
    XDG_DATA_HOME: join(root, "data"),
    XDG_CONFIG_HOME: join(root, "config"),
  };
  mkdirSync(env.HOME as string, { recursive: true });
  if (fixtures.auth !== undefined) {
    const file = authFile(env);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof fixtures.auth === "string" ? fixtures.auth : JSON.stringify(fixtures.auth));
  }
  if (fixtures.config !== undefined) {
    const file = join(env.XDG_CONFIG_HOME as string, "claude-local-driver", "config.json");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(fixtures.config, null, 2)}\n`);
  }
  return env;
}

const saved = (id: string): Record<string, unknown> => ({ [id]: { type: "api", key: "sk-test" } });

describe("registry", () => {
  it("keeps the fixed provider order and labels", () => {
    expect(PROVIDERS.map((entry) => entry.id)).toEqual([
      "opencode-go",
      "openrouter",
      "deepseek",
      "ollama",
      "commandcode",
      "opencode",
      "local",
    ]);
    expect(PROVIDERS.map((entry) => entry.label)).toEqual([
      "OpenCode Go",
      "OpenRouter",
      "DeepSeek",
      "Ollama",
      "Command Code",
      "OpenCode Zen",
      "Custom endpoint",
    ]);
    expect(providerLabel("commandcode")).toBe("Command Code");
    expect(providerLabel("local")).toBe("Custom endpoint");
  });

  it("names the login command in the no-provider failure", () => {
    expect(LOGIN_COMMAND).toContain("login");
    expect(LOGIN_COMMAND).not.toContain("github:");
    expect(NO_PROVIDER).toContain(`FAIL reason: no worker provider; run ${LOGIN_COMMAND}`);
  });
});

describe("auth file", () => {
  it("lives under XDG_DATA_HOME", () => {
    const env = makeEnv();
    expect(authFile(env)).toBe(join(env.XDG_DATA_HOME as string, "opencode", "auth.json"));
  });

  it("falls back to ~/.local/share", () => {
    const env = makeEnv();
    const home = { HOME: env.HOME } as NodeJS.ProcessEnv;
    const file = join(env.HOME as string, ".local", "share", "opencode", "auth.json");
    expect(authFile(home)).toBe(file);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(saved("deepseek")));
    expect(savedProviders(home)).toEqual(["deepseek"]);
  });
});

describe("savedProviders", () => {
  it("reports ids present in auth.json in registry order, without ollama or local", () => {
    const env = makeEnv({
      auth: {
        ...saved("opencode"),
        ...saved("openrouter"),
        ollama: { type: "api", key: "unused" },
        local: { type: "api", key: "unused" },
      },
    });
    expect(savedProviders(env)).toEqual(["openrouter", "opencode"]);
    expect(usableProviders(env)).toEqual(["openrouter", "opencode"]);
  });

  it("reports none for a damaged auth file", () => {
    const env = makeEnv({ auth: "{ this is not json" });
    expect(savedProviders(env)).toEqual([]);
    expect(usableProviders(env)).toEqual([]);
    expect(detectProvider(env)).toBeUndefined();
  });

  it("reports none when the file is missing", () => {
    expect(savedProviders(makeEnv())).toEqual([]);
  });
});

describe("configured endpoints", () => {
  const localConfig = {
    provider: "local",
    local: { base_url: "http://127.0.0.1:8080/v1", model: "qwen3-coder" },
  };
  const ollamaBlock = {
    ollama: { endpoint: "local", base_url: "http://127.0.0.1:11434", model: "llama3" },
  };

  it("uses a configured local endpoint, even ahead of a saved login", () => {
    const env = makeEnv({ config: localConfig, auth: saved("opencode-go") });
    expect(localConfigured(env)).toBe(true);
    expect(usableProviders(env)).toEqual(["opencode-go", "local"]);
    expect(detectProvider(env)).toEqual({ provider: "local", via: "config" });
  });

  it("treats a configured ollama block as usable", () => {
    const env = makeEnv({ config: ollamaBlock });
    expect(ollamaConfigured(env)).toBe(true);
    expect(usableProviders(env)).toEqual(["ollama"]);
    expect(detectProvider(env)).toEqual({ provider: "ollama", via: "config" });
  });

  it("prefers ollama over local and saved logins", () => {
    const env = makeEnv({ config: { ...ollamaBlock, local: localConfig.local }, auth: saved("deepseek") });
    expect(detectProvider(env)).toEqual({ provider: "ollama", via: "config" });
  });

  it("treats OLLAMA_API_KEY as cloud opt-in", () => {
    const env = makeEnv();
    env.OLLAMA_API_KEY = "ollama-cloud-key";
    expect(ollamaConfigured(env)).toBe(true);
    expect(usableProviders(env)).toEqual(["ollama"]);
    expect(detectProvider(env)).toEqual({ provider: "ollama", via: "config" });
  });

  it("treats a damaged key as unconfigured", () => {
    const env = makeEnv({ config: { local: 42, ollama: "yes" } });
    expect(localConfigured(env)).toBe(false);
    expect(ollamaConfigured(env)).toBe(false);
    expect(usableProviders(env)).toEqual([]);
  });
});

describe("detectProvider", () => {
  it("keeps a chosen provider that is still usable", () => {
    const env = makeEnv({
      config: { provider: "opencode" },
      auth: { ...saved("opencode-go"), ...saved("opencode") },
    });
    expect(detectProvider(env)).toEqual({ provider: "opencode", via: "login" });
  });

  it("falls through to the first saved login when the chosen provider is gone", () => {
    const env = makeEnv({
      config: { provider: "deepseek" },
      auth: { ...saved("openrouter"), ...saved("opencode") },
    });
    expect(usableProviders(env)).toEqual(["openrouter", "opencode"]);
    expect(detectProvider(env)).toEqual({ provider: "openrouter", via: "login" });
  });

  it("ignores an unknown provider key", () => {
    const env = makeEnv({ config: { provider: "not-a-provider" }, auth: saved("deepseek") });
    expect(detectProvider(env)).toEqual({ provider: "deepseek", via: "login" });
  });

  it("returns nothing for an empty environment", () => {
    const env = makeEnv();
    expect(localConfigured(env)).toBe(false);
    expect(ollamaConfigured(env)).toBe(false);
    expect(savedProviders(env)).toEqual([]);
    expect(usableProviders(env)).toEqual([]);
    expect(detectProvider(env)).toBeUndefined();
  });
});
