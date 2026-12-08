import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  Clock,
  Config,
  DisposableTimer,
  Engine,
  EngineEvent,
  EngineSession,
  Group,
  JobRecord,
  Provider,
  Route,
  SessionOptions,
  Totals,
  TurnResult,
  Usage,
} from "../src/domain.js";
import { IdGenerator } from "../src/util/ids.js";
import { ensureDir, writeJsonAtomic } from "../src/util/atomic.js";
import { createLogger } from "../src/util/log.js";
import { loadConfig } from "../src/config/index.js";
import { fullRoute } from "../src/routing/index.js";
import { parsePlan, selectGroups } from "../src/plan/index.js";
import { JobBudget } from "../src/jobs/budget.js";
import { runAttempts, type AttemptOutcome, type VerifyAttempt } from "../src/jobs/attempts.js";
import {
  RecordWriter,
  blockTokensApprox,
  finalizeRecord,
  newJobDir,
  readRecord,
  records,
  TEST_FILE,
} from "../src/jobs/record.js";
import { parseAnswers, permissionChoice, blockedJobs } from "../src/jobs/questions.js";
import { checkRepro } from "../src/jobs/repro.js";
import { createWorktree, removeWorktree } from "../src/workspace/index.js";
import { recoverJobs } from "../src/jobs/runner.js";
import {
  blockedFor,
  delegate,
  jobsTool,
  landJobs,
  replyTool,
  runGroup,
} from "../src/jobs/runner.js";
import type { DelegateContext, GroupRun, JobHandle, SharedContext } from "../src/jobs/contract.js";

// ---------------------------------------------------------------- harness

const roots: string[] = [];
const savedEnv = { ...process.env };

beforeEach(() => {
  const home = mkdtempSync(join(tmpdir(), "cld-home-"));
  roots.push(home);
  process.env.XDG_CONFIG_HOME = join(home, "config");
  process.env.XDG_STATE_HOME = join(home, "state");
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_AUTHOR_NAME = "Test";
  process.env.GIT_AUTHOR_EMAIL = "test@example.com";
  process.env.GIT_COMMITTER_NAME = "Test";
  process.env.GIT_COMMITTER_EMAIL = "test@example.com";
});

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  for (const key of ["XDG_CONFIG_HOME", "XDG_STATE_HOME", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"]) {
    const saved = savedEnv[key];
    if (saved === undefined) delete process.env[key];
    else process.env[key] = saved;
  }
});

