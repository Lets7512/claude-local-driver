import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DriverError, type ModelRef, type Route, type SessionOptions } from "../src/domain.js";
import {
  ABORT_GRACE_MS,
  FINISH_TOOL_SOURCE,
  OPENCODE_PIN,
  OpencodeSession,
  RESEARCH_AGENT,
  SECRETS_PLUGIN,
  WORKER_AGENT,
  WORKER_PROMPT,
  createHttpClient,
  createOpencodeEngine,
  createSession,
  finishReport,
  opencodeBinary,
  opencodeConfig,
  opencodeConfigHome,
  opencodeEnvironment,
  parseFinishBlock,
  platformPackages,
  writeConfigDir,
  type OpencodeEngine,
  type SdkClient,
  type SdkEvent,
  type SdkPermissionReplyInput,
  type SdkPromptInput,
  type SdkQuestionReplyInput,
  type SpawnedProcess,
} from "../src/engine/index.js";

const temps: string[] = [];

async function tempDir(prefix = "claude-local-driver-engine-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function model(id: string, providerID = "opencode-go", options?: Record<string, unknown>): ModelRef {
  return { providerID, id, ...(options ? { options } : {}) };
}

function route(implement: ModelRef, fallbacks: ModelRef[] = []): Route {
  return { implement, fallbacks, researchFallbacks: [] };
}

describe("engine environment and binary", () => {
  it("points OpenCode at the generated config while keeping the user's real XDG home", () => {
    const configDir = join(tmpdir(), "claude-local-driver", "opencode");
    expect(opencodeEnvironment(configDir, { XDG_CONFIG_HOME: "/home/u/.config" }, "/home/u")).toEqual({
      OPENCODE_CONFIG_DIR: configDir,
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      XDG_CONFIG_HOME: opencodeConfigHome(configDir),
      CLD_USER_CONFIG_HOME: "/home/u/.config",
    });
    expect(opencodeEnvironment(configDir, {}, "/home/u").CLD_USER_CONFIG_HOME).toBe("/home/u/.config");
  });

  it("resolves the platform package and names the expected package when it is missing", async () => {
    const dir = await tempDir();
    const packageDir = join(dir, "opencode-package");
    await mkdir(join(packageDir, "bin"), { recursive: true });
    const binary = join(packageDir, "bin", process.platform === "win32" ? "opencode.exe" : "opencode");
    await writeFile(binary, "");
    const expected = platformPackages()[0] ?? "opencode";
    const resolved = opencodeBinary({
      resolve: (id) => {
        if (id === `${expected}/package.json`) return join(packageDir, "package.json");
        throw new Error("not installed");
      },
    });
    expect(resolved).toBe(binary);

    expect(() => opencodeBinary({ resolve: () => {
      throw new Error("not installed");
    } })).toThrowError(DriverError);
    try {
      opencodeBinary({ resolve: () => {
        throw new Error("not installed");
      } });
    } catch (err) {
      expect((err as DriverError).code).toBe("ENGINE_UNAVAILABLE");
      expect((err as DriverError).message).toContain(expected);
    }
  });
});

