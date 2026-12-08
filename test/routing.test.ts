import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Chain, EngineSession, ModelRef, ProviderLimit, TurnResult } from "../src/domain.js";
import {
  GO_CAPS,
  PRESETS,
  capUse,
  chain,
  clock,
  effectiveModels,
  escalationSkip,
  exhausted,
  foreignModels,
  fullRoute,
  ledgerFile,
  modelName,
  presetOf,
  recordSpend,
  routeModels,
  runRouted,
  spendWindows,
  tierModel,
} from "../src/routing/index.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeEnv(config?: unknown): NodeJS.ProcessEnv {
  const root = mkdtempSync(join(tmpdir(), "claude-local-driver-routing-"));
  roots.push(root);
  const env: NodeJS.ProcessEnv = {
    HOME: join(root, "home"),
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_STATE_HOME: join(root, "state"),
  };
  mkdirSync(env.HOME as string, { recursive: true });
  if (config !== undefined) {
    const file = join(env.XDG_CONFIG_HOME as string, "claude-local-driver", "config.json");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  }
  return env;
}

function writeLedger(env: NodeJS.ProcessEnv, entries: { at: number; model: string; costUsd: number }[]): void {
  const file = ledgerFile(env);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, entries.map((entry) => JSON.stringify({ ...entry, at: new Date(entry.at).toISOString() })).join("\n") + "\n");
}

const limit = (model: string, next = Date.now() + 3 * 3_600_000): ProviderLimit => ({
  model,
  reason: "account_rate_limit",
  message: "5h usage limit reached. It will reset in 3 hours",
  next,
});

type TestSession = Pick<EngineSession, "prompt" | "rotate"> & {
  calls: { text: string; model: ModelRef | undefined }[];
  rotations: number;
};

function fakeSession(results: TurnResult[]): TestSession {
  let index = 0;
  const session: TestSession = {
    calls: [],
    rotations: 0,
    async prompt(text, opts) {
      session.calls.push({ text, model: opts?.model });
      return results[Math.min(index++, results.length - 1)] ?? { text: "" };
    },
    async rotate() {
      session.rotations += 1;
      return true;
    },
  };
  return session;
}

const goFirst: ModelRef = { providerID: "opencode-go", id: "deepseek-v4.1-flash" };
const goSecond: ModelRef = { providerID: "opencode-go", id: "qwen3.7-plus" };

describe("roles and routes", () => {
  it("ignores names that belong to another provider", () => {
    const models = {
      implement: "openrouter/some-model",
      medium: "opencode-go/glm-5.3",
      fallback: ["opencode-go/glm-5.3", "openrouter/another"],
    };
    const route = fullRoute("opencode-go", models);
    expect(route.implement.id).toBe("deepseek-v4.1-flash");
    expect(route.medium?.id).toBe("glm-5.3");
    expect(route.fallbacks.map(modelName)).toEqual(["opencode-go/glm-5.3"]);
    expect(foreignModels("opencode-go", models)).toEqual([
      { role: "implement", name: "openrouter/some-model" },
      { role: "fallback", name: "openrouter/another" },
    ]);
  });

  it("attaches OpenRouter's private routing options to every model", () => {
    const route = fullRoute("openrouter", {});
    const options = { provider: { data_collection: "deny", sort: "throughput" } };
    expect(route.implement.options).toEqual(options);
    expect(route.fallbacks[0]?.options).toEqual(options);
    expect(route.escalation?.options).toEqual(options);
  });

  it("attaches variants by full model name", () => {
    const route = fullRoute("opencode-go", {
      variants: { "opencode-go/qwen3.7-plus": "low", "opencode-go/glm-5.3": "high", "openrouter/x": "max" },
    });
    expect(route.implement.variant).toBeUndefined();
    expect(route.fallbacks.map((model) => model.variant)).toEqual(["low", "high", undefined]);
  });

  it("lists the route's distinct models in order", () => {
    const route = fullRoute("opencode-go", {
      fallback: ["opencode-go/deepseek-v4.1-flash", "opencode-go/qwen3.7-plus"],
    });
    const names = routeModels(route).map(modelName);
    expect(names.filter((name) => name === "opencode-go/deepseek-v4.1-flash")).toHaveLength(1);
    expect(names.indexOf("opencode-go/deepseek-v4.1-flash")).toBeLessThan(names.indexOf("opencode-go/qwen3.7-plus"));
  });

  it("selects the tier model for a difficulty", () => {
    const route = fullRoute("opencode-go", { medium: "opencode-go/glm-5.3", hard: "opencode-go/kimi-k3" });
    expect(tierModel(route, "easy").id).toBe("deepseek-v4.1-flash");
    expect(tierModel(route).id).toBe("deepseek-v4.1-flash");
    expect(tierModel(route, "medium").id).toBe("glm-5.3");
    expect(tierModel(route, "hard").id).toBe("kimi-k3");
    const mediumOnly = fullRoute("opencode-go", { medium: "opencode-go/glm-5.3" });
    expect(tierModel(mediumOnly, "hard").id).toBe("glm-5.3");
  });

  it("identifies presets, with a tie naming balanced", () => {
    expect(presetOf("opencode-go", {})).toBe("balanced");
    expect(presetOf("opencode-go", PRESETS["opencode-go"].strongest)).toBe("strongest");
    expect(presetOf("opencode-go", { implement: "opencode-go/glm-5.3" })).toBe("custom");
  });

  it("applies the preset outside the role table and lets explicit roles win", () => {
    expect(effectiveModels("opencode-go", { preset: "strongest", models: {} })).toEqual(
      PRESETS["opencode-go"].strongest,
    );
    const overridden = effectiveModels("opencode-go", {
      preset: "strongest",
      models: { implement: "opencode-go/kimi-k3" },
    });
    expect(overridden.implement).toBe("opencode-go/kimi-k3");
    expect(overridden.medium).toBe("opencode-go/glm-5.3");
  });
});