function git(root: string, args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function makeRepo(files: Record<string, string> = { "a.txt": "one\n" }): string {
  const root = mkdtempSync(join(tmpdir(), "cld-jobs-"));
  roots.push(root);
  git(root, ["init", "-q", "."]);
  git(root, ["config", "user.name", "Test"]);
  git(root, ["config", "user.email", "test@example.com"]);
  git(root, ["config", "commit.gpgsign", "false"]);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  git(root, ["add", "-A"]);
  git(root, ["commit", "-qm", "init"]);
  return root;
}

function writeConfig(root: string, limits: Partial<Config["limits"]> = {}): void {
  writeJsonAtomic(join(root, "claude-local-driver.json"), {
    link_dirs: [],
    limits: { max_turns: 25, max_minutes: 1, max_cost_usd: 5, ...limits },
  });
}

function writeConsent(root: string, provider = "deepseek"): void {
  ensureDir(join(root, ".claude-local-driver"));
  writeJsonAtomic(join(root, ".claude-local-driver", "consent.json"), {
    mode: "all",
    provider,
    approvedAt: new Date().toISOString(),
  });
}

const PLAN_OUT_FILE = `# create out

## 1 create out.txt
files: out.txt
do: write a file
done-when: \`test -f out.txt\`
`;

const PLAN_OUT = `# create out

## 1 create out.txt
files: out.txt
do: write the word ok
done-when: \`grep -q ok out.txt\`
`;

function planGroup(source = PLAN_OUT, spec = "1"): { group: Group; plan: ReturnType<typeof parsePlan> } {
  const plan = parsePlan(source);
  return { plan, group: selectGroups(plan, spec)[0] as Group };
}

const usage = (costUsd = 0.001): Usage => ({
  inputTokens: 10,
  outputTokens: 5,
  reasoningTokens: 0,
  cacheRead: 0,
  cacheWrite: 0,
  costUsd,
});

type ScriptContext = {
  session: FakeSession;
  call: number;
  prompt: string;
  options: SessionOptions;
};

type Script = (ctx: ScriptContext) => Promise<TurnResult> | TurnResult;

class FakeSession implements EngineSession {
  readonly id = "ses_test";
  calls = 0;
  turnCount = 0;
  private readonly engine: FakeEngine;
  private readonly options: SessionOptions;

  constructor(engine: FakeEngine, options: SessionOptions) {
    this.engine = engine;
    this.options = options;
  }

  async prompt(prompt: string, opts?: { interrupt?: AbortSignal }): Promise<TurnResult> {
    this.calls += 1;
    this.turnCount += 1;
    this.options.onEvent?.({
      type: "tool",
      turn: this.turnCount,
      tool: "bash",
      input: { command: "work" },
      status: "running",
    });
    this.options.onEvent?.({ type: "usage", usage: usage(), turns: this.turnCount });
    if (opts?.interrupt?.aborted === true) return { text: "", interrupted: true };
    const work = Promise.resolve(this.engine.script({ session: this, call: this.calls, prompt, options: this.options }));
    if (opts?.interrupt === undefined) return work;
    const interrupted = new Promise<TurnResult>((resolve) => {
      opts.interrupt?.addEventListener("abort", () => resolve({ text: "", interrupted: true }), { once: true });
    });
    return Promise.race([work, interrupted]);
  }

  async rotate(): Promise<boolean> {
    return false;
  }

  totals(): Totals {
    const cost = this.calls * 0.001;
    return {
      sessionID: this.id,
      turns: this.turnCount,
      calls: this.calls,
      usage: usage(cost),
      rejections: [],
      spend: { [this.options.model.providerID + "/" + this.options.model.id]: cost },
    };
  }
}

class FakeEngine implements Engine {
  readonly sessions: FakeSession[] = [];
  lastOptions?: SessionOptions;

  readonly script: Script;

  constructor(script: Script) {
    this.script = script;
  }

  async start(options: SessionOptions): Promise<EngineSession> {
    this.lastOptions = options;
    const session = new FakeSession(this, options);
    this.sessions.push(session);
    return session;
  }

  async release(): Promise<void> {}

  hold(): () => void {
    return () => {};
  }
}

function routeFor(provider: Provider["provider"] = "deepseek"): Route {
  return fullRoute(provider, {});
}

function sharedFor(
  root: string,
  engine: FakeEngine,
  group: Group,
  plan: ReturnType<typeof parsePlan>,
  input: Partial<SharedContext["input"]> = {},
  extra: Partial<SharedContext & GroupRun> = {},
): SharedContext & GroupRun {
  const config = loadConfig(root);
  return {
    root,
    input: { plan: plan.title, steps: "1", ...input },
    plan,
    config,
    route: routeFor(),
    engine,
    provider: { provider: "deepseek", via: "config" },
    clock: {
      now: () => Date.now(),
      setTimeout: (fn, ms) => {
        const timer = setTimeout(fn, ms);
        return { cancel: () => clearTimeout(timer), unref: () => timer.unref() };
      },
    },
    ids: new IdGenerator(),
    logger: createLogger({ write: () => true }),
    progress: () => {},
    group,
    batch: null,
    ...extra,
  };
}

async function runToEnd(handle: JobHandle): Promise<string> {
  return handle.done;
}

async function waitFor(check: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the job");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function writeOut(options: SessionOptions, text: string): void {
  writeFileSync(join(options.directory, "out.txt"), text);
}

const finishOk = (summary = "done"): TurnResult => ({
  text: "",
  finish: { summary, risks: [], review: [], missing: [] },
});

// ---------------------------------------------------------------- budget

class FakeClock implements Clock {
  ms = 0;
  timers: { at: number; fn: () => void; cancelled: boolean }[] = [];

  now(): number {
    return this.ms;
  }

  setTimeout(fn: () => void, ms: number): DisposableTimer {
    const timer = { at: this.ms + ms, fn, cancelled: false };
    this.timers.push(timer);
    return { cancel: () => { timer.cancelled = true; } };
  }

  advance(ms: number): void {
    this.ms += ms;
    for (const timer of [...this.timers]) {
      if (!timer.cancelled && timer.at <= this.ms) {
        timer.cancelled = true;
        timer.fn();
      }
    }
  }

  active(): number {
    return this.timers.filter((timer) => !timer.cancelled).length;
  }
}

describe("JobBudget", () => {
  it("counts only working time, pauses idempotently, and stops once at the minute cap", () => {
    const clock = new FakeClock();
    const stops: string[] = [];
    const budget = new JobBudget(
      { maxTurns: 10, maxMinutes: 1, maxCostUsd: 1 },
      clock,
      (stop) => stops.push(stop.cap),
    );
    budget.startClock();
    expect(budget.remainingMs()).toBe(60_000);
    clock.advance(15_000);
    expect(budget.remainingMs()).toBe(45_000);
    budget.pause();
    budget.pause();
    clock.advance(120_000);
    expect(budget.remainingMs()).toBe(45_000);
    expect(clock.active()).toBe(0);
    expect(budget.stopReason).toBeUndefined();
    budget.resume();
    expect(clock.active()).toBe(1);
    clock.advance(44_000);
    expect(budget.stopReason).toBeUndefined();
    clock.advance(2_000);
    expect(budget.stopReason?.cap).toBe("minutes");
    expect(stops).toEqual(["minutes"]);
    clock.advance(60_000);
    expect(stops).toEqual(["minutes"]);
  });

  it("stops at the turn and cost caps", () => {
    const clock = new FakeClock();
    const budget = new JobBudget({ maxTurns: 2, maxMinutes: 10, maxCostUsd: 0.5 }, clock);
    budget.startClock();
    budget.chargeTurn();
    expect(budget.turnsUsed()).toBe(1);
    budget.chargeTurn();
    expect(budget.stopReason?.cap).toBe("turns");
    const cost = new JobBudget({ maxTurns: 10, maxMinutes: 10, maxCostUsd: 0.1 }, clock);
    cost.startClock();
    cost.chargeCost(0.05);
    expect(cost.stopReason).toBeUndefined();
    cost.chargeCost(0.06);
    expect(cost.stopReason?.cap).toBe("cost");
  });
});

// ---------------------------------------------------------------- attempts

describe("runAttempts", () => {
  function deps(scripted: string[]): Parameters<typeof runAttempts>[0] {
    let call = 0;
    const budget = { turnsUsed: () => 1 } as unknown as JobBudget;
    return {
      budget,
      turnCap: 5,
      escalationCap: 3,
      initialPrompt: "p",
      runPrompt: async (kind) => {
        const value = scripted[call] ?? "same";
        call += 1;
        return { result: { text: "" }, stop: kind === "initial" && value === "turn" ? { cap: "turns", reason: "cap" } : undefined };
      },
      verify: async (): Promise<VerifyAttempt> => {
        const value = scripted[call - 1];
        if (value === "pass") return { runs: [], tail: [] };
        return { runs: [], failed: { cmd: "c", ok: false, ms: 1, output: "FAIL", code: 1, signal: null }, tail: ["FAIL same"] };
      },
      fixPrompt: (n) => `fix ${n}`,
      escalationPrompt: () => "esc",
      hasDiff: () => true,
      tried: [],
    };
  }

  it("passes after two self-fixes and records each tried line", async () => {
    const input = deps(["fail", "fail", "fail", "pass"]);
    const outcome: AttemptOutcome = await runAttempts(input);
    expect(outcome.passed).toBe(true);
    expect(input.tried).toEqual(["fix 1: same failure", "fix 2: same failure", "esc: passed"]);
    expect(outcome.escalationRan).toBe(true);
  });

  it("stops fixing on an environment failure", async () => {
    const input = deps(["fail", "env"]);
    input.verify = async () => ({ runs: [], env: "missing node", tail: [] });
    const outcome = await runAttempts(input);
    expect(outcome.env).toBe("missing node");
    expect(input.tried).toEqual([]);
  });
});

// ---------------------------------------------------------------- record

describe("records", () => {
  it("creates one job directory and excludes live ids", () => {
    const root = makeRepo();
    const ids = new IdGenerator();
    const first = newJobDir(root, ids);
    const second = newJobDir(root, ids, [first.job]);
    expect(second.job).not.toBe(first.job);
    expect(existsSync(first.dir)).toBe(true);
    expect(existsSync(second.dir)).toBe(true);
  });

  it("writes result.json, result.txt and an approximate token count, then gzips events", () => {
    const root = makeRepo();
    const { job, dir } = newJobDir(root, new IdGenerator());
    const record = baseRecord(job);
    const writer = new RecordWriter(dir);
    writer.event({ type: "text", messageID: "m", text: "hello" });
    writer.write(record);
    const text = readFileSync(join(dir, "result.txt"), "utf8").trim();
    expect(text.startsWith("RUNNING")).toBe(true);
    expect(Number(readFileSync(join(dir, "tokens.txt"), "utf8"))).toBe(blockTokensApprox(text));
    expect(JSON.parse(readFileSync(join(dir, "result.json"), "utf8")).job).toBe(job);
    writer.gzipEvents();
    expect(existsSync(join(dir, "events.jsonl"))).toBe(false);
    expect(existsSync(join(dir, "events.jsonl.gz"))).toBe(true);
  });

  it("validates review ranges and caps them at five", () => {
    const root = makeRepo({ "a.txt": "1\n2\n3\n4\n5\n" });
    const record = baseRecord("j0001");
    record.review = [
      { path: "a.txt", start: 1, end: 2 },
      { path: "a.txt", start: 2, end: 3 },
      { path: "a.txt", start: 3, end: 4 },
      { path: "a.txt", start: 4, end: 5 },
      { path: "a.txt", start: 1, end: 5 },
      { path: "a.txt", start: 1, end: 99 },
      { path: "missing.txt", start: 1, end: 1 },
    ];
    const reviewed = finalizeRecord(record, { root, worktree: root });
    expect(reviewed.review).toHaveLength(5);
    expect(reviewed.review.every((range) => range.end <= 5)).toBe(true);
  });

  it("Detects test files", () => {
    expect(TEST_FILE.test("src/a.test.ts")).toBe(true);
    expect(TEST_FILE.test("tests/a.py")).toBe(true);
    expect(TEST_FILE.test("src/a.ts")).toBe(false);
  });
});

function baseRecord(job: string): JobRecord {
  return {
    format: "claude-local-driver/1",
    job,
    batch: null,
    kind: "implement",
    status: "RUNNING",
    landed: false,
    plan: "p",
    steps: "1",
    provider: "deepseek",
    pid: process.pid,
    models: { requested: "deepseek/deepseek-flash", final: "deepseek/deepseek-flash", escalated: false, fallbacks: [] },
    baseline: { head: null, stash: null, tree: null },
    worktree: null,
    sessionID: null,
    tried: [],
    summary: "",
    changed: [],
    risks: [],
    review: [],
    missing: [],
    verify: [],
    selfFix: 0,
    redo: 0,
    autoRejected: [],
    usage: { turns: 0, costUsd: 0 },
    timing: { startedAt: new Date(), endedAt: null, ms: 0 },
  };
}

// ---------------------------------------------------------------- answers

describe("parseAnswers", () => {
  const questions = [
    { text: "one", options: ["alpha", "beta"] },
    { text: "two", options: ["gamma", "delta"] },
  ];

  it("maps a single bare letter or free text", () => {
    expect(parseAnswers("b", [questions[0]!])).toEqual(["beta"]);
    expect(parseAnswers("because", [questions[0]!])).toEqual(["because"]);
  });

  it("parses numbered letters and numbered free text", () => {
    expect(parseAnswers("1a, 2b", questions)).toEqual(["alpha", "delta"]);
    expect(parseAnswers("1b, 2: use the cache", questions)).toEqual(["beta", "use the cache"]);
  });

  it("names the unreadable part and the unanswered question", () => {
    expect(() => parseAnswers("1a, nope", questions)).toThrow(/cannot read/);
    expect(() => parseAnswers("1a", questions)).toThrow(/no answer for question 2/);
    expect(() => parseAnswers("1a, 2c", questions)).toThrow(/no option c/);
  });

  it("maps permission letters", () => {
    expect(permissionChoice("a")).toBe("once");
    expect(permissionChoice("b")).toBe("always");
    expect(permissionChoice("b", false)).toBeUndefined();
    expect(permissionChoice("c")).toBe("reject");
  });
});

// ---------------------------------------------------------------- jobs

describe("runGroup", () => {
  it("lands an OK job's changes uncommitted and removes the worktree", async () => {
    const root = makeRepo();
    writeConfig(root);
    const { group, plan } = planGroup();
    const engine = new FakeEngine(({ options }) => {
      writeOut(options, "ok\n");
      return finishOk();
    });
    const handle = runGroup(sharedFor(root, engine, group, plan));
    const block = await runToEnd(handle);
    const record = handle.record();
    expect(block.startsWith("OK ")).toBe(true);
    expect(record.status).toBe("OK");
    expect(record.landed).toBe(true);
    expect(record.worktree).toBeNull();
    expect(readFileSync(join(root, "out.txt"), "utf8")).toContain("ok");
    const worktreeDir = join(root, ".claude-local-driver", "worktrees", record.job);
    expect(existsSync(worktreeDir)).toBe(false);
    expect(existsSync(join(root, ".claude-local-driver", "jobs", record.job, "diff.patch"))).toBe(true);
    expect(existsSync(join(root, ".claude-local-driver", "jobs", record.job, "events.jsonl.gz"))).toBe(true);
  });

  it("FAILs when both fixes and the escalation cannot make the check pass", async () => {
    const root = makeRepo();
    writeConfig(root, { max_turns: 25 });
    writeConsent(root);
    const { group, plan } = planGroup();
    const engine = new FakeEngine(({ options }) => {
      writeOut(options, "bad\n");
      return { text: "" };
    });
    const handle = runGroup(sharedFor(root, engine, group, plan));
    const block = await runToEnd(handle);
    const record = handle.record();
    expect(record.status).toBe("FAIL");
    expect(block.startsWith("FAIL ")).toBe(true);
    expect(record.tried).toContain("fix 1: same failure");
    expect(record.tried).toContain("fix 2: same failure");
    expect(record.tried).toContain("esc: same failure");
    expect(record.models.escalated).toBe(true);
    expect(existsSync(join(root, "out.txt"))).toBe(false);
  });

  it("settles PARTIAL on a turn cap when there is a diff and the check passes", async () => {
    const root = makeRepo();
    writeConfig(root, { max_turns: 1 });
    const { group, plan } = planGroup();
    const engine = new FakeEngine(({ options }) => {
      writeOut(options, "ok\n");
      return { text: "" };
    });
    const handle = runGroup(sharedFor(root, engine, group, plan));
    const block = await runToEnd(handle);
    const record = handle.record();
    expect(record.status).toBe("PARTIAL");
    expect(block.startsWith("PARTIAL ")).toBe(true);
    expect(record.landed).toBe(false);
    expect(existsSync(join(root, "out.txt"))).toBe(false);
    expect(existsSync(join(root, ".claude-local-driver", "worktrees", record.job))).toBe(true);
  });

  it("BLOCKS on a question, then reply resumes and lands", async () => {
    const root = makeRepo();
    writeConfig(root);
    const { group, plan } = planGroup(PLAN_OUT_FILE);
    const engine = new FakeEngine(async ({ options }) => {
      const answers = await options.askQuestions?.([{ text: "Which?", options: ["A", "B"] }]);
      writeOut(options, `${answers?.[0] ?? "none"}\n`);
      return finishOk();
    });
    const handle = runGroup(sharedFor(root, engine, group, plan));
    const first = await handle.outcome;
    expect(first.startsWith("BLOCKED ")).toBe(true);
    expect(handle.record().status).toBe("BLOCKED");
    expect(blockedJobs()).toContain(handle.job);
    await replyTool({ job: handle.job, answer: "a" }, { root });
    const block = await handle.done;
    expect(block.startsWith("OK ")).toBe(true);
    expect(readFileSync(join(root, "out.txt"), "utf8")).toContain("A");
    expect(blockedJobs()).not.toContain(handle.job);
    expect(blockedFor(handle.record())).toBeUndefined();
  });

  it("asks a permission once, always and refuse", async () => {
    const cases: { answer: string; expected: string; saved: boolean }[] = [
      { answer: "a", expected: "once", saved: false },
      { answer: "b", expected: "always", saved: true },
      { answer: "c", expected: "reject", saved: false },
    ];
    for (const item of cases) {
      const root = makeRepo();
      writeConfig(root);
      const { group, plan } = planGroup(PLAN_OUT_FILE);
      const engine = new FakeEngine(async ({ options }) => {
        const answer = await options.askPermission?.({
          permission: "bash",
          command: "mkdir -p d",
          title: "create a directory",
          why: "the step needs it",
          prefix: "mkdir",
          canAlwaysAllow: true,
        });
        writeOut(options, `${answer ?? "reject"}\n`);
        return finishOk();
      });
      const handle = runGroup(sharedFor(root, engine, group, plan));
      const first = await handle.outcome;
      expect(first.startsWith("BLOCKED ")).toBe(true);
      expect(first).toContain("permission");
      await replyTool({ job: handle.job, answer: item.answer }, { root });
      const block = await handle.done;
      expect(block.startsWith("OK ")).toBe(true);
      expect(readFileSync(join(root, "out.txt"), "utf8").trim()).toBe(item.expected);
      const saved = JSON.parse(readFileSync(join(root, "claude-local-driver.json"), "utf8")) as {
        allow_commands?: string[];
      };
      expect((saved.allow_commands ?? []).includes("mkdir")).toBe(item.saved);
    }
  });

  it("cancels a running job and keeps its worktree", async () => {
    const root = makeRepo();
    writeConfig(root);
    const { group, plan } = planGroup();
    const controller = new AbortController();
    const engine = new FakeEngine(async () => {
      await new Promise(() => {});
      return { text: "" };
    });
    const handle = runGroup(
      sharedFor(root, engine, group, plan, {}, { signal: controller.signal }),
    );
    const recordPath = join(root, ".claude-local-driver", "jobs", handle.job, "result.json");
    await waitFor(() => existsSync(recordPath) && JSON.parse(readFileSync(recordPath, "utf8")).sessionID === "ses_test");
    controller.abort();
    const block = await runToEnd(handle);
    expect(handle.record().status).toBe("CANCELLED");
    expect(block.startsWith("CANCELLED ")).toBe(true);
    expect(existsSync(join(root, ".claude-local-driver", "worktrees", handle.job))).toBe(true);
  });
});

// ---------------------------------------------------------------- landing tools

describe("landJobs", () => {
  async function failedJob(root: string): Promise<JobHandle> {
    writeConfig(root);
    const { group, plan } = planGroup();
    const engine = new FakeEngine(({ options }) => {
      writeOut(options, "ok\n");
      return finishOk();
    });
    const handle = runGroup(
      sharedFor(root, engine, group, plan, {}, {
        beforeLand: async () => {
          throw new Error("another job landed first");
        },
      }),
    );
    await handle.done;
    return handle;
  }

  it("applies a kept worktree's patch", async () => {
    const root = makeRepo();
    const handle = await failedJob(root);
    expect(handle.record().status).toBe("FAIL");
    expect(existsSync(join(root, "out.txt"))).toBe(false);
    const block = await landJobs({ action: "apply", jobs: handle.job }, { root });
    expect(block).toContain(`landed ${handle.job}`);
    expect(readFileSync(join(root, "out.txt"), "utf8")).toContain("ok");
    const record = readRecord(root, handle.job);
    expect(record?.landed).toBe(true);
    expect(record?.worktree).toBeNull();
  });

  it("discards a kept worktree", async () => {
    const root = makeRepo();
    const handle = await failedJob(root);
    const block = await landJobs({ action: "discard", jobs: handle.job }, { root });
    expect(block).toContain(`discarded ${handle.job}`);
    expect(existsSync(join(root, ".claude-local-driver", "worktrees", handle.job))).toBe(false);
    expect(existsSync(join(root, "out.txt"))).toBe(false);
  });
});

// ---------------------------------------------------------------- reproduction

describe("checkRepro", () => {
  it("shows fail to pass and restores the fixed files", async () => {
    const root = makeRepo();
    const worktree = createWorktree(root, "j0001", []);
    try {
      writeFileSync(join(worktree.path, "out.txt"), "ok\n");
      const result = await checkRepro(
        worktree,
        "test -f out.txt",
        ["test -f out.txt"],
        true,
        [{ status: "A", path: "out.txt", add: 1, del: 0 }],
      );
      expect(result.repro).toBe("fail→pass");
      expect(readFileSync(join(worktree.path, "out.txt"), "utf8")).toBe("ok\n");
    } finally {
      removeWorktree(root, worktree);
    }
  });

  it("refuses a claim that is not one of the job's checks", async () => {
    const root = makeRepo();
    const worktree = createWorktree(root, "j0002", []);
    try {
      writeFileSync(join(worktree.path, "out.txt"), "ok\n");
      const result = await checkRepro(worktree, "rm out.txt", ["test -f out.txt"], true, ["out.txt"]);
      expect(result.repro).toBe("unverified");
      expect(result.risk).toContain("not one of this job's checks");
    } finally {
      removeWorktree(root, worktree);
    }
  });

  it("reports unverified when the check also passes at the baseline", async () => {
    const root = makeRepo({ "a.txt": "one\n" });
    const worktree = createWorktree(root, "j0003", []);
    try {
      const result = await checkRepro(worktree, "test -f a.txt", ["test -f a.txt"], true, []);
      expect(result.repro).toBe("unverified");
      expect(result.risk).toContain("still passes");
    } finally {
      removeWorktree(root, worktree);
    }
  });
});

// ---------------------------------------------------------------- recovery / jobs tool

describe("recoverJobs", () => {
  it("cancels a RUNNING record whose pid is dead", () => {
    const root = makeRepo();
    const { job, dir } = newJobDir(root, new IdGenerator());
    const record = baseRecord(job);
    record.pid = 2_000_000_000;
    record.worktree = `.claude-local-driver/worktrees/${record.job}`;
    new RecordWriter(dir).write(record);
    const recovered = recoverJobs(root);
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.status).toBe("CANCELLED");
    expect(recovered[0]?.reason).toBe("server restart");
    expect(readRecord(root, record.job)?.status).toBe("CANCELLED");
  });
});