describe("generated config", () => {
  it("writes agents, the finish tool, the secrets plugin, the config and install seeds", async () => {
    const dir = await tempDir();
    const config = '{"small_model":"opencode-go/m1"}\n';
    writeConfigDir(dir, config);
    expect(await readFile(join(dir, "agents", "claude-local-driver-worker.md"), "utf8")).toBe(WORKER_PROMPT);
    expect(await readFile(join(dir, "agents", "claude-local-driver-research.md"), "utf8")).toContain("claude-local-driver-research");
    expect(await readFile(join(dir, "tools", "finish.ts"), "utf8")).toBe(FINISH_TOOL_SOURCE);
    expect(await readFile(join(dir, "plugins", "claude-local-driver-secrets.js"), "utf8")).toBe(SECRETS_PLUGIN);
    expect(await readFile(join(dir, "opencode.json"), "utf8")).toBe(config);
    const lock = JSON.parse(await readFile(join(dir, "package-lock.json"), "utf8")) as {
      packages?: { ""?: { dependencies?: Record<string, string> } };
    };
    expect(lock.packages?.[""]?.dependencies?.["@opencode-ai/plugin"]).toBe(OPENCODE_PIN);
    expect(await readFile(join(opencodeConfigHome(dir), "opencode", "package-lock.json"), "utf8")).toContain(
      "@opencode-ai/plugin",
    );
    expect(FINISH_TOOL_SOURCE).not.toContain("import");
    expect(SECRETS_PLUGIN).toContain("tool.execute.after");
  });

  it("sets the small model and keeps per-model options, without declaring a known provider", () => {
    const config = JSON.parse(opencodeConfig(
      { provider: "opencode-go", via: "login" },
      route(model("m1"), [model("m2")]),
      { env: {} },
    )) as Record<string, unknown>;
    expect(config.small_model).toBe("opencode-go/m1");
    expect(config.provider).toEqual({});
  });

  it("keeps OpenRouter's private routing options on every model", () => {
    const privateRouting = { provider: { data_collection: "deny", sort: "throughput" } };
    const config = JSON.parse(opencodeConfig(
      { provider: "openrouter", via: "login" },
      route(model("deepseek/x", "openrouter", privateRouting)),
      { env: {} },
    )) as {
      provider: { openrouter: { models: Record<string, { options?: unknown }> } };
    };
    expect(config.provider.openrouter.models["deepseek/x"]?.options).toEqual(privateRouting);
  });

  it("declares Command Code as an OpenAI-compatible provider", () => {
    const config = JSON.parse(opencodeConfig(
      { provider: "commandcode", via: "login" },
      route(model("deepseek/deepseek-v4.1-flash", "commandcode")),
      { env: {} },
    )) as {
      provider: {
        commandcode: {
          npm?: string;
          name?: string;
          options?: { baseURL?: string };
          models?: Record<string, { name?: string }>;
        };
      };
    };
    expect(config.provider.commandcode.npm).toBe("@ai-sdk/openai-compatible");
    expect(config.provider.commandcode.name).toBe("Command Code");
    expect(config.provider.commandcode.options?.baseURL).toBe("https://api.commandcode.ai/provider/v1");
    expect(config.provider.commandcode.models?.["deepseek/deepseek-v4.1-flash"]?.name).toBe(
      "deepseek/deepseek-v4.1-flash",
    );
  });

  it("declares a local endpoint with env/file key references and its limits", () => {
    const config = JSON.parse(opencodeConfig(
      { provider: "local", via: "config" },
      route(model("my-model", "local")),
      {
        env: {},
        local: {
          base_url: "http://127.0.0.1:8080/v1",
          model: "my-model",
          api_key_env: "MY_KEY",
          context: 32_768,
          output: 4_096,
          price: { input: 0.1, output: 0.2 },
        },
      },
    )) as {
      provider: {
        local: {
          options?: { baseURL?: string; apiKey?: string };
          models: Record<string, { limit?: { context: number; output: number }; cost?: { input: number; output: number } }>;
        };
      };
    };
    expect(config.provider.local.options).toEqual({
      baseURL: "http://127.0.0.1:8080/v1",
      apiKey: "{env:MY_KEY}",
    });
    expect(config.provider.local.models["my-model"]?.limit).toEqual({ context: 32_768, output: 4_096 });
    expect(config.provider.local.models["my-model"]?.cost).toEqual({ input: 0.1, output: 0.2 });

    const fileKey = JSON.parse(opencodeConfig(
      { provider: "local", via: "config" },
      route(model("my-model", "local")),
      {
        env: {},
        local: { base_url: "http://127.0.0.1:8080/v1", model: "my-model", api_key_file: "/run/key" },
      },
    )) as { provider: { local: { options?: { apiKey?: string } } } };
    expect(fileKey.provider.local.options?.apiKey).toBe("{file:/run/key}");
  });
});

