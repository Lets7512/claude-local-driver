import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DriverError } from "../src/domain.js";
import {
  DEFAULT_CONFIG,
  OLLAMA_CLOUD_URL,
  OLLAMA_KEY_ENV,
  OLLAMA_LOCAL_URL,
  addAllowCommand,
  chosenProvider,
  loadConfig,
  localServer,
  ollamaConfig,
  ollamaEndpoint,
  privateHost,
  userConfigPath,
} from "../src/config/index.js";

const roots: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cld-config-"));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function envFor(base: string): NodeJS.ProcessEnv {
  return { XDG_CONFIG_HOME: join(base, "xdg"), HOME: join(base, "home") };
}

function writeFile(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
}

function writeUser(env: NodeJS.ProcessEnv, value: unknown): string {
  const file = userConfigPath(env);
  writeFile(file, value);
  return file;
}

function writeRepo(root: string, value: unknown): string {
  const file = join(root, "claude-local-driver.json");
  writeFile(file, value);
  return file;
}

function configError(run: () => unknown): DriverError {
  try {
    run();
  } catch (err) {
    if (err instanceof DriverError) return err;
    throw err;
  }
  throw new Error("expected a DriverError");
}

function expectInvalid(run: () => unknown, file: string, needle?: string): void {
  const err = configError(run);
  expect(err.code).toBe("CONFIG_INVALID");
  expect(err.message).toContain(file);
  if (needle !== undefined) expect(err.message).toContain(needle);
}

describe("defaults", () => {
  it("keeps the upstream defaults", () => {
    expect(DEFAULT_CONFIG).toEqual({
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
    });
  });

  it("loads defaults when neither file exists", () => {
    const base = tempDir();
    const root = join(base, "repo");
    mkdirSync(root);
    expect(loadConfig(root, envFor(base))).toEqual(DEFAULT_CONFIG);
  });
});

describe("precedence", () => {
  it("repo wins, limits and retention merge field-wise, models merge per role", () => {
    const base = tempDir();
    const root = join(base, "repo");
    mkdirSync(root);
    const env = envFor(base);
    writeUser(env, {
      test_cmd: "user test",
      allow_commands: ["npm test"],
      limits: { max_turns: 10, max_parallel: 2 },
      retention: { job_log_days: 3 },
      models: { implement: "opencode-go/a", fallback: ["opencode-go/f"], variants: { "opencode-go/a": "high" } },
    });
    writeRepo(root, {
      test_cmd: "repo test",
      link_dirs: ["deps"],
      limits: { max_turns: 5 },
      models: { implement: "deepseek/b", research: "deepseek/r", variants: { "deepseek/b": "low" } },
    });

    const config = loadConfig(root, env);
    expect(config.test_cmd).toBe("repo test");
    expect(config.link_dirs).toEqual(["deps"]);
    expect(config.allow_commands).toEqual(["npm test"]);
    expect(config.limits).toEqual({
      ...DEFAULT_CONFIG.limits,
      max_turns: 5,
      max_parallel: 2,
    });
    expect(config.retention).toEqual({ unlanded_worktree_days: 2, job_log_days: 3 });
    expect(config.models).toEqual({
      implement: "deepseek/b",
      research: "deepseek/r",
      fallback: ["opencode-go/f"],
      variants: { "deepseek/b": "low" },
    });
  });

  it("accepts every supported key and normalises paths", () => {
    const base = tempDir();
    const root = join(base, "repo");
    mkdirSync(root);
    const env = envFor(base);
    writeUser(env, {
      provider: "openrouter",
      preset: "balanced",
      test_cmd: "npm test",
      integration_cmd: "npm run it",
      link_dirs: ["deps/"],
      allow_commands: [" npm test "],
      limits: { takeover_calls: 0, max_cost_usd: 2 },
      retention: { job_log_days: 9 },
      models: { implement: "openrouter/a" },
      escalation_skip_at: 0.5,
      guard_lines: 30,
      hard_tasks: "self",
      takeover: "sonnet",
      on_blocked_command: "deny",
      local: { base_url: "http://127.0.0.1:8080/v1", model: "qwen" },
      ollama: { endpoint: "cloud" },
    });
    writeRepo(root, { link_dirs: ["./packages/x/"], integration_cmd: null });

    const config = loadConfig(root, env);
    expect(config.preset).toBe("balanced");
    expect(config.test_cmd).toBe("npm test");
    expect(config.integration_cmd).toBe("npm run it");
    expect(config.link_dirs).toEqual(["packages/x"]);
    expect(config.allow_commands).toEqual(["npm test"]);
    expect(config.limits.takeover_calls).toBe(0);
    expect(config.limits.max_cost_usd).toBe(2);
    expect(config.retention.job_log_days).toBe(9);
    expect(config.escalation_skip_at).toBe(0.5);
    expect(config.guard_lines).toBe(30);
    expect(config.hard_tasks).toBe("self");
    expect(config.takeover).toBe("sonnet");
    expect(config.on_blocked_command).toBe("deny");
  });
});

