import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Consent, JobRecord } from "../src/domain.js";
import { authFile } from "../src/providers/index.js";
import { main, type CliContext } from "../src/cli/index.js";
import { allow, excludeStateDir } from "../src/cli/allow.js";
import { disable } from "../src/cli/disable.js";
import { blockedWait, status, storageLine } from "../src/cli/status.js";
import { cleanup, clean } from "../src/cli/clean.js";
import { provider } from "../src/cli/provider.js";
import { guard, hook, patchEdits } from "../src/cli/hook.js";
import { scan, toolTarget, watchState } from "../src/cli/watch.js";
import { withModelPick } from "../src/cli/model.js";
import { userConfigPath } from "../src/config/index.js";
import { login } from "../src/cli/login.js";
import { PassThrough } from "node:stream";

const savedEnv = { ...process.env };
let root: string;
let xdg: string;

type Sink = { chunks: string[]; write(chunk: string): boolean };

function sink(): Sink {
  return {
    chunks: [],
    write(chunk: string) {
      this.chunks.push(chunk);
      return true;
    },
  };
}

function output(target: Sink): string {
  return target.chunks.join("");
}

function context(overrides: Partial<CliContext> = {}): CliContext {
  return {
    env: { ...process.env },
    cwd: root,
    stdout: sink(),
    stderr: sink(),
    stdin: process.stdin,
    isTTY: false,
    ...overrides,
  };
}

function git(args: string[]): void {
  execFileSync("git", args, { cwd: root, stdio: "ignore" });
}

function auth(ids: string[]): void {
  const file = authFile({ ...process.env });
  mkdirSync(join(file, ".."), { recursive: true });
  const entries: Record<string, unknown> = {};
  for (const id of ids) entries[id] = { type: "api", key: "sk-test" };
  writeFileSync(file, `${JSON.stringify(entries, null, 2)}\n`);
}

function userConfig(value: Record<string, unknown>): void {
  const file = userConfigPath({ ...process.env });
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function readUser(): Record<string, unknown> {
  return JSON.parse(readFileSync(userConfigPath({ ...process.env }), "utf8")) as Record<string, unknown>;
}

function consent(): Consent {
  return JSON.parse(readFileSync(join(root, ".claude-local-driver", "consent.json"), "utf8")) as Consent;
}

function jobFolder(id: string, record: Record<string, unknown>, result = "RUNNING"): void {
  const dir = join(root, ".claude-local-driver", "jobs", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "result.json"), `${JSON.stringify({ format: "claude-local-driver/1", job: id, ...record })}\n`);
  writeFileSync(join(dir, "result.txt"), `${result} ${id} step=1\n`);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cld-cli-repo-"));
  xdg = mkdtempSync(join(tmpdir(), "cld-cli-xdg-"));
  process.env.HOME = join(xdg, "home");
  process.env.XDG_CONFIG_HOME = join(xdg, "config");
  process.env.XDG_DATA_HOME = join(xdg, "data");
  process.env.XDG_STATE_HOME = join(xdg, "state");
  delete process.env.OLLAMA_API_KEY;
  delete process.env.CLD_ALLOW_EDITS;
  mkdirSync(process.env.HOME, { recursive: true });
  git(["init", "-q"]);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(xdg, { recursive: true, force: true });
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key];
  }
  Object.assign(process.env, savedEnv);
});