describe("finish reports", () => {
  it("prefers the finish tool input", () => {
    const finish = { summary: "Done", risks: [], review: [], missing: [] };
    expect(finishReport({ finish, text: "```claude-local-driver-result\nsummary: ignored\n```" })).toBe(finish);
  });

  it("parses the last fenced block, inline lists and bullet lists", () => {
    const text = [
      "earlier",
      "```claude-local-driver-result",
      "summary: Fixed the thing",
      "risks: one, two",
      "review:",
      "- src/a.ts:1-2",
      "- src/b.ts:3-4",
      "missing: none",
      "repro: npm test",
      "disagree: none",
      "```",
    ].join("\n");
    expect(parseFinishBlock(text)).toEqual({
      summary: "Fixed the thing",
      risks: ["one", "two"],
      review: ["src/a.ts:1-2", "src/b.ts:3-4"],
      missing: ["none"],
      repro: "npm test",
      disagree: "none",
    });
  });

  it("falls back to NO_SUMMARY when nothing was reported", () => {
    expect(finishReport({ text: "no block" })).toEqual({
      summary: "(worker gave no summary)",
      risks: ["worker did not report; review diff"],
      review: [],
      missing: [],
    });
    expect(finishReport({ text: "```claude-local-driver-result\nrisks: x\n```" }).summary).toBe("(worker gave no summary)");
  });
});

// ---------------------------------------------------------------- session fake transport

type Source = {
  stream: AsyncIterable<SdkEvent>;
  push(event: SdkEvent): void;
  end(): void;
};

function makeSource(abortable = true): Source {
  const queue: SdkEvent[] = [];
  let ended = false;
  let notify: (() => void) | undefined;
  const wake = () => {
    const fn = notify;
    notify = undefined;
    fn?.();
  };
  const end = () => {
    if (ended) return;
    ended = true;
    wake();
  };
  const stream: AsyncIterable<SdkEvent> = {
    [Symbol.asyncIterator]() {
      return {
        async next(): Promise<IteratorResult<SdkEvent>> {
          for (;;) {
            const value = queue.shift();
            if (value !== undefined) return { value, done: false };
            if (ended) return { value: undefined, done: true };
            await new Promise<void>((resolve) => {
              notify = resolve;
            });
          }
        },
        async return(): Promise<IteratorResult<SdkEvent>> {
          end();
          return { value: undefined, done: true };
        },
      };
    },
  };
  return {
    stream,
    push: (event) => {
      if (ended) throw new Error("pushed to an ended source");
      queue.push(event);
      wake();
    },
    end,
  };
}

type FakeClient = {
  client: SdkClient;
  prompts: SdkPromptInput[];
  permissions: SdkPermissionReplyInput[];
  questionReplies: SdkQuestionReplyInput[];
  questionRejects: string[];
  aborts: string[];
  updates: Array<{ sessionID: string; permission?: unknown }>;
};

function fakeClient(source: Source, abortable = true): FakeClient {
  const prompts: SdkPromptInput[] = [];
  const permissions: SdkPermissionReplyInput[] = [];
  const questionReplies: SdkQuestionReplyInput[] = [];
  const questionRejects: string[] = [];
  const aborts: string[] = [];
  const updates: Array<{ sessionID: string; permission?: unknown }> = [];
  let forks = 0;
  const client: SdkClient = {
    session: {
      create: async () => ({ data: { id: "s1" } }),
      promptAsync: async (input) => {
        prompts.push(input);
        return { data: {} };
      },
      abort: async ({ sessionID }) => {
        aborts.push(sessionID);
      },
      fork: async () => {
        forks += 1;
        return { data: { id: `s${forks + 1}` } };
      },
      update: async (input) => {
        updates.push({ sessionID: input.sessionID, permission: input.permission });
        return { data: { id: input.sessionID } };
      },
    },
    event: {
      subscribe: async (_input, options) => {
        if (abortable) {
          options?.signal?.addEventListener("abort", () => source.end(), { once: true });
        }
        return { stream: source.stream };
      },
    },
    permission: {
      reply: async (input) => {
        permissions.push(input);
        return { data: {} };
      },
    },
    question: {
      reply: async (input) => {
        questionReplies.push(input);
        return { data: {} };
      },
      reject: async ({ requestID }) => {
        questionRejects.push(requestID);
        return { data: {} };
      },
    },
  };
  return { client, prompts, permissions, questionReplies, questionRejects, aborts, updates };
}