describe("user-only keys", () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["provider", { provider: "openrouter" }],
    ["local", { local: { base_url: "http://127.0.0.1:1/v1", model: "m" } }],
    ["ollama", { ollama: { endpoint: "cloud" } }],
    ["preset", { preset: "balanced" }],
  ];
  for (const [label, body] of cases) {
    it(`refuses ${label} in a repo file`, () => {
      const base = tempDir();
      const root = join(base, "repo");
      mkdirSync(root);
      const file = writeRepo(root, body);
      expectInvalid(() => loadConfig(root, envFor(base)), file, "only");
    });
  }
});

describe("invalid repo values", () => {
  const cases: Array<[string, unknown, string]> = [
    ["absolute link dir", { link_dirs: ["/tmp/node_modules"] }, "link_dirs"],
    ["drive-qualified link dir", { link_dirs: ["C:\\deps"] }, "link_dirs"],
    ["parent link dir", { link_dirs: ["../node_modules"] }, "link_dirs"],
    ["build output link dir", { link_dirs: ["dist"] }, "build output"],
    ["nested build output link dir", { link_dirs: ["packages/app/build"] }, "build output"],
    ["empty link dir", { link_dirs: [" "] }, "link_dirs"],
    ["link_dirs not a list", { link_dirs: "node_modules" }, "link_dirs"],
    ["limits not an object", { limits: [] }, "limits"],
    ["fractional max_turns", { limits: { max_turns: 1.5 } }, "limits.max_turns"],
    ["zero max_turns", { limits: { max_turns: 0 } }, "limits.max_turns"],
    ["negative minutes", { limits: { max_minutes: -1 } }, "limits.max_minutes"],
    ["string cost", { limits: { max_cost_usd: "1" } }, "limits.max_cost_usd"],
    ["negative takeover", { limits: { takeover_calls: -1 } }, "limits.takeover_calls"],
    ["retention not an object", { retention: 2 }, "retention"],
    ["negative retention", { retention: { job_log_days: -1 } }, "retention.job_log_days"],
    ["allow_commands not a list", { allow_commands: "npm test" }, "allow_commands"],
    ["empty allow command", { allow_commands: [""] }, "allow_commands"],
    ["models not an object", { models: [] }, "models"],
    ["unqualified model", { models: { implement: "gpt-4" } }, "models.implement"],
    ["unqualified fallback", { models: { fallback: ["gpt-4"] } }, "models.fallback"],
    ["fallback not a list", { models: { fallback: "openrouter/a" } }, "models.fallback"],
    ["variants not strings", { models: { variants: { "openrouter/a": 1 } } }, "models.variants"],
    ["variants not an object", { models: { variants: [] } }, "models.variants"],
    ["escalation above one", { escalation_skip_at: 1.2 }, "escalation_skip_at"],
    ["escalation at zero", { escalation_skip_at: 0 }, "escalation_skip_at"],
    ["bad hard_tasks", { hard_tasks: "maybe" }, "hard_tasks"],
    ["bad takeover", { takeover: "unknown" }, "takeover"],
    ["bad on_blocked_command", { on_blocked_command: "never" }, "on_blocked_command"],
    ["empty test_cmd", { test_cmd: " " }, "test_cmd"],
    ["numeric test_cmd", { test_cmd: 4 }, "test_cmd"],
    ["bad integration_cmd", { integration_cmd: 5 }, "integration_cmd"],
    ["empty integration_cmd", { integration_cmd: "" }, "integration_cmd"],
    ["bad guard_lines", { guard_lines: 1.5 }, "guard_lines"],
    ["zero guard_lines", { guard_lines: 0 }, "guard_lines"],
  ];
  for (const [label, body, needle] of cases) {
    it(`rejects ${label}`, () => {
      const base = tempDir();
      const root = join(base, "repo");
      mkdirSync(root);
      const file = writeRepo(root, body);
      expectInvalid(() => loadConfig(root, envFor(base)), file, needle);
    });
  }
});