describe("allow", () => {
  it("writes all-models consent and excludes the state dir locally", () => {
    auth(["opencode-go"]);
    const ctx = context();
    expect(allow([], ctx)).toBe(0);
    const stored = consent();
    expect(stored.mode).toBe("all");
    expect(stored.provider).toBe("opencode-go");
    expect(stored.approvedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(output(ctx.stdout as Sink)).toContain("models: opencode-go/deepseek-v4.1-flash");
    const exclude = readFileSync(join(root, ".git", "info", "exclude"), "utf8");
    expect(exclude).toContain(".claude-local-driver/");
    // A second allow is idempotent and does not duplicate the line.
    expect(excludeStateDir(root)).toBe(false);
    expect(readFileSync(join(root, ".git", "info", "exclude"), "utf8").match(/\.claude-local-driver\//g)).toHaveLength(1);
  });

  it("records an explicit model list", () => {
    auth(["opencode-go"]);
    const ctx = context();
    expect(allow(["--models", "opencode-go/deepseek-v4.1-flash, opencode-go/glm-5.3"], ctx)).toBe(0);
    const stored = consent();
    expect(stored.mode).toBe("models");
    expect(stored.models).toEqual(["opencode-go/deepseek-v4.1-flash", "opencode-go/glm-5.3"]);
    expect(output(ctx.stdout as Sink)).toContain("models: opencode-go/deepseek-v4.1-flash");
  });

  it("records zero-retention consent for OpenRouter", () => {
    auth(["openrouter"]);
    const ctx = context();
    expect(allow(["--zdr-only"], ctx)).toBe(0);
    expect(consent().mode).toBe("zdr-only");
    expect(consent().provider).toBe("openrouter");
    expect(output(ctx.stdout as Sink)).toContain("models: openrouter/deepseek/deepseek-v4.1-flash");
  });

  it("rejects flags and refuses without a provider", () => {
    const bad = context();
    expect(allow(["--nope"], bad)).toBe(1);
    expect(output(bad.stdout as Sink)).toContain("✗ usage:");

    const none = context();
    expect(allow([], none)).toBe(1);
    expect(output(none.stdout as Sink)).toContain("no worker provider");
  });

  it("works outside a git repository without creating .git, and accepts --dir or positional path", () => {
    auth(["opencode-go"]);
    const outside = context({ cwd: xdg });
    expect(allow([], outside)).toBe(0);
    expect(existsSync(join(xdg, ".claude-local-driver", "consent.json"))).toBe(true);
    expect(existsSync(join(xdg, ".git"))).toBe(false);

    const viaDir = context({ cwd: xdg });
    expect(allow(["--dir", root], viaDir)).toBe(0);
    expect(consent().mode).toBe("all");

    const positional = context({ cwd: xdg });
    expect(allow(["--zdr-only", root], positional)).toBe(0);
    expect(consent().mode).toBe("zdr-only");
  });
});

describe("disable", () => {
  it("revokes consent and turns off the edit guard", () => {
    auth(["opencode-go"]);
    expect(allow([], context())).toBe(0);
    expect(hook(["on"], context())).toBe(0);
    expect(existsSync(join(root, ".claude-local-driver", "consent.json"))).toBe(true);
    expect(existsSync(join(root, ".claude-local-driver", "hook.json"))).toBe(true);

    const ctx = context();
    expect(disable([], ctx)).toBe(0);
    expect(output(ctx.stdout as Sink)).toContain("reverted to normal mode");
    expect(existsSync(join(root, ".claude-local-driver", "consent.json"))).toBe(false);
    expect(existsSync(join(root, ".claude-local-driver", "hook.json"))).toBe(false);

    const again = context();
    expect(disable([], again)).toBe(0);
    expect(output(again.stdout as Sink)).toContain("already in normal mode");
  });
});

describe("status", () => {
  it("prints provider, consent, storage, job headlines and spend", () => {
    auth(["opencode-go"]);
    expect(allow([], context())).toBe(0);
    // A RUNNING record whose server pid is gone is listed under recent.
    jobFolder("jaaaa", { status: "RUNNING", steps: "1", usage: { turns: 2 }, pid: 999_999 });
    const ctx = context();
    expect(status([], ctx)).toBe(0);
    const text = output(ctx.stdout as Sink);
    expect(text).toContain("claude-local-driver provider=opencode-go preset=");
    expect(text).toContain("consent: all models");
    expect(text).toMatch(/storage: .* in \.claude-local-driver \(\d+ job folders, \d+ worktrees\)/);
    expect(text).toContain("running: none");
    expect(text).toContain("recent:");
    expect(text).toContain("RUNNING jaaaa step=1 turns=2");
    expect(text).toContain("spend:");
  });

  it("reports a missing consent and an empty repository", () => {
    const ctx = context();
    expect(status([], ctx)).toBe(0);
    const text = output(ctx.stdout as Sink);
    expect(text).toContain("consent: not given");
    expect(text).toContain("running: none");
    expect(text).toContain("recent: none");

    const outside = context({ cwd: xdg });
    expect(status([], outside)).toBe(0);
    expect(output(outside.stdout as Sink)).toContain("consent: not given");
  });

  it("formats blocked waits and storage", () => {
    const now = Date.now();
    const record = {
      status: "BLOCKED",
      timing: { startedAt: new Date(now - 5 * 60_000), endedAt: null, ms: 0, blockedAt: new Date(now - 3 * 60_000) },
    } as unknown as JobRecord;
    expect(blockedWait(record, now)).toBe(" (blocked 3m)");
    expect(blockedWait({ ...record, status: "OK" }, now)).toBe("");
    expect(storageLine(root)).toContain("0 job folders");
  });
});

describe("clean", () => {
  it("keeps in-retention jobs and removes expired worktrees and logs", () => {
    const now = Date.now();
    const old = new Date(now - 10 * 86_400_000);
    const recent = new Date(now - 86_400_000);
    jobFolder(
      "jaaaa",
      { status: "OK", pid: 1, timing: { startedAt: old, endedAt: old, ms: 1 } },
      "OK",
    );
    jobFolder(
      "jbbbb",
      { status: "OK", pid: 1, timing: { startedAt: recent, endedAt: recent, ms: 1 } },
      "OK",
    );
    mkdirSync(join(root, ".claude-local-driver", "worktrees", "jaaaa"), { recursive: true });

    const result = cleanup(root, { unlanded_worktree_days: 2, job_log_days: 7 }, [], { now });
    expect(result.removed.join("\n")).toContain("worktree jaaaa");
    expect(result.removed.join("\n")).toContain("job jaaaa");
    expect(result.kept.join("\n")).toContain("job jbbbb");
    expect(existsSync(join(root, ".claude-local-driver", "jobs", "jaaaa"))).toBe(false);
    expect(existsSync(join(root, ".claude-local-driver", "worktrees", "jaaaa"))).toBe(false);
    expect(existsSync(join(root, ".claude-local-driver", "jobs", "jbbbb"))).toBe(true);
  });

  it("--all removes everything not in flight and the command reports counts", () => {
    const now = Date.now();
    jobFolder("jcccc", { status: "OK", pid: 1, timing: { startedAt: new Date(now), endedAt: new Date(now), ms: 0 } }, "OK");
    expect(cleanup(root, { unlanded_worktree_days: 2, job_log_days: 7 }, [], { all: true, now }).removed.length).toBe(1);
    const ctx = context();
    expect(clean(["--all"], ctx)).toBe(0);
    expect(output(ctx.stdout as Sink)).toContain("✓ removed 0, kept 0");
    const bad = context();
    expect(clean(["--bogus"], bad)).toBe(1);
  });
});

describe("provider", () => {
  it("lists usable providers and switches the user config", async () => {
    auth(["opencode-go", "deepseek"]);
    userConfig({ provider: "opencode-go" });
    const list = context();
    expect(await provider([], list)).toBe(0);
    expect(output(list.stdout as Sink)).toContain("opencode-go  OpenCode Go  (in use)");
    expect(output(list.stdout as Sink)).toContain("deepseek  DeepSeek");

    const switched = context();
    expect(await provider(["deepseek"], switched)).toBe(0);
    expect(readUser().provider).toBe("deepseek");
    expect(output(switched.stdout as Sink)).toContain("now using DeepSeek");

    const unusable = context();
    expect(await provider(["openrouter"], unusable)).toBe(1);
    expect(output(unusable.stdout as Sink)).toContain("is not set up yet");
  });
});

describe("hooks", () => {
  const edit = (session: string, prompt: string, lines: number, path = "a.ts"): string =>
    JSON.stringify({
      cwd: root,
      session_id: session,
      prompt_id: prompt,
      tool_name: "Edit",
      tool_input: { file_path: path, old_string: "", new_string: Array(lines).fill("x").join("\n") },
    });

  it("denies a large edit, a third edit to one file, and Bash file writes; plans are exempt", () => {
    mkdirSync(join(root, ".claude-local-driver"), { recursive: true });
    writeFileSync(join(root, ".claude-local-driver", "hook.json"), "{}\n");
    const ctx = context();

    const large = guard(edit("s1", "p1", 25), ctx);
    expect(large).toBeDefined();
    expect(JSON.parse(large ?? "{}").hookSpecificOutput.permissionDecision).toBe("deny");

    expect(guard(edit("s2", "p2", 2), ctx)).toBeUndefined();
    expect(guard(edit("s2", "p2", 2), ctx)).toBeUndefined();
    const third = guard(edit("s2", "p2", 2), ctx);
    expect(third).toContain("3rd edit to a.ts");

    expect(guard(edit("s3", "p3", 100, ".plan/step.md"), ctx)).toBeUndefined();
    expect(guard(JSON.stringify({ cwd: root, tool_name: "Bash", tool_input: { command: "echo hi > out.txt" } }), ctx)).toContain("Bash writing");
    expect(guard(JSON.stringify({ cwd: root, tool_name: "Bash", tool_input: { command: "cat README.md" } }), ctx)).toBeUndefined();
    expect(
      guard(JSON.stringify({ cwd: root, tool_name: "Bash", tool_input: { command: "echo hi > .plan/note.md" } }), ctx),
    ).toBeUndefined();

    expect(guard("{not json", ctx)).toBeUndefined();
    expect(guard(edit("s4", "p4", 50), { ...ctx, env: { ...process.env, CLD_ALLOW_EDITS: "1" } })).toBeUndefined();
  });

  it("allows every edit when the guard is off", () => {
    const ctx = context();
    expect(guard(edit("s1", "p1", 50), ctx)).toBeUndefined();
    expect(guard(JSON.stringify({ cwd: root, tool_name: "Bash", tool_input: { command: "echo hi > out.txt" } }), ctx)).toBeUndefined();
  });

  it("toggles the guard and reports its state", () => {
    const on = context();
    expect(hook(["on"], on)).toBe(0);
    expect(existsSync(join(root, ".claude-local-driver", "hook.json"))).toBe(true);
    expect(output(on.stdout as Sink)).toContain("edit guard on");
    const show = context();
    expect(hook([], show)).toBe(0);
    expect(output(show.stdout as Sink)).toContain("edit guard on");
    const off = context();
    expect(hook(["off"], off)).toBe(0);
    expect(existsSync(join(root, ".claude-local-driver", "hook.json"))).toBe(false);
    expect(output(off.stdout as Sink)).toContain("edit guard off");
    const bad = context();
    expect(hook(["sideways"], bad)).toBe(1);
  });

  it("parses Codex patch file sections", () => {
    expect(
      patchEdits("*** Begin Patch\n*** Update File: src/a.ts\n@@\n-old\n+new\n*** Add File: b.ts\n+x\n*** End Patch"),
    ).toEqual([
      { path: "src/a.ts", lines: 2 },
      { path: "b.ts", lines: 1 },
    ]);
  });
});

describe("watch", () => {
  function eventsLine(event: Record<string, unknown>): string {
    return `${JSON.stringify(event)}\n`;
  }

  it("tails a synthetic events file and prints the verdict", () => {
    const dir = join(root, ".claude-local-driver", "jobs", "jaaaa");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "request.json"), JSON.stringify({ steps: "1", requestedModel: "opencode-go/deepseek-v4.1-flash" }));
    writeFileSync(join(dir, "result.txt"), "RUNNING jaaaa step=1 turns=1\n");
    const worktree = join(root, ".claude-local-driver", "worktrees", "jaaaa");
    writeFileSync(
      join(dir, "events.jsonl"),
      eventsLine({
        type: "tool",
        turn: 1,
        tool: "edit",
        status: "completed",
        input: { filePath: join(worktree, "src", "a.ts") },
      }) + eventsLine({ type: "tool", turn: 1, tool: "bash", status: "running", input: { command: "npm test" } }),
    );

    const state = watchState(root);
    const first = scan(state);
    expect(first[0]).toContain("▶ jaaaa · steps 1 · deepseek-v4.1-flash");
    expect(first).toContain("  jaaaa  edit src/a.ts");

    appendFileSync(
      join(dir, "events.jsonl"),
      eventsLine({ type: "tool", turn: 2, tool: "bash", status: "error", input: { command: "npm test -- a" } }),
    );
    writeFileSync(join(dir, "result.txt"), "OK jaaaa step=1 files=1\n");
    const second = scan(state);
    expect(second).toContain("  jaaaa  bash npm test -- a ✗");
    expect(second).toContain("■ jaaaa OK jaaaa step=1 files=1");
    expect(scan(state)).toEqual([]);
  });

  it("skips a job that finished before watch started", () => {
    const dir = join(root, ".claude-local-driver", "jobs", "jbbbb");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "result.txt"), "OK jbbbb step=1 files=1\n");
    writeFileSync(join(dir, "events.jsonl"), eventsLine({ type: "tool", turn: 1, tool: "read", status: "completed", input: {} }));
    expect(scan(watchState(root))).toEqual([]);
  });

  it("shortens a tool target against the job worktree", () => {
    expect(toolTarget("read", { filePath: "/repo/.claude-local-driver/worktrees/jaaaa/src/b.ts" }, "/repo/.claude-local-driver/worktrees/jaaaa")).toBe("src/b.ts");
    expect(toolTarget("bash", { command: "npm test\nmore" }, "")).toBe("npm test");
  });
});