function sessionOptions(overrides: Partial<SessionOptions> = {}): SessionOptions {
  return {
    directory: join(tmpdir(), "claude-local-driver-session-dir"),
    model: model("m1"),
    agent: "worker",
    rules: [],
    ...overrides,
  };
}

async function openSession(
  overrides: Partial<SessionOptions> = {},
  opts: { abortable?: boolean; graceMs?: number } = {},
) {
  const source = makeSource(opts.abortable ?? true);
  const fake = fakeClient(source, opts.abortable ?? true);
  const options = sessionOptions(overrides);
  const session = await createSession(fake.client, options, opts.graceMs ? { graceMs: opts.graceMs } : {});
  return { session, source, ...fake, options };
}

async function run(
  opened: Awaited<ReturnType<typeof openSession>>,
  events: SdkEvent[],
  text = "go",
) {
  const result = opened.session.prompt(text);
  for (const event of events) opened.source.push(event);
  opened.source.end();
  return result;
}

const idle = { type: "session.idle", properties: { sessionID: "s1" } } as const;

function toolEvent(args: {
  callID?: string;
  messageID?: string;
  tool?: string;
  status?: string;
  input?: Record<string, unknown>;
  error?: string;
}): SdkEvent {
  return {
    type: "message.part.updated",
    properties: {
      sessionID: "s1",
      part: {
        type: "tool",
        id: `part-${args.callID ?? "c1"}`,
        sessionID: "s1",
        messageID: args.messageID ?? "a1",
        callID: args.callID ?? "c1",
        tool: args.tool ?? "read",
        state: {
          status: args.status ?? "completed",
          input: args.input ?? { filePath: "a.ts" },
          ...(args.error ? { error: args.error, time: { start: 0, end: 1 } } : { time: { start: 0, end: 1 } }),
        },
      },
    },
  };
}