describe("invalid user values", () => {
  const local = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    local: { base_url: "http://127.0.0.1:8080/v1", model: "m", ...extra },
  });
  const ollama = (body: Record<string, unknown>): Record<string, unknown> => ({ ollama: body });
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ["provider not a string", { provider: 42 }, "provider"],
    ["unknown provider", { provider: "nope" }, "provider"],
    ["unknown preset", { preset: "strong" }, "preset"],
    ["local not an object", { local: [] }, "local must be an object"],
    ["local base_url", local({ base_url: "ftp://localhost/v1" }), "local.base_url"],
    ["local model", { local: { base_url: "http://127.0.0.1:8080/v1" } }, "local.model"],
    ["local relative key file", local({ api_key_file: "key.txt" }), "api_key_file"],
    ["local bad key env", local({ api_key_env: "1BAD" }), "api_key_env"],
    ["local both key sources", local({ api_key_file: "/tmp/key", api_key_env: "KEY" }), "not both"],
    ["local negative price", local({ price: { input: -1, output: 0 } }), "local.price"],
    ["local partial price", local({ price: { input: 1 } }), "local.price"],
    ["local zero context", local({ context: 0 }), "local.context"],
    ["local fractional output", local({ output: 1.5 }), "local.output"],
    ["ollama not an object", { ollama: [] }, "ollama must be an object"],
    ["ollama endpoint", ollama({ endpoint: "remote" }), "ollama.endpoint"],
    ["local ollama without model", ollama({ endpoint: "local" }), "ollama.model"],
    ["ollama public plain http", ollama({ endpoint: "cloud", base_url: "http://example.com/v1" }), "private"],
    ["ollama base_url", ollama({ endpoint: "cloud", base_url: "ftp://example.com" }), "ollama.base_url"],
    ["ollama key env", ollama({ endpoint: "cloud", api_key_env: "9X" }), "api_key_env"],
    ["ollama negative price", ollama({ endpoint: "cloud", price: { input: 1, output: -1 } }), "ollama.price"],
    ["ollama zero context", ollama({ endpoint: "cloud", context: 0 }), "ollama.context"],
  ];
  for (const [label, body, needle] of cases) {
    it(`rejects ${label}`, () => {
      const base = tempDir();
      const root = join(base, "repo");
      mkdirSync(root);
      const file = writeUser(envFor(base), body);
      expectInvalid(() => loadConfig(root, envFor(base)), file, needle);
    });
  }
});

describe("damaged files", () => {
  it("names a repo file with broken JSON", () => {
    const base = tempDir();
    const root = join(base, "repo");
    mkdirSync(root);
    const file = writeRepo(root, "{ nope");
    expectInvalid(() => loadConfig(root, envFor(base)), file, "JSON");
  });

  it("names a user file with broken JSON", () => {
    const base = tempDir();
    const root = join(base, "repo");
    mkdirSync(root);
    const file = writeUser(envFor(base), "{ nope");
    expectInvalid(() => loadConfig(root, envFor(base)), file, "JSON");
  });

  it("refuses a config file that is not an object", () => {
    const base = tempDir();
    const root = join(base, "repo");
    mkdirSync(root);
    const file = writeRepo(root, "[]");
    expectInvalid(() => loadConfig(root, envFor(base)), file, "JSON object");
  });
});

describe("userConfigPath", () => {
  it("prefers XDG_CONFIG_HOME", () => {
    expect(userConfigPath({ XDG_CONFIG_HOME: "/tmp/xdg", HOME: "/home/u" })).toBe("/tmp/xdg/claude-local-driver/config.json");
  });

  it("falls back to ~/.config", () => {
    expect(userConfigPath({ HOME: "/home/u" })).toBe("/home/u/.config/claude-local-driver/config.json");
  });
});

