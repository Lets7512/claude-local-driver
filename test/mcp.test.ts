import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Provider, Route, Engine } from "../src/domain.js";
import { OPENCODE_PIN } from "../src/engine/index.js";
import { buildServer, hostInstructions, instructions, type McpDeps } from "../src/mcp/index.js";

const PROVIDER: Provider = { provider: "openrouter", via: "login" };

const temps: string[] = [];
const clients: Client[] = [];
const servers: McpServer[] = [];
const savedEnv = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, HOME: process.env.HOME };

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=test", ...args], {
    cwd,
    stdio: "ignore",
  });
}

async function tempDir(prefix = "cld-mcp-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

async function tempRepo(): Promise<string> {
  const dir = await tempDir("cld-mcp-repo-");
  writeFileSync(join(dir, "README.md"), "# test\n");
  git(dir, "init");
  git(dir, "add", ".");
  git(dir, "commit", "-m", "init");
  return dir;
}

function writeRepoConfig(repo: string, value: unknown): void {
  writeFileSync(join(repo, "claude-local-driver.json"), JSON.stringify(value));
}

function fakeEngine(): Engine {
  return {
    start: async () => {
      throw new Error("the fake engine starts no sessions");
    },
    release: async () => undefined,
    hold: () => () => undefined,
  };
}

async function connect(server: McpServer): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  servers.push(server);
  clients.push(client);
  return client;
}

function textOf(result: unknown): string {
  const content = typeof result === "object" && result !== null && "content" in result ? result.content : undefined;
  const block: unknown = Array.isArray(content) ? content[0] : undefined;
  const shape = typeof block === "object" && block !== null ? (block as { type?: unknown; text?: unknown }) : undefined;
  if (shape?.type !== "text" || typeof shape.text !== "string") throw new Error("expected a text tool result");
  return shape.text;
}

function restoreEnv(key: "XDG_CONFIG_HOME" | "HOME", value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

async function start(deps: McpDeps = {}): Promise<Client> {
  return connect(buildServer({ provider: PROVIDER, prepare: () => undefined, ...deps }));
}

beforeEach(async () => {
  const root = await tempDir("cld-mcp-env-");
  process.env.XDG_CONFIG_HOME = join(root, "xdg");
  process.env.HOME = join(root, "home");
  mkdirSync(join(root, "home"), { recursive: true });
});

afterEach(async () => {
  restoreEnv("XDG_CONFIG_HOME", savedEnv.XDG_CONFIG_HOME);
  restoreEnv("HOME", savedEnv.HOME);
  await Promise.all(clients.splice(0).map((client) => client.close().catch(() => undefined)));
  await Promise.all(servers.splice(0).map((server) => server.close().catch(() => undefined)));
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("instructions", () => {
  it("explains every result word and stays under the 4,096-character cut", () => {
    const text = instructions();
    for (const word of [
      "OK",
      "PARTIAL",
      "FAIL",
      "FAIL check=env",
      "BLOCKED",
      "RUNNING",
      "CONFLICT",
      "TIMEOUT",
      "BUDGET",
      "PROVIDER",
      "CONSENT",
    ]) {
      expect(text).toContain(word);
    }
    expect(text).toContain("delegate");
    expect(text.length).toBeLessThanOrEqual(4096);
  });

  it("maps Codex's sonnet policies to self and its ask policy to chat", async () => {
    const repo = await tempRepo();

    writeRepoConfig(repo, { hard_tasks: "sonnet", takeover: "sonnet" });
    const codex = hostInstructions("codex", repo);
    expect(codex).toContain("do it yourself instead of delegating");
    expect(codex).toContain("do the task yourself");
    expect(codex).not.toContain("Agent tool with model: sonnet");

    writeRepoConfig(repo, { hard_tasks: "delegate", takeover: "ask" });
    const ask = hostInstructions("codex", repo);
    expect(ask).toContain("ask the user in chat");
    expect(hostInstructions("claude", repo)).toContain("stop and ask the user one question");
  });
});

describe("buildServer", () => {
  it("lists exactly the six upstream tool names, with delegate and research always loaded", async () => {
    const client = await start({ cwd: await tempDir() });
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(["delegate", "jobs", "land", "ping", "reply", "research"]);
    for (const name of ["delegate", "research"]) {
      expect(tools.find((tool) => tool.name === name)?._meta).toMatchObject({ "anthropic/alwaysLoad": true });
    }
  });

  it("pings through a fake engine and reports version, provider and root", async () => {
    const dir = await tempDir();
    let booted = 0;
    const client = await start({
      cwd: dir,
      version: "9.9.9",
      engineFor: async (_root: string, _route?: Route) => {
        booted += 1;
        return fakeEngine();
      },
    });
    const text = textOf(await client.callTool({ name: "ping", arguments: {} }));
    expect(text).toContain("OK claude-local-driver 9.9.9");
    expect(text).toContain(`opencode=${OPENCODE_PIN}`);
    expect(text).toContain("provider=openrouter via=login");
    expect(text).toContain(`root=${dir}`);
    expect(booted).toBe(1);
  });

  it("returns NO_PROVIDER without touching the engine when nothing is configured", async () => {
    const client = await start({ cwd: await tempDir(), provider: null });
    const text = textOf(await client.callTool({ name: "ping", arguments: {} }));
    expect(text).toContain("FAIL reason: no worker provider");
  });

  it("delegates through the fake job layer, redacts keys, and hints gitignore once per process", async () => {
    const repo = await tempRepo();
    const roots: string[] = [];
    const client = await start({
      cwd: repo,
      gitignoreHint: () => "hint: test gitignore offer",
      delegate: async (req) => {
        roots.push(req.root ?? "");
        return "OK job=j7f3a sk-abcdefghijklmnopqrstuvwxyz";
      },
    });

    const first = textOf(await client.callTool({ name: "delegate", arguments: { task: "add a check" } }));
    expect(first).toContain("OK job=j7f3a [redacted]");
    expect(first).not.toContain("sk-abcdefghijklmnopqrstuvwxyz");
    expect(first).toContain("hint: test gitignore offer");
    expect(roots).toEqual([repo]);

    const second = textOf(await client.callTool({ name: "delegate", arguments: { task: "add another check" } }));
    expect(second).not.toContain("hint:");
    expect(second).toContain("[redacted]");
  });

  it("turns a thrown tool failure into a FAIL block", async () => {
    const repo = await tempRepo();
    const client = await start({
      cwd: repo,
      delegate: async () => {
        throw new Error("consent is missing");
      },
    });
    const text = textOf(await client.callTool({ name: "delegate", arguments: { task: "change it" } }));
    expect(text).toBe("FAIL reason: consent is missing");
  });
});