describe("config-based endpoints", () => {
  it("routes a custom endpoint through its configured model, without presets", () => {
    const env = makeEnv({ local: { base_url: "http://127.0.0.1:8080/v1", model: "qwen-local" } });
    const route = fullRoute("local", {}, env);
    expect(route.implement.id).toBe("qwen-local");
    expect(route.research?.id).toBe("qwen-local");
    expect(route.fallbacks).toEqual([]);
    expect(route.escalation).toBeUndefined();
    expect(presetOf("local", {}, env)).toBe("custom");
    expect(effectiveModels("local", { preset: "strongest", models: {} }, env)).toEqual({});
  });

  it("routes a local Ollama through its model and the cloud one through the role table", () => {
    const localEnv = makeEnv({
      ollama: { endpoint: "local", base_url: "http://127.0.0.1:11434/v1", model: "llama3.2" },
    });
    expect(fullRoute("ollama", {}, localEnv).implement.id).toBe("llama3.2");
    expect(presetOf("ollama", {}, localEnv)).toBe("custom");

    const cloudEnv = makeEnv({ ollama: { endpoint: "cloud", base_url: "https://ollama.com/v1" } });
    expect(fullRoute("ollama", {}, cloudEnv).implement.id).toBe("deepseek-v4.1-flash:cloud");
    expect(presetOf("ollama", {}, cloudEnv)).toBe("balanced");
  });
});

describe("runRouted", () => {
  it("continues the same session on the next model after a limit", async () => {
    const c = chain(goFirst, [goSecond]);
    const session = fakeSession([{ text: "", limit: limit(modelName(goFirst)) }, { text: "done" }]);
    const result = await runRouted(session, "implement it", c, "opencode-go");

    expect(result.text).toBe("done");
    expect(result.limit).toBeUndefined();
    expect(c.current).toEqual(goSecond);
    expect(c.limits).toHaveLength(1);
    expect(session.calls).toHaveLength(2);
    expect(session.calls[0]?.model).toBeUndefined();
    expect(session.calls[1]?.model).toEqual(goSecond);
    expect(session.calls[1]?.text).toContain("usage limit");
  });

  it("returns BUDGET when every allowed model is limited", async () => {
    const c = chain(goFirst, [goSecond]);
    const session = fakeSession([
      { text: "", limit: limit(modelName(goFirst)) },
      { text: "", limit: limit(modelName(goSecond)) },
    ]);
    const result = await runRouted(session, "implement it", c, "opencode-go");
    expect(result.budget).toBeDefined();
    expect(result.budget).toContain("deepseek-v4.1-flash, qwen3.7-plus");
    expect(c.rest).toEqual([]);
  });

  it("retries a transient error once in a rotated session, then reports PROVIDER", async () => {
    const c = chain(goFirst, [goSecond]);
    const session = fakeSession([{ text: "", error: "fetch failed" }, { text: "", error: "fetch failed" }]);
    const result = await runRouted(session, "implement it", c, "opencode-go");

    expect(session.rotations).toBe(1);
    expect(session.calls).toHaveLength(2);
    expect(session.calls[1]?.text).toContain("capacity error");
    expect(result.provider).toContain("deepseek-v4.1-flash is failing");
    expect(result.provider).toContain("qwen3.7-plus");
    expect(result.budget).toBeUndefined();
  });

  it("recovers when the rotated retry succeeds", async () => {
    const c = chain(goFirst, []);
    const session = fakeSession([{ text: "", httpStatus: 503 }, { text: "done" }]);
    const result = await runRouted(session, "implement it", c, "opencode-go");
    expect(result.text).toBe("done");
    expect(result.provider).toBeUndefined();
    expect(session.rotations).toBe(1);
  });

  it("never falls back from an escalation model", async () => {
    const escalation: ModelRef = { providerID: "opencode-go", id: "deepseek-v4-pro" };
    const c = chain(goFirst, [goSecond]);
    const escalationLimit = limit(modelName(escalation));
    const session = fakeSession([{ text: "", limit: escalationLimit }]);
    const result = await runRouted(session, "escalate", c, "opencode-go", escalation);

    expect(session.calls).toHaveLength(1);
    expect(session.calls[0]?.model).toEqual(escalation);
    expect(result.limit).toEqual(escalationLimit);
    expect(result.budget).toBeUndefined();
  });

  it("treats OpenRouter 402 as BUDGET", async () => {
    const c = chain({ providerID: "openrouter", id: "deepseek/deepseek-v4.1-flash" }, []);
    const session = fakeSession([{ text: "", httpStatus: 402 }]);
    const result = await runRouted(session, "implement it", c, "openrouter");
    expect(result.budget).toBe("OpenRouter credits exhausted");
  });
});