function messageEvent(args: {
  id?: string;
  cost?: number;
  input?: number;
  output?: number;
  error?: unknown;
}): SdkEvent {
  return {
    type: "message.updated",
    properties: {
      sessionID: "s1",
      info: {
        id: args.id ?? "a1",
        sessionID: "s1",
        role: "assistant",
        cost: args.cost ?? 0,
        tokens: {
          input: args.input ?? 0,
          output: args.output ?? 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
        providerID: "opencode-go",
        modelID: "m1",
        ...(args.error ? { error: args.error } : {}),
      },
    },
  };
}

describe("session reduction", () => {
  it("opens the configured agent and ruleset", async () => {
    const created: unknown[] = [];
    const source = makeSource();
    const fake = fakeClient(source);
    const rules = [{ permission: "bash", pattern: "npm test", action: "allow" as const }];
    const original = fake.client.session.create;
    fake.client.session.create = async (input) => {
      created.push(input);
      return original(input);
    };
    await createSession(fake.client, sessionOptions({ agent: "research", rules }));
    expect(created).toEqual([
      {
        directory: join(tmpdir(), "claude-local-driver-session-dir"),
        agent: RESEARCH_AGENT,
        model: { providerID: "opencode-go", id: "m1" },
        permission: rules,
      },
    ]);
    expect(WORKER_AGENT).toBe("claude-local-driver-worker");
  });

  it("counts turns, calls, usage and spend, and emits typed events", async () => {
    const opened = await openSession();
    const result = await run(opened, [
      toolEvent({ callID: "c1", messageID: "a1" }),
      messageEvent({ id: "a1", cost: 0.01, input: 10, output: 5 }),
      toolEvent({ callID: "c2", messageID: "a1" }),
      idle,
    ]);
    expect(result.error).toBeUndefined();
    expect(opened.session.totals()).toMatchObject({
      sessionID: "s1",
      turns: 1,
      calls: 2,
      usage: { inputTokens: 10, outputTokens: 5 },
      spend: { "opencode-go/m1": 0.01 },
    });
    expect(opened.prompts).toHaveLength(1);
    expect(opened.prompts[0]?.parts).toEqual([{ type: "text", text: "go" }]);

    const seen: string[] = [];
    opened.options.onEvent = undefined;
    const second = await openSession({ onEvent: (event) => seen.push(event.type) });
    await run(second, [
      toolEvent({}),
      {
        type: "message.part.updated",
        properties: {
          sessionID: "s1",
          part: { type: "text", id: "t1", sessionID: "s1", messageID: "a1", text: "hello" },
        },
      },
      messageEvent({}),
      idle,
    ]);
    expect(seen).toContain("tool");
    expect(seen).toContain("text");
    expect(seen).toContain("usage");
    expect(seen).toContain("idle");
    expect(seen).toContain("raw");
  });

  it("keeps the last message's text and the finish tool report", async () => {
    const opened = await openSession();
    const finishInput = {
      summary: "Fixed it",
      risks: ["one"],
      review: ["a.ts:1-2"],
      missing: [],
      repro: "npm test",
      disagree: "none",
    };
    const result = await run(opened, [
      {
        type: "message.part.updated",
        properties: {
          sessionID: "s1",
          part: { type: "text", id: "t1", sessionID: "s1", messageID: "a1", text: "all done" },
        },
      },
      toolEvent({ tool: "finish", input: finishInput }),
      idle,
    ]);
    expect(result.text).toBe("all done");
    expect(result.finish).toEqual(finishInput);
  });

  it("records a ruleset-denied tool and a provider HTTP status", async () => {
    const opened = await openSession();
    const result = await run(opened, [
      toolEvent({
        status: "error",
        input: { filePath: ".env" },
        error: "The user has specified a rule which prevents you from using this tool.",
      }),
      messageEvent({ error: { name: "APIError", data: { message: "bad credit", statusCode: 402 } } }),
      idle,
    ]);
    expect(opened.session.totals().rejections).toEqual([
      { kind: "denied", permission: "read", what: ".env" },
    ]);
    expect(result.error).toBe("bad credit");
    expect(result.httpStatus).toBe(402);
  });

  it("answers a question with one answer per question", async () => {
    const asked: string[][] = [];
    const opened = await openSession({
      askQuestions: async (questions) => {
        asked.push(questions.map((question) => question.text));
        return ["B"];
      },
    });
    await run(opened, [
      {
        type: "question.asked",
        properties: {
          sessionID: "s1",
          id: "q1",
          questions: [
            { question: "Which approach?", header: "Approach", options: [{ label: "A", description: "" }, { label: "B", description: "" }] },
          ],
        },
      },
      idle,
    ]);
    expect(asked).toEqual([["Which approach?"]]);
    expect(opened.questionReplies).toEqual([{ requestID: "q1", directory: join(tmpdir(), "claude-local-driver-session-dir"), answers: [["B"]] }]);
  });

  it("rejects a question when there is no one to ask", async () => {
    const opened = await openSession();
    await run(opened, [
      {
        type: "question.asked",
        properties: { sessionID: "s1", id: "q1", questions: [{ question: "Huh?", header: "H", options: [] }] },
      },
      idle,
    ]);
    expect(opened.questionRejects).toEqual(["q1"]);
    expect(opened.session.totals().rejections).toEqual([
      { kind: "asked", permission: "question", what: "Huh?" },
    ]);
  });

  it("allows once, remembers an always prefix, and refuses a rejected command again", async () => {
    const answers = ["once", "always", "reject"] as const;
    const asked: Array<{ command: string; prefix: string }> = [];
    const opened = await openSession({
      askPermission: async (request) => {
        asked.push({ command: request.command, prefix: request.prefix });
        return answers[asked.length - 1] ?? "reject";
      },
    });
    const permission = (id: string, command: string): SdkEvent => ({
      type: "permission.asked",
      properties: {
        sessionID: "s1",
        id,
        permission: "bash",
        patterns: [command],
        metadata: { command },
        always: [],
      },
    });
    await run(opened, [
      permission("p1", "node scripts/run.js"),
      permission("p2", "npm test"),
      permission("p3", "npm test -- --watch"),
      permission("p4", "npx tsc --noEmit"),
      permission("p5", "npx tsc --noEmit"),
      idle,
    ]);
    expect(asked).toEqual([
      { command: "node scripts/run.js", prefix: "node" },
      { command: "npm test", prefix: "npm test" },
      { command: "npx tsc --noEmit", prefix: "npx tsc" },
    ]);
    expect(opened.permissions.map((reply) => [reply.requestID, reply.reply])).toEqual([
      ["p1", "once"],
      ["p2", "once"],
      ["p3", "once"],
      ["p4", "reject"],
      ["p5", "reject"],
    ]);
    expect(opened.permissions[3]?.message).toContain("refused");
    expect(opened.permissions[4]?.message).toContain("refused");
  });

  it("never asks for a hard-denied command", async () => {
    const opened = await openSession({ askPermission: async () => "once" });
    await run(opened, [
      {
        type: "permission.asked",
        properties: {
          sessionID: "s1",
          id: "p1",
          permission: "bash",
          patterns: ["npm install left-pad"],
          metadata: { command: "npm install left-pad" },
          always: [],
        },
      },
      idle,
    ]);
    expect(opened.permissions).toHaveLength(1);
    expect(opened.permissions[0]?.reply).toBe("reject");
    expect(opened.permissions[0]?.message).toContain("Not allowed");
    expect(opened.session.totals().rejections[0]?.kind).toBe("asked");
  });

  it("stops the run on a provider limit", async () => {
    const opened = await openSession();
    const result = await run(opened, [
      {
        type: "session.status",
        properties: {
          sessionID: "s1",
          status: {
            type: "retry",
            attempt: 1,
            message: "rate limited",
            next: Date.now() + 120_000,
            action: { reason: "account_rate_limit", message: "daily limit", provider: "opencode-go" },
          },
        },
      },
    ]);
    expect(result.limit).toEqual({
      model: "opencode-go/m1",
      reason: "account_rate_limit",
      message: "daily limit",
      next: expect.any(Number),
    });
    expect(opened.aborts).toEqual(["s1"]);
  });

  it("ends an aborted run after the grace backstop", async () => {
    const controller = new AbortController();
    const opened = await openSession({ signal: controller.signal }, { abortable: false, graceMs: 20 });
    const result = opened.session.prompt("work");
    controller.abort();
    await expect(result).resolves.toMatchObject({ error: "aborted" });
    expect(opened.aborts).toEqual(["s1"]);
    expect(ABORT_GRACE_MS).toBe(10_000);
  });

  it("forks a session and re-applies the ruleset when the fork has none", async () => {
    const rules = [{ permission: "read", pattern: "*", action: "allow" as const }];
    const opened = await openSession({ rules });
    expect(opened.session).toBeInstanceOf(OpencodeSession);
    await expect(opened.session.rotate()).resolves.toBe(true);
    expect(opened.session.id).toBe("s2");
    expect(opened.updates).toEqual([{ sessionID: "s2", permission: rules }]);
  });
});

// ---------------------------------------------------------------- engine boot

function fakeProcess(behavior: "exit" | "listen", pid = 4242): { proc: SpawnedProcess; kills: NodeJS.Signals[] } {
  const kills: NodeJS.Signals[] = [];
  const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
  const proc = {
    pid,
    exitCode: behavior === "exit" ? 1 : null,
    stdout: {
      on: (_event: "data", listener: (chunk: Buffer | string) => void) => {
        if (behavior === "listen") {
          queueMicrotask(() => listener("opencode server listening on http://127.0.0.1:41234\n"));
        }
      },
    },
    stderr: { on: () => {} },
    on: (event: string, listener: (...args: never[]) => void) => {
      const list = handlers.get(event) ?? [];
      list.push(listener as (...args: unknown[]) => void);
      handlers.set(event, list);
    },
  } as unknown as SpawnedProcess;
  if (behavior === "exit") {
    queueMicrotask(() => {
      for (const listener of handlers.get("exit") ?? []) listener(1, null);
    });
  }
  return { proc, kills };
}

function bootOptions(root: string, proc: SpawnedProcess, kills: NodeJS.Signals[] = []) {
  return {
    root,
    env: { HOME: root, PATH: "" },
    provider: { provider: "opencode-go", via: "login" } as const,
    route: route(model("m1")),
    spawnImpl: () => proc,
    killImpl: (_pid: number | undefined, signal: NodeJS.Signals) => {
      kills.push(signal);
      proc.exitCode = 0;
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ version: OPENCODE_PIN }),
    }),
    createClientImpl: () => fakeClient(makeSource()).client,
    bootTimeoutMs: 1_000,
  };
}

