import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Consent, Route } from "../src/domain.js";
import { modelName, routeModels } from "../src/routing/index.js";
import {
  acceptRoute,
  consentGate,
  consentPath,
  consentRecord,
  currentRoute,
  modelWarnings,
  presetHere,
  readConsent,
  routeMoved,
  writeConsent,
  type Gate,
} from "../src/consent/index.js";

let root: string;
let xdg: string;
const savedEnv = { ...process.env };

const MODELS = {
  implement: "openrouter/deepseek/deepseek-chat",
  fallback: ["openrouter/qwen/qwen3-coder", "openrouter/google/gemini-flash"],
  escalation: "openrouter/anthropic/claude-sonnet-4",
};

function repoConfig(models: Record<string, unknown>): void {
  writeFileSync(join(root, "claude-local-driver.json"), `${JSON.stringify({ models }, null, 2)}\n`);
}

function userConfig(config: Record<string, unknown>): void {
  const dir = join(xdg, "claude-local-driver");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.json"), `${JSON.stringify(config, null, 2)}\n`);
}

function storeConsent(consent: Consent): void {
  mkdirSync(join(root, ".claude-local-driver"), { recursive: true });
  writeFileSync(consentPath(root), `${JSON.stringify(consent, null, 2)}\n`);
}

function expectRoute(gate: Gate): Route {
  if (gate.kind !== "route") throw new Error(`expected route, got ${gate.kind}`);
  return gate.route;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cld-consent-repo-"));
  xdg = mkdtempSync(join(tmpdir(), "cld-consent-xdg-"));
  process.env.XDG_CONFIG_HOME = xdg;
  process.env.XDG_DATA_HOME = join(xdg, "data");
  process.env.XDG_STATE_HOME = join(xdg, "state");
  delete process.env.OLLAMA_API_KEY;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(xdg, { recursive: true, force: true });
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key];
  }
  Object.assign(process.env, savedEnv);
});

describe("consent store", () => {
  it("treats a missing or damaged record as no consent", () => {
    expect(readConsent(root)).toBeUndefined();

    mkdirSync(join(root, ".claude-local-driver"), { recursive: true });
    writeFileSync(consentPath(root), "{");
    expect(readConsent(root)).toBeUndefined();

    storeConsent({ mode: "not-a-mode" as never, provider: "openrouter", approvedAt: "x" });
    expect(readConsent(root)).toBeUndefined();

    storeConsent({ mode: "all", provider: "nope" as never, approvedAt: "x" });
    expect(readConsent(root)).toBeUndefined();
  });

  it("writes a pinned route for every mode except models", () => {
    repoConfig(MODELS);
    writeConsent(root, { mode: "all", provider: "openrouter", approvedAt: "2026-01-01T00:00:00.000Z" });
    const stored = JSON.parse(readFileSync(consentPath(root), "utf8")) as Consent;
    expect(stored.route).toBeDefined();
    expect(stored.route).toContain(modelName(currentRoute(root, "openrouter").implement));

    writeConsent(root, {
      mode: "models",
      provider: "openrouter",
      models: [MODELS.implement],
      approvedAt: "2026-01-01T00:00:00.000Z",
    });
    const modelsMode = JSON.parse(readFileSync(consentPath(root), "utf8")) as Consent;
    expect(modelsMode.route).toBeUndefined();
    expect(modelsMode.models).toEqual([MODELS.implement]);
  });

  it("re-approves the existing consent with acceptRoute", () => {
    expect(acceptRoute(root)).toBeUndefined();
    repoConfig(MODELS);
    writeConsent(root, { mode: "all", provider: "openrouter", approvedAt: "2020-01-01T00:00:00.000Z" });
    const accepted = acceptRoute(root);
    expect(accepted?.approvedAt).not.toBe("2020-01-01T00:00:00.000Z");
    expect(accepted?.route?.length).toBeGreaterThan(0);
  });
});

describe("route movement", () => {
  it("detects a moved OpenRouter route only while the provider is checked", () => {
    repoConfig(MODELS);
    writeConsent(root, { mode: "all", provider: "openrouter", approvedAt: "2026-01-01T00:00:00.000Z" });
    const consent = readConsent(root);
    if (!consent) throw new Error("consent missing");
    expect(routeMoved(root, consent)).toBe(false);

    repoConfig({ ...MODELS, implement: "openrouter/meta/llama-4" });
    expect(routeMoved(root, consent)).toBe(true);

    storeConsent({ ...consent, provider: "deepseek", route: ["deepseek/whatever"] });
    const deepseek = readConsent(root);
    if (!deepseek) throw new Error("consent missing");
    expect(routeMoved(root, deepseek)).toBe(false);
  });

  it("pins the endpoint of a custom local route", () => {
    userConfig({ local: { base_url: "http://127.0.0.1:8080", model: "qwen2.5-coder" } });
    writeConsent(root, { mode: "all", provider: "local", approvedAt: "2026-01-01T00:00:00.000Z" });
    const consent = readConsent(root);
    if (!consent) throw new Error("consent missing");
    expect(consent.route?.every((name) => name.endsWith("@http://127.0.0.1:8080"))).toBe(true);
    expect(routeMoved(root, consent)).toBe(false);

    userConfig({ local: { base_url: "http://127.0.0.1:9090", model: "qwen2.5-coder" } });
    expect(routeMoved(root, consent)).toBe(true);
  });

  it("checks a local Ollama route but not the cloud one", () => {
    userConfig({
      ollama: { endpoint: "local", model: "qwen2.5-coder", base_url: "http://127.0.0.1:11434" },
    });
    writeConsent(root, { mode: "all", provider: "ollama", approvedAt: "2026-01-01T00:00:00.000Z" });
    const consent = readConsent(root);
    if (!consent) throw new Error("consent missing");
    expect(routeMoved(root, consent)).toBe(false);

    userConfig({
      ollama: { endpoint: "local", model: "qwen2.5-coder", base_url: "http://127.0.0.1:11435" },
    });
    expect(routeMoved(root, consent)).toBe(true);

    userConfig({ ollama: { endpoint: "cloud", base_url: "https://ollama.com", api_key_env: "OLLAMA_API_KEY" } });
    expect(routeMoved(root, consent)).toBe(false);
  });
});