describe("jobsTool", () => {
  it("lists the headline of each record", async () => {
    const root = makeRepo();
    const { job, dir } = newJobDir(root, new IdGenerator());
    new RecordWriter(dir).write(baseRecord(job));
    const text = await jobsTool({ action: "list" }, { root });
    expect(text).toContain(`RUNNING ${job}`);
    expect(records(root)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- delegate

describe("delegate", () => {
  function context(engine: FakeEngine): DelegateContext {
    return {
      provider: { provider: "deepseek", via: "config" },
      engineFor: async () => engine,
      clock: {
        now: () => Date.now(),
        setTimeout: (fn, ms) => {
          const timer = setTimeout(fn, ms);
          return { cancel: () => clearTimeout(timer), unref: () => timer.unref() };
        },
      },
      ids: new IdGenerator(),
      logger: createLogger({ write: () => true }),
      progress: () => {},
    };
  }

  it("returns a CONSENT block before booting an engine", async () => {
    const root = makeRepo();
    writeConfig(root);
    let booted = false;
    const engine = new FakeEngine(() => finishOk());
    const ctx = context(engine);
    ctx.engineFor = async () => {
      booted = true;
      return engine;
    };
    const block = await delegate({ task: "write ok", files: "out.txt", done_when: "true", root }, ctx);
    expect(block.startsWith("CONSENT ")).toBe(true);
    expect(booted).toBe(false);
  });

  it("writes an inline task as an ordinary one-step plan under plans/", async () => {
    const root = makeRepo();
    writeConfig(root);
    writeConsent(root);
    const engine = new FakeEngine(({ options }) => {
      writeOut(options, "ok\n");
      return finishOk();
    });
    const block = await delegate(
      { task: "write the word ok to out.txt", files: "out.txt", done_when: "grep -q ok out.txt", root },
      context(engine),
    );
    expect(block.startsWith("OK ")).toBe(true);
    const plansDir = join(root, ".claude-local-driver", "plans");
    const plans = readdirSync(plansDir);
    expect(plans).toHaveLength(1);
    const source = readFileSync(join(plansDir, plans[0] as string), "utf8");
    expect(source).toContain("## 1 task");
    expect(source).toContain("files: out.txt");
    const job = /OK (j[0-9a-z]{4})/.exec(block)?.[1];
    expect(job).toBeDefined();
    const request = JSON.parse(
      readFileSync(join(root, ".claude-local-driver", "jobs", job as string, "request.json"), "utf8"),
    ) as { job: string; steps: string };
    expect(request.job).toBe(job);
    expect(request.steps).toBe("1");
  });
});