describe("engine boot", () => {
  it("fails with ENGINE_UNAVAILABLE when the server exits before listening", async () => {
    const dir = await tempDir();
    const { proc } = fakeProcess("exit");
    await expect(createOpencodeEngine(bootOptions(dir, proc))).rejects.toMatchObject({
      code: "ENGINE_UNAVAILABLE",
    });
  });

  it("boots from the listening line, checks the pin and starts sessions", async () => {
    const dir = await tempDir();
    const { proc, kills } = fakeProcess("listen");
    const engine: OpencodeEngine = await createOpencodeEngine(bootOptions(dir, proc, kills));
    const session = await engine.start(sessionOptions({ directory: dir }));
    expect(session.id).toBe("s1");
    expect(await readFile(join(dir, ".claude-local-driver", "opencode", "opencode.json"), "utf8")).toContain("small_model");
    engine.stop();
    expect(kills).toEqual(["SIGTERM"]);
  });

  it("refuses a provider change while held", async () => {
    const dir = await tempDir();
    const { proc } = fakeProcess("listen");
    const engine = await createOpencodeEngine(bootOptions(dir, proc));
    const release = engine.hold();
    await expect(
      engine.start(sessionOptions({ directory: dir, model: model("m1", "local") })),
    ).rejects.toMatchObject({ code: "OPERATION_IN_PROGRESS" });
    release();
  });
});