describe("consent gate", () => {
  it("blocks when consent is missing", () => {
    repoConfig(MODELS);
    const gate = consentGate(root, "openrouter");
    expect(gate.kind).toBe("block");
    if (gate.kind !== "block") return;
    expect(gate.record.repo).toBe(basename(root));
    expect(gate.record.approve).toContain("/claude-local-driver:allow");
  });

  it("blocks a consent for another provider", () => {
    repoConfig(MODELS);
    writeConsent(root, { mode: "all", provider: "openrouter", approvedAt: "2026-01-01T00:00:00.000Z" });
    expect(consentGate(root, "deepseek").kind).toBe("block");
  });

  it("blocks after the OpenRouter route moves", () => {
    repoConfig(MODELS);
    writeConsent(root, { mode: "all", provider: "openrouter", approvedAt: "2026-01-01T00:00:00.000Z" });
    expect(consentGate(root, "openrouter").kind).toBe("route");
    repoConfig({ ...MODELS, implement: "openrouter/meta/llama-4" });
    expect(consentGate(root, "openrouter").kind).toBe("block");
  });

  it("filters every role and fallback by an explicit model list", () => {
    repoConfig(MODELS);
    const full = currentRoute(root, "openrouter");
    writeConsent(root, {
      mode: "models",
      provider: "openrouter",
      models: [modelName(full.implement)],
      approvedAt: "2026-01-01T00:00:00.000Z",
    });
    const route = expectRoute(consentGate(root, "openrouter"));
    expect(route.implement.id).toBe(full.implement.id);
    expect(route.fallbacks).toEqual([]);
    expect(route.escalation).toBeUndefined();
    expect(route.research?.id).toBe(full.implement.id);
    expect(route.researchFallbacks).toEqual([]);
  });

  it("keeps an allowed escalation separate from the fallbacks", () => {
    repoConfig({ ...MODELS, fallback: [...MODELS.fallback, MODELS.escalation] });
    const full = currentRoute(root, "openrouter");
    const escalation = full.escalation;
    if (escalation === undefined) throw new Error("escalation missing from the full route");
    expect(full.fallbacks.map(modelName)).toContain(modelName(escalation));
    writeConsent(root, {
      mode: "models",
      provider: "openrouter",
      models: [modelName(full.implement), modelName(escalation), ...MODELS.fallback],
      approvedAt: "2026-01-01T00:00:00.000Z",
    });
    const route = expectRoute(consentGate(root, "openrouter"));
    expect(route.escalation).toBeDefined();
    expect(route.fallbacks.map(modelName)).not.toContain(modelName(escalation));
  });

  it("fails when no implement model is allowed", () => {
    repoConfig(MODELS);
    writeConsent(root, {
      mode: "models",
      provider: "openrouter",
      models: [],
      approvedAt: "2026-01-01T00:00:00.000Z",
    });
    const gate = consentGate(root, "openrouter");
    expect(gate.kind).toBe("fail");
    if (gate.kind !== "fail") return;
    expect(gate.reason).toContain("consent mode");
    expect(gate.reason).toContain("/claude-local-driver:allow");
  });

  it("injects zero-data-retention routing for zdr-only on OpenRouter", () => {
    repoConfig(MODELS);
    writeConsent(root, { mode: "zdr-only", provider: "openrouter", approvedAt: "2026-01-01T00:00:00.000Z" });
    const route = expectRoute(consentGate(root, "openrouter"));
    for (const model of routeModels(route)) {
      const options = model.options;
      expect(options).toBeDefined();
      const provider = options?.provider;
      expect(provider).toMatchObject({ zdr: true, data_collection: "deny" });
    }
  });

  it("describes the consent record", () => {
    repoConfig(MODELS);
    const record = consentRecord(root, "openrouter", currentRoute(root, "openrouter"));
    expect(record.repo).toBe(basename(root));
    expect(record.approve).toContain("/claude-local-driver:allow");
    expect(record.retention).toContain("upstream-dependent");
    expect(record.send).toContain("data collection is denied");
  });
});

describe("describe helpers", () => {
  it("reports the preset in effect here", () => {
    userConfig({ preset: "cheapest" });
    expect(presetHere("openrouter", root)).toBe("cheapest");
    userConfig({ local: { base_url: "http://127.0.0.1:8080", model: "qwen2.5-coder" } });
    expect(presetHere("local", root)).toBe("custom");
  });

  it("warns once per foreign model, naming the model that actually runs", () => {
    repoConfig({ implement: "deepseek/deepseek-chat" });
    const actual = modelName(currentRoute(root, "openrouter").implement);
    const warnings = modelWarnings("openrouter", root);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("deepseek/deepseek-chat");
    expect(warnings[0]).toContain(actual);
  });
});
