import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  Engine,
  EngineSession,
  ModelRef,
  Provider,
  Route,
  SessionOptions,
  Totals,
  TurnResult,
  Usage,
} from "../src/domain.js";
import { IdGenerator } from "../src/util/ids.js";
import { createLogger, SystemClock } from "../src/util/log.js";
import { ensureDir, writeJsonAtomic } from "../src/util/atomic.js";
import {
  BRIEF_FORMAT,
  collectRefs,
  parseAnswer,
  refTokens,
  research,
  resolveScope,
  verifyRepro,
  type Answer,
  type ResearchContext,
} from "../src/research/index.js";

const roots: string[] = [];
const savedEnv = { ...process.env };

beforeEach(() => {
  const home = mkdtempSync(join(tmpdir(), "cld-research-home-"));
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

function makeTree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "cld-research-"));
  roots.push(root);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return root;
}

function git(root: string, args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function makeRepo(files: Record<string, string>): string {
  const root = makeTree(files);
  git(root, ["init", "-q", "."]);
  git(root, ["config", "user.name", "Test"]);
  git(root, ["config", "user.email", "test@example.com"]);
  git(root, ["config", "commit.gpgsign", "false"]);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-qm", "init"]);
  return root;
}

function writeConfig(root: string, limits: Record<string, number> = {}): void {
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

const lines = (count: number): string => Array.from({ length: count }, (_, index) => `line ${index + 1}`).join("\n");

const block = (body: string): string => `\`\`\`claude-local-driver-research\n${body}\n\`\`\``;

// ---------------------------------------------------------------- parse

describe("parseAnswer", () => {
  it("accepts aliases, prose continuation, and validates refs", () => {
    const root = makeTree({ "src/a.ts": lines(10) });
    const text = [
      "Looking at the code:",
      block(
        [
          "status: answer",
          "confidence: high",
          "files: src/a.ts:2-4",
          "notes: The answer begins here",
          "and continues on the next line.",
          "dead_ends: checked the other module, none",
        ].join("\n"),
      ),
    ].join("\n");
    const answer = parseAnswer(text, root, ["."], 100);
    expect(answer).toBeDefined();
    expect(answer?.status).toBe("ANSWER");
    expect(answer?.partial).toBe(false);
    expect(answer?.confidence).toBe("high");
    expect(answer?.answer).toBe("The answer begins here\nand continues on the next line.");
    expect(answer?.refs).toEqual([{ path: "src/a.ts", start: 2, end: 4 }]);
    expect(answer?.deadEnds).toBe("checked the other module, none");
  });

  it("maps status partial to ANSWER plus the partial flag", () => {
    const root = makeTree({ "a.txt": "one\n" });
    const answer = parseAnswer(block("status: partial\nnotes: what I have so far"), root, ["."], 100);
    expect(answer?.status).toBe("ANSWER");
    expect(answer?.partial).toBe(true);
    expect(answer?.answer).toBe("what I have so far");
  });

  it("treats prose with no block as an unsure answer", () => {
    const root = makeTree({ "a.txt": "one\n" });
    const answer = parseAnswer("The code does not settle this.", root, ["."], 100);
    expect(answer?.status).toBe("UNSURE");
    expect(answer?.confidence).toBe("low");
    expect(answer?.answer).toBe("The code does not settle this.");
    expect(parseAnswer("   ", root, ["."], 100)).toBeUndefined();
  });

  it("caps the answer and exposes the brief format", () => {
    const root = makeTree({ "a.txt": "one\n" });
    const answer = parseAnswer(block("status: answer\nconfidence: medium\nanswer: one two three four five"), root, ["."], 3);
    expect(answer?.answer).toBe("one two three");
    expect(BRIEF_FORMAT).toContain("```claude-local-driver-research");
  });

  it("verifies a claimed reproduction against the commands that ran", () => {
    const base: Answer = {
      status: "ANSWER",
      answer: "",
      refs: [],
      confidence: "high",
      repro: "`npm test` → passes",
      partial: false,
    };
    expect(verifyRepro(base, ["npm test"]).repro).toBe("`npm test` → passes");
    expect(verifyRepro(base, ["cd src && npm test"]).confidence).toBe("high");
    const unrun = verifyRepro(base, []);
    expect(unrun.repro).toBe("unverified (not run): `npm test` → passes");
    expect(unrun.confidence).toBe("low");
    expect(verifyRepro({ ...base, repro: "not attempted" }, []).repro).toBe("not attempted");
  });
});

// ---------------------------------------------------------------- refs

describe("refs", () => {
  it("finds path:line candidates, including Windows drive paths", () => {
    const tokens = refTokens("see src/a.ts:18-42, then C:\\repo\\b.ts:7 and a clock 10:30");
    expect(tokens.map((token) => [token.path, token.start, token.end])).toEqual([
      ["src/a.ts", 18, 42],
      ["C:\\repo\\b.ts", 7, 7],
    ]);
  });

  it("keeps only existing files, inside the scope, with valid lines", () => {
    const root = makeRepo({ "src/a.ts": lines(10), "other/b.ts": lines(5) });
    const text = "src/a.ts:2-4 src/nope.ts:1 src/a.ts:9-20 other/b.ts:1";
    expect(collectRefs(text, root, ["."])).toEqual([
      { path: "src/a.ts", start: 2, end: 4 },
      { path: "other/b.ts", start: 1, end: 1 },
    ]);
    expect(collectRefs(text, root, ["src"])).toEqual([{ path: "src/a.ts", start: 2, end: 4 }]);
    expect(collectRefs("src\\a.ts:2", root, ["."])).toEqual([{ path: "src/a.ts", start: 2, end: 2 }]);
    expect(collectRefs("/etc/passwd:1", root, ["."])).toEqual([]);
  });

  it("resolves scope, looks missing paths up by basename, and rejects bad input", () => {
    const root = makeRepo({ "src/a.ts": "one\n", "x/index.ts": "x\n", "y/index.ts": "y\n" });
    expect(resolveScope(root, [])).toEqual({ scope: ["."], resolved: [root] });
    expect(resolveScope(root, ["src"])).toMatchObject({ scope: ["src"] });
    expect(resolveScope(root, ["a.ts"])).toMatchObject({ scope: ["src/a.ts"] });

    const ambiguous = resolveScope(root, ["index.ts"]);
    expect("fail" in ambiguous && ambiguous.fail).toContain("did you mean");

    const absolute = resolveScope(root, [join(root, "src")]);
    expect("fail" in absolute && absolute.fail).toContain("absolute");
    const escaping = resolveScope(root, ["../outside"]);
    expect("fail" in escaping && escaping.fail).toContain("outside");
  });
});

// ---------------------------------------------------------------- runner

const usage = (costUsd = 0.002): Usage => ({
  inputTokens: 10,
  outputTokens: 5,
  reasoningTokens: 0,
  cacheRead: 0,
  cacheWrite: 0,
  costUsd,
});

type ScriptContext = {
  call: number;
  prompt: string;
  options: SessionOptions;
  session: FakeSession;
};

type Script = (context: ScriptContext) => TurnResult | Promise<TurnResult>;

class FakeSession implements EngineSession {
  readonly id = "ses_research";
  calls = 0;
  turns = 0;
  readonly prompts: { prompt: string; opts?: { model?: ModelRef; interrupt?: AbortSignal; afterStop?: boolean } }[] = [];

  constructor(private readonly engine: FakeEngine, private readonly options: SessionOptions) {}

  async prompt(
    prompt: string,
    opts: { model?: ModelRef; interrupt?: AbortSignal; afterStop?: boolean } = {},
  ): Promise<TurnResult> {
    this.calls += 1;
    this.prompts.push({ prompt, opts });
    const work = Promise.resolve().then(() =>
      this.engine.script({ call: this.calls, prompt, options: this.options, session: this }),
    );
    if (opts.interrupt === undefined) return work;
    return new Promise<TurnResult>((resolve) => {
      opts.interrupt?.addEventListener("abort", () => resolve({ text: "", interrupted: true }), { once: true });
      void work.then((result) => {
        this.turns += 1;
        resolve(result);
      });
    });
  }

  async rotate(): Promise<boolean> {
    return false;
  }

  totals(): Totals {
    return {
      sessionID: this.id,
      turns: this.turns,
      calls: this.calls,
      usage: usage(this.calls * 0.001),
      rejections: [],
      spend: {},
    };
  }
}

class FakeEngine implements Engine {
  readonly sessions: FakeSession[] = [];
  readonly released: string[] = [];
  lastOptions?: SessionOptions;
  held = 0;

  constructor(readonly script: Script) {}

  async start(options: SessionOptions): Promise<EngineSession> {
    this.lastOptions = options;
    const session = new FakeSession(this, options);
    this.sessions.push(session);
    return session;
  }

  async release(directory: string): Promise<void> {
    this.released.push(directory);
  }

  hold(): () => void {
    this.held += 1;
    return () => {};
  }
}

function context(engine: FakeEngine, signal?: AbortSignal): ResearchContext {
  return {
    provider: { provider: "deepseek", via: "config" } as Provider,
    engineFor: async (): Promise<Engine> => engine,
    clock: new SystemClock(),
    ids: new IdGenerator(),
    logger: createLogger({ write: () => true }),
    progress: () => {},
    ...(signal === undefined ? {} : { signal }),
  };
}

function researchReady(files: Record<string, string>, limits: Record<string, number> = {}): string {
  const root = makeRepo(files);
  writeConfig(root, limits);
  writeConsent(root);
  return root;
}

function idOf(text: string): string {
  const match = /^(?:ANSWER|UNSURE|FAIL|BUDGET) (r[0-9a-z]{4})/m.exec(text);
  expect(match).not.toBeNull();
  return match?.[1] as string;
}

describe("research", () => {
  it("answers with validated refs, records the brief, and removes the worktree", async () => {
    const root = researchReady({ "src/a.ts": lines(5) });
    const engine = new FakeEngine(({ options }) => {
      options.onEvent?.({
        type: "tool",
        turn: 1,
        tool: "read",
        input: { filePath: "src/a.ts" },
        status: "running",
      });
      return {
        text: block(
          [
            "status: answer",
            "confidence: high",
            "refs: src/a.ts:1-2",
            "repro: not attempted",
            "answer: it does the thing",
          ].join("\n"),
        ),
      };
    });

    const text = await research({ question: "what does it do?", root }, context(engine));
    const id = idOf(text);
    expect(text).toContain("ANSWER");
    expect(text).toContain("files_read=1");
    expect(text).toContain("files: src/a.ts:1-2");
    expect(text).toContain("it does the thing");
    expect(text).toContain("confidence: high");
    expect(engine.lastOptions?.agent).toBe("research");
    expect(engine.lastOptions?.rules.some((rule) => rule.permission === "edit" && rule.action === "deny")).toBe(true);
    expect(engine.held).toBe(1);

    const record = JSON.parse(
      readFileSync(join(root, ".claude-local-driver", "jobs", id, "research.json"), "utf8"),
    ) as { status: string; refs: { path: string }[]; answer: string };
    expect(record.status).toBe("ANSWER");
    expect(record.refs).toEqual([{ path: "src/a.ts", start: 1, end: 2 }]);
    expect(record.answer).toBe("it does the thing");
    expect(existsSync(join(root, ".claude-local-driver", "worktrees", id))).toBe(false);
    expect(engine.released).toHaveLength(1);
  });

  it("renders an UNSURE block when the worker gives no fenced brief", async () => {
    const root = researchReady({ "src/a.ts": lines(5) });
    const engine = new FakeEngine(() => ({ text: "The code does not settle this." }));
    const text = await research({ question: "is it safe?", root }, context(engine));
    expect(text).toContain("UNSURE");
    expect(text).toContain("confidence: low");
    expect(text).toContain("The code does not settle this.");
  });

  it("recovers a partial answer on the turn cap with one no-tool prompt", async () => {
    const root = researchReady({ "src/a.ts": lines(5) }, { max_turns: 1 });
    const engine = new FakeEngine(({ call, options }) => {
      if (call === 1) {
        options.onEvent?.({
          type: "tool",
          turn: 2,
          tool: "read",
          input: { filePath: "src/a.ts" },
          status: "running",
        });
        return { text: "", interrupted: true };
      }
      return { text: block("status: partial\nconfidence: low\nanswer: what I found so far") };
    });

    const text = await research({ question: "what does it do?", root }, context(engine));
    expect(text).toContain("ANSWER");
    expect(text).toContain("status=partial");
    expect(text).toContain("what I found so far");
    const session = engine.sessions[0] as FakeSession;
    expect(session.prompts).toHaveLength(2);
    expect(session.prompts[1]?.opts?.afterStop).toBe(true);
    expect(session.prompts[1]?.prompt).toContain("status: partial");
  });

  it("fails before creating a worktree when the scope is ambiguous", async () => {
    const root = researchReady({ "x/index.ts": "x\n", "y/index.ts": "y\n" });
    const engine = new FakeEngine(() => ({ text: "unused" }));
    const text = await research({ question: "what?", paths: ["index.ts"], root }, context(engine));
    expect(text).toBe("FAIL reason: index.ts is ambiguous; did you mean: x/index.ts, y/index.ts");
    expect(engine.sessions).toHaveLength(0);
  });
});