describe("limits and clocks", () => {
  it("names the earliest reset and every limited model when exhausted", () => {
    const earliest = Date.now() + 2 * 3_600_000;
    const later = Date.now() + 5 * 3_600_000;
    const reason = exhausted("opencode-go", [
      limit("opencode-go/deepseek-v4.1-flash", later),
      limit("opencode-go/qwen3.7-plus", earliest),
    ]);
    expect(reason).toContain("Go 5h window exhausted");
    expect(reason).toContain("deepseek-v4.1-flash, qwen3.7-plus");
    expect(reason).toContain(`~${clock(earliest)}`);
  });

  it("uses HH:MM today and prefixes another day", () => {
    const now = Date.now();
    expect(clock(now)).toMatch(/^\d\d:\d\d$/);
    expect(clock(now + 3 * 86_400_000)).toMatch(/^[A-Z][a-z]{2} \d{1,2} \d\d:\d\d$/);
  });
});

describe("spend ledger", () => {
  it("tracks 5h, weekly and monthly windows and keeps the fullest", () => {
    const env = makeEnv();
    const now = Date.now();
    const day = 86_400_000;
    writeLedger(env, [
      { at: now, model: "opencode-go/deepseek-v4.1-flash", costUsd: 12 },
      { at: now - day, model: "opencode-go/deepseek-v4.1-flash", costUsd: 26 },
      { at: now - 10 * day, model: "opencode-go/deepseek-v4.1-flash", costUsd: 20 },
      { at: now - 40 * day, model: "opencode-go/deepseek-v4.1-flash", costUsd: 100 },
    ]);

    expect(GO_CAPS["opencode-go/deepseek-v4.1-flash"]).toBe(80);
    const use = capUse("opencode-go/deepseek-v4.1-flash", 0, env, now);
    expect(use?.window).toBe("weekly");
    expect(use?.capUsd).toBe(40);
    expect(use?.used).toBeCloseTo(0.95, 10);
    expect(capUse("opencode-go/unknown", 0, env)).toBeUndefined();

    const [row] = spendWindows(now, env);
    expect(row?.model).toBe("opencode-go/deepseek-v4.1-flash");
    expect(row?.windows.find((window) => window.window === "5h")?.spent).toBe(12);
    expect(row?.windows.find((window) => window.window === "monthly")?.spent).toBe(58);
  });

  it("records one line per positive cost and nothing when all costs are zero", () => {
    const env = makeEnv();
    recordSpend({ "opencode-go/deepseek-v4.1-flash": 0.25, "opencode-go/qwen3.7-plus": 0 }, env);
    const lines = readFileSync(ledgerFile(env), "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({ model: "opencode-go/deepseek-v4.1-flash", costUsd: 0.25 });
    expect(capUse("opencode-go/deepseek-v4.1-flash", 0, env)?.used).toBeCloseTo(0.25 / 16, 10);

    recordSpend({ "opencode-go/qwen3.7-plus": 0 }, env);
    expect(readFileSync(ledgerFile(env), "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("skips escalation at the threshold of its fullest tracked window", () => {
    const env = makeEnv();
    // V4 Pro's monthly cap is $15, so its 5h window is $3; $2.61 is 87% of it.
    writeLedger(env, [{ at: Date.now(), model: "opencode-go/deepseek-v4-pro", costUsd: 2.61 }]);
    const c: Chain = chain(goFirst, []);
    const escalation: ModelRef = { providerID: "opencode-go", id: "deepseek-v4-pro" };

    expect(escalationSkip(escalation, c, 0.8, {}, env)).toContain(
      "deepseek-v4-pro at 87% of its tracked 5h cap ($3.00)",
    );
    expect(escalationSkip(escalation, c, 0.9, {}, env)).toBeUndefined();
    expect(escalationSkip(undefined, c, 0.8, {}, env)).toContain("not allowed by this repo's consent");

    const limited: Chain = { ...c, limits: [limit(modelName(escalation))] };
    expect(escalationSkip(escalation, limited, 0.8, {}, env)).toContain("hit its usage limit in this job");

    const local: Chain = chain({ providerID: "local", id: "qwen-local" }, []);
    expect(escalationSkip(undefined, local, 0.8, {}, env)).toContain("no escalation model for the local server");
  });
});