describe("http client", () => {
  it("creates a session, prompts, and streams SSE events over HTTP", async () => {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      seen.push(`${req.method} ${url.pathname}${url.search}`);
      if (req.method === "POST" && url.pathname === "/session") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ id: "s-http" }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/session/s-http/prompt_async") {
        res.statusCode = 204;
        res.end();
        return;
      }
      if (req.method === "GET" && url.pathname === "/event") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ type: "server.connected", properties: {} })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: "session.idle", properties: { sessionID: "s-http" } })}\n\n`);
        res.end();
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const address = server.address();
      if (typeof address !== "object" || address === null) throw new Error("expected address");
      const client = createHttpClient({ baseUrl: `http://127.0.0.1:${address.port}` });
      const created = await client.session.create({ directory: "/repo" });
      expect(created.data?.id).toBe("s-http");
      const { stream } = await client.event.subscribe({ directory: "/repo" });
      const events: string[] = [];
      for await (const event of stream) events.push(event.type);
      expect(events).toEqual(["server.connected", "session.idle"]);
      const prompted = await client.session.promptAsync({ sessionID: "s-http", directory: "/repo", parts: [{ type: "text", text: "hi" }] });
      expect(prompted.error).toBeUndefined();
      expect(seen).toContain("POST /session?directory=%2Frepo");
      expect(seen).toContain("POST /session/s-http/prompt_async?directory=%2Frepo");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