describe("provider and endpoints", () => {
  it("reads the chosen provider, and tolerates a damaged file", () => {
    const base = tempDir();
    const env = envFor(base);
    writeUser(env, { provider: "openrouter" });
    expect(chosenProvider(env)).toBe("openrouter");
    writeUser(env, { provider: 5 });
    expect(chosenProvider(env)).toBeUndefined();
    writeUser(env, "{ nope");
    expect(chosenProvider(env)).toBeUndefined();
  });

  it("parses a local server and strips the trailing slash", () => {
    const base = tempDir();
    const env = envFor(base);
    writeUser(env, {
      local: {
        base_url: "http://127.0.0.1:8080/v1/",
        model: " qwen ",
        api_key_env: "MY_KEY",
        context: 32_000,
        output: 4096,
        price: { input: 0.1, output: 0.2 },
      },
    });
    expect(localServer(env)).toEqual({
      base_url: "http://127.0.0.1:8080/v1",
      model: "qwen",
      api_key_env: "MY_KEY",
      context: 32_000,
      output: 4096,
      price: { input: 0.1, output: 0.2 },
    });
  });

  it("returns undefined when no local server is configured", () => {
    const base = tempDir();
    expect(localServer(envFor(base))).toBeUndefined();
  });

  it("throws CONFIG_INVALID for a damaged local server", () => {
    const base = tempDir();
    const env = envFor(base);
    const file = writeUser(env, { local: { base_url: "http://127.0.0.1:1/v1" } });
    expectInvalid(() => localServer(env), file, "local.model");
  });

  it("defaults the cloud ollama endpoint and key variable", () => {
    const base = tempDir();
    const env = envFor(base);
    writeUser(env, { ollama: { endpoint: "cloud" } });
    expect(ollamaConfig(env)).toEqual({
      endpoint: "cloud",
      base_url: OLLAMA_CLOUD_URL,
      api_key_env: OLLAMA_KEY_ENV,
    });
  });

  it("parses a local ollama endpoint", () => {
    const base = tempDir();
    const env = envFor(base);
    writeUser(env, { ollama: { endpoint: "local", model: "llama3.2", base_url: "http://GPU-BOX:11434/v1/" } });
    expect(ollamaConfig(env)).toEqual({
      endpoint: "local",
      model: "llama3.2",
      base_url: "http://GPU-BOX:11434/v1",
    });
  });

  it("treats OLLAMA_API_KEY as an implicit cloud opt-in", () => {
    const base = tempDir();
    const env = envFor(base);
    expect(ollamaEndpoint(env)).toBeUndefined();
    expect(ollamaEndpoint({ ...env, [OLLAMA_KEY_ENV]: "" })).toBeUndefined();
    expect(ollamaEndpoint({ ...env, [OLLAMA_KEY_ENV]: "key" })).toEqual({
      endpoint: "cloud",
      base_url: OLLAMA_CLOUD_URL,
      api_key_env: OLLAMA_KEY_ENV,
    });
  });

  it("lets a configured ollama block win over the key alone", () => {
    const base = tempDir();
    const env = envFor(base);
    writeUser(env, { ollama: { endpoint: "local", model: "llama3.2" } });
    const endpoint = ollamaEndpoint({ ...env, [OLLAMA_KEY_ENV]: "key" });
    expect(endpoint).toEqual({
      endpoint: "local",
      model: "llama3.2",
      base_url: OLLAMA_LOCAL_URL,
    });
  });
});

describe("addAllowCommand", () => {
  it("appends while keeping every other key and its order", () => {
    const root = tempDir();
    const file = join(root, "claude-local-driver.json");
    writeFile(file, { test_cmd: "npm test", allow_commands: ["npm run lint"], guard_lines: 5 });

    addAllowCommand(root, "git status");
    addAllowCommand(root, "git status");

    const text = readFileSync(file, "utf8");
    expect(text.endsWith("\n")).toBe(true);
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual(["test_cmd", "allow_commands", "guard_lines"]);
    expect(parsed).toEqual({ test_cmd: "npm test", allow_commands: ["npm run lint", "git status"], guard_lines: 5 });
  });

  it("creates the file with only the new key when missing", () => {
    const root = tempDir();
    addAllowCommand(root, "npm test");
    expect(JSON.parse(readFileSync(join(root, "claude-local-driver.json"), "utf8"))).toEqual({ allow_commands: ["npm test"] });
  });

  it("names the file when it is damaged", () => {
    const root = tempDir();
    const file = join(root, "claude-local-driver.json");
    writeFile(file, "{ nope");
    expectInvalid(() => addAllowCommand(root, "npm test"), file, "JSON");
  });

  it("refuses an empty prefix", () => {
    const err = configError(() => addAllowCommand(tempDir(), " "));
    expect(err.code).toBe("CONFIG_INVALID");
  });
});

describe("privateHost", () => {
  const privateUrls = [
    "http://localhost:11434",
    "http://api.localhost:8080",
    "http://127.0.0.1:8080",
    "http://127.5.5.5",
    "http://10.1.2.3",
    "http://172.16.0.1",
    "http://172.31.255.255",
    "http://192.168.1.10",
    "http://169.254.1.1",
    "http://100.64.0.1",
    "http://100.127.255.254",
    "http://gpu-box:1234",
    "http://nas.local",
    "http://printer.lan",
    "http://svc.internal",
    "http://host.home.arpa",
    "http://[::1]:8080",
    "http://[fd00::1]",
    "http://[fe80::1]",
  ];
  for (const url of privateUrls) {
    it(`treats ${url} as private`, () => {
      expect(privateHost(url)).toBe(true);
    });
  }

  const publicUrls = [
    "https://example.com",
    "http://8.8.8.8",
    "http://172.32.0.1",
    "http://100.128.0.1",
    "http://1.2.3",
    "http://256.1.1.1",
    "http://[2001:db8::1]",
    "not a url",
  ];
  for (const url of publicUrls) {
    it(`treats ${url} as public`, () => {
      expect(privateHost(url)).toBe(false);
    });
  }
});