describe("model pick", () => {
  it("keeps roles the picker does not own and replaces the fallback", () => {
    const next = withModelPick(
      { implement: "opencode-go/deepseek-v4.1-flash", research: "opencode-go/qwen3.8-flash", fallback: ["opencode-go/glm-5.3"] },
      { main: "opencode-go/glm-5.3", effort: "high", fallback: "opencode-go/kimi-k3" },
    );
    expect(next.research).toBe("opencode-go/qwen3.8-flash");
    expect(next.fallback).toEqual(["opencode-go/kimi-k3"]);
    expect(next.variants).toEqual({ "opencode-go/glm-5.3": "high" });

    const none = withModelPick(next, { main: "opencode-go/glm-5.3", fallback: "none" });
    expect(none.fallback).toBeUndefined();
    expect(none.variants).toBeUndefined();
  });
});

describe("main", () => {
  it("routes allow and exits 1 on usage errors", async () => {
    auth(["opencode-go"]);
    const ok = context();
    expect(await main(["allow"], { ...ok })).toBe(0);
    expect(output(ok.stdout as Sink)).toContain("models:");

    for (const argv of [["allow", "--nope"], ["clean", "--bogus"], ["status", "extra"], ["model", "--effort", "high"]]) {
      const ctx = context();
      expect(await main(argv, { ...ctx })).toBe(1);
    }
  });
});

describe("login --local", () => {
  it("accepts a plain http custom endpoint and a pasted key with a warning", async () => {
    const input = new PassThrough();
    const prompts = ["http://example.com/v1\n", "sk-pasted-key-123456\n", "qwen2.5-coder\n"];
    const chunks: string[] = [];
    const outSink: Sink = {
      chunks,
      write(chunk: string) {
        chunks.push(chunk);
        if (chunk.includes(": ") && prompts.length > 0) input.write(prompts.shift());
        return true;
      },
    };
    const ctx = context({ stdin: input as unknown as NodeJS.ReadStream, stdout: outSink, stderr: outSink, isTTY: true });
    const code = await login(["--local"], ctx);
    expect(code).toBe(0);
    expect(output(outSink)).toContain("unencrypted");
    const saved = readUser();
    expect(saved.provider).toBe("local");
    const local = saved.local as { base_url?: string; api_key_file?: string };
    expect(local.base_url).toBe("http://example.com/v1");
    expect(readFileSync(local.api_key_file ?? "", "utf8").trim()).toBe("sk-pasted-key-123456");
  });
});
