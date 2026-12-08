import { describe, expect, it } from "vitest";

import type { BatchRecord, JobRecord, ResearchRecord } from "../src/domain.js";
import {
  NO_SUMMARY,
  failBlock,
  permissionOptions,
  renderBatch,
  renderConsent,
  renderJob,
  renderResearch,
} from "../src/report/index.js";

function job(over: Partial<JobRecord> = {}): JobRecord {
  return {
    format: "claude-local-driver/1",
    job: "j0abc",
    batch: null,
    kind: "implement",
    status: "OK",
    landed: true,
    plan: "1 add a thing",
    steps: "1",
    provider: "opencode-go",
    pid: 4321,
    models: { requested: "cheap", final: "cheap", escalated: false, fallbacks: [] },
    baseline: { head: "abc123", stash: null, tree: "tree123" },
    worktree: ".claude-local-driver/worktrees/j0abc",
    sessionID: "sess-1",
    tests: "pass",
    tried: [],
    summary: "did the thing",
    changed: [{ status: "M", path: "src/a.ts", add: 3, del: 1 }],
    risks: [],
    review: [],
    missing: [],
    verify: [{ cmd: "npm test", ok: true, ms: 10 }],
    selfFix: 0,
    redo: 0,
    autoRejected: [],
    usage: { turns: 4, calls: 4, costUsd: 0.012 },
    timing: { startedAt: new Date(0), endedAt: new Date(1), ms: 1 },
    ...over,
  };
}

function research(over: Partial<ResearchRecord> = {}): ResearchRecord {
  return {
    format: "claude-local-driver/1",
    job: "r0abc",
    status: "ANSWER",
    filesRead: 3,
    usage: { turns: 2, calls: 2, costUsd: 0.01 },
    answer: "the answer is here",
    refs: [],
    unlanded: [],
    ...over,
  };
}

function order(text: string, ...needles: string[]): void {
  const positions = needles.map((needle) => text.indexOf(needle));
  positions.forEach((position, index) => {
    expect(position, `missing ${needles[index]}`).toBeGreaterThanOrEqual(0);
    if (index > 0) {
      expect(position, `${needles[index]!} must follow ${needles[index - 1]!}`).toBeGreaterThan(positions[index - 1]!);
    }
  });
}

describe("renderJob", () => {
  it("renders RUNNING as one line", () => {
    const text = renderJob(job({ status: "RUNNING", steps: "1-2", usage: { turns: 7, costUsd: 0.1 } }));
    expect(text).toBe("RUNNING j0abc step=1-2 turns=7");
    expect(text.split("\n")).toHaveLength(1);
  });

  it("puts the headline tokens in the fixed wireframe order", () => {
    const text = renderJob(
      job({
        status: "FAIL",
        steps: "1-2",
        changed: [
          { status: "M", path: "src/a.ts", add: 3, del: 1 },
          { status: "A", path: "src/b.ts", add: 1, del: 1 },
        ],
        tests: "fail",
        usage: { turns: 9, costUsd: 0.5 },
        selfFix: 2,
        models: { requested: "cheap", final: "deepseek-x", escalated: true, fallbacks: [] },
        redo: 1,
        billing: "zen",
        repro: "fail→pass",
        test: "test/a.test.ts",
        error: ["cmd failed"],
        tried: ["a"],
        found: "the bug",
        reason: "check failed",
      }),
    );
    expect(text.split("\n")[0]).toBe(
      "FAIL j0abc step=1-2 files=2 +4/-2 tests=fail turns=9 cost=$0.500 fix=2 esc=1 model=deepseek-x redo=1 billing=zen repro=fail→pass test=test/a.test.ts",
    );
  });

  it("renders OK with summary, changed, risks, review and log last", () => {
    const text = renderJob(
      job({
        summary: "added the flag",
        changed: [{ status: "M", path: "src/a.ts", add: 3, del: 1 }],
        risks: ["the flag defaults off"],
        review: [
          { path: "src/a.ts", start: 3, end: 7 },
          { path: "src/b.ts", start: 1, end: 2 },
        ],
      }),
    );
    expect(text.split("\n")[0]).toBe("OK j0abc step=1 files=1 +3/-1 tests=pass turns=4 cost=$0.012");
    expect(text).toContain("summary: added the flag");
    expect(text).toContain("changed:\n  M src/a.ts +3 -1");
    expect(text).toContain("risks:\n  - the flag defaults off");
    expect(text).toContain("review: src/a.ts:3-7, src/b.ts:1-2");
    order(text, "summary:", "changed:", "risks:", "review:", "log: .claude-local-driver/jobs/j0abc/");
    expect(text.endsWith("log: .claude-local-driver/jobs/j0abc/")).toBe(true);
  });

  it("renders each status's own sections in order", () => {
    const partial = renderJob(
      job({ status: "PARTIAL", summary: "half done", found: "src/a.ts holds it", missing: ["tests"], tests: "pass" }),
    );
    order(partial, "summary:", "found:", "missing:", "worktree:", "log:");

    const fail = renderJob(
      job({
        status: "FAIL",
        summary: "",
        error: ["npm test", "  boom"],
        found: "the bug is in parse",
        tried: ["reverting the change"],
        reason: "check failed",
      }),
    );
    order(fail, "error: npm test", "found:", "tried:", "reason:", "worktree:", "log:");

    const conflict = renderJob(
      job({ status: "CONFLICT", summary: "", conflict: ["src/a.ts (also changed by j3d54, landed first)"] }),
    );
    order(conflict, "conflict:", "src/a.ts (also changed by j3d54, landed first)", "worktree:");

    const cancelled = renderJob(job({ status: "CANCELLED", summary: "", reason: "user cancel" }));
    order(cancelled, "reason: user cancel", "worktree:", "log:");

    const timeout = renderJob(
      job({ status: "TIMEOUT", summary: "", found: "the cause", reason: "30 minute cap", missing: ["tests"] }),
    );
    order(timeout, "found:", "reason: 30 minute cap", "missing:", "worktree:");

    const budget = renderJob(job({ status: "BUDGET", summary: "", found: "the cause", reason: "cost cap" }));
    order(budget, "found:", "reason: cost cap", "worktree:");

    const provider = renderJob(job({ status: "PROVIDER", summary: "", found: "the cause", reason: "429" }));
    order(provider, "found:", "reason: 429", "next: ask the user", "worktree:");
  });

  it("renders questions with lettered options and numbers several", () => {
    const asked = renderJob(
      job({
        status: "BLOCKED",
        summary: "",
        question: { text: "Which store?", options: ["files", "sqlite", "memory", "redis", "other"] },
      }),
    );
    expect(asked).toContain("question: Which store?");
    expect(asked).toContain("options:\n  a) files\n  b) sqlite\n  c) memory\n  d) redis");
    expect(asked).not.toContain("e)");

    const several = renderJob(
      job({
        status: "BLOCKED",
        summary: "",
        questions: [
          { text: "First?", options: ["yes", "no"] },
          { text: "Second?", options: [] },
        ],
      }),
    );
    expect(several).toContain("question 1: First?");
    expect(several).toContain("question 2: Second?");
    expect(several).toContain("  a) yes");
  });

  it("renders a permission block, dropping option b when always-allow is unavailable", () => {
    const permission = {
      title: "Run the test suite",
      command: "npm test",
      why: "to check the change",
      prefix: "npm test",
    };
    const full = renderJob(job({ status: "BLOCKED", summary: "", permission }));
    expect(full.split("\n")[0]).toBe("BLOCKED j0abc step=1 permission");
    expect(full).toContain("title: Run the test suite");
    expect(full).toContain("command: npm test");
    expect(full).toContain("why: to check the change");
    expect(full).toContain("a) allow once");
    expect(full).toContain("b) always allow `npm test` in this repo (adds it to claude-local-driver.json allow_commands)");
    expect(full).toContain("c) refuse");
    expect(full).toContain("next: ask the user with AskUserQuestion, then reply(job, letter).");

    const denied = renderJob(
      job({ status: "BLOCKED", summary: "", permission: { ...permission, canAlwaysAllow: false } }),
    );
    expect(denied).toContain("a) allow once");
    expect(denied).not.toContain("b) always allow");
    expect(denied).toContain("c) refuse");

    expect(permissionOptions("npm test")).toHaveLength(3);
  });

  it("leads with found when the worker gave no summary, and labels an env failure", () => {
    const text = renderJob(
      job({ status: "FAIL", summary: NO_SUMMARY, found: "parse() drops the last token", error: ["missing node"], check: "env" }),
    );
    const lines = text.split("\n");
    expect(lines[1]).toBe("found: parse() drops the last token");
    expect(text).not.toContain("summary:");
    expect(text).toContain("error: environment: the check could not run (missing node)");
  });

  it("elides the middle of over-long lines and never end-elides", () => {
    const path = `src/${"a".repeat(150)}/${"z".repeat(150)}.ts`;
    const text = renderJob(job({ changed: [{ status: "M", path, add: 1, del: 0 }] }));
    const changed = text.split("\n").find((line) => line.includes("…"));
    expect(changed).toBeDefined();
    expect(changed!.length).toBe(200);
    expect(changed!.startsWith("  M src/aaaa")).toBe(true);
    expect(changed!.endsWith("zzzz.ts +1")).toBe(true);
    expect(changed).not.toContain(path);
  });

  it("cuts changed, tried, risks, review, error and summary while over budget", () => {
    const changed = Array.from({ length: 40 }, (_, i) => ({
      status: "M",
      path: `src/f${i}.ts`,
      add: 1,
      del: 0,
    }));
    const errors = Array.from({ length: 30 }, (_, i) => `error line ${i}`);
    const tried = Array.from({ length: 5 }, (_, i) => `attempt ${i}`);
    const text = renderJob(
      job({
        status: "FAIL",
        summary: "s".repeat(200),
        changed,
        tried,
        risks: ["r1", "r2", "r3", "r4", "r5"],
        error: errors,
        found: "somewhere",
        reason: "failed",
      }),
      10,
    );
    expect(text).toContain("  … +35 more");
    expect(text.split("changed:")[1]!.split("risks:")[0]!.match(/^\s+M /gm)).toHaveLength(5);
    expect(text).toContain("  … +19 more lines (see log)");
    expect(text.split("\n").filter((line) => line.startsWith("error: "))).toHaveLength(1);
    // tried keeps its last entry only
    expect(text).toContain("  - attempt 4");
    expect(text).not.toContain("attempt 3");
    // risks 5 -> 3
    expect(text.split("risks:")[1]).not.toContain("  - r4");
    // summary 160 -> 100
    expect(text.split("\n").find((line) => line.startsWith("summary: "))!.length).toBe("summary: ".length + 100);
    expect(text).toContain("reason: failed");
    expect(text).toContain("worktree: .claude-local-driver/worktrees/j0abc/");
  });
});

describe("renderResearch", () => {
  it("renders the headline, refs, brief fields and log", () => {
    const text = renderResearch(
      research({
        status: "UNSURE",
        partial: true,
        filesRead: 3,
        usage: { turns: 2, costUsd: 0.01 },
        models: { requested: "cheap", final: "deepseek-x" },
        refs: [
          { path: "src/a.ts", start: 18, end: 42 },
          { path: "src/b.ts", start: 31, end: 31 },
        ],
        repro: "`npm test` → failed before, passes now",
        deadEnds: "looked in src/c.ts",
        confidence: "low",
        reason: "turns ran out",
        cleanupError: "file busy",
        worktree: ".claude-local-driver/worktrees/r0abc",
        unlanded: ["j0aaa", "j0bbb"],
      }),
    );
    expect(text.split("\n")[0]).toBe(
      "UNSURE r0abc files_read=3 turns=2 cost=$0.010 model=deepseek-x status=partial",
    );
    expect(text).toContain("files: src/a.ts:18-42, src/b.ts:31");
    expect(text).toContain("repro: `npm test` → failed before, passes now");
    expect(text).toContain("dead ends: looked in src/c.ts");
    expect(text).toContain("confidence: low");
    expect(text).toContain("reason: turns ran out");
    expect(text).toContain("cleanup error: file busy");
    expect(text).toContain("worktree: .claude-local-driver/worktrees/r0abc/");
    expect(text).toContain(
      "note: 2 jobs not yet landed (j0aaa, j0bbb); their changes are not visible to research",
    );
    expect(text.endsWith("log: .claude-local-driver/jobs/r0abc/")).toBe(true);
  });

  it("word-wraps the notes prose instead of eliding it", () => {
    const answer = Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ");
    const text = renderResearch(research({ answer }));
    const lines = text.split("\n");
    const start = lines.indexOf("notes:");
    expect(start).toBeGreaterThan(0);
    const end = lines.findIndex((line, index) => index > start && line.startsWith("log:"));
    const prose = lines.slice(start + 1, end);
    expect(prose.length).toBeGreaterThan(1);
    for (const line of prose) expect(line.length).toBeLessThanOrEqual(200);
    expect(prose.join(" ")).toBe(answer);
    expect(text).not.toContain("…");
  });
});

describe("renderBatch", () => {
  const batch: BatchRecord = {
    format: "claude-local-driver/1",
    batch: "b0abc",
    groups: ["1-2", "3"],
    notes: ["steps 1-2,3 serialized (src/app.ts)"],
    integration: "pending",
    jobs: ["j0b1", "j0b2", "j0b3"],
  };

  it("counts by urgency, includes the fix cost, and orders the blocks", () => {
    const jobs = [
      job({ job: "j0b1", status: "OK", landed: true, usage: { turns: 1, costUsd: 0.1 } }),
      job({ job: "j0b2", status: "FAIL", landed: false, summary: "", error: ["boom"], usage: { turns: 1, costUsd: 0.2 } }),
      job({ job: "j0b3", status: "BLOCKED", landed: false, summary: "", question: { text: "Which?", options: ["a"] }, usage: { turns: 1, costUsd: 0.3 } }),
    ];
    const fix = job({ job: "jfix1", status: "OK", landed: true, kind: "fix", usage: { turns: 1, costUsd: 0.4 } });
    const text = renderBatch(batch, jobs, fix);
    expect(text.split("\n")[0]).toBe(
      "BATCH b0abc groups=2 BLOCKED=1 FAIL=1 OK=1 landed=1 integration=pending cost=$1.000",
    );
    expect(text).toContain("note: steps 1-2,3 serialized (src/app.ts)");
    order(text, "OK jfix1", "BLOCKED j0b3", "FAIL j0b2", "OK j0b1");
    expect(text).toContain("next: reply(job=\"j0b3\", ...) then jobs(action=\"wait\", job=\"b0abc\")");
  });

  it("compacts settled blocks and points at the full ones", () => {
    const jobs = [
      job({ job: "j0c1", status: "OK", risks: ["a risk"], review: [{ path: "src/a.ts", start: 1, end: 2 }] }),
      job({
        job: "j0c2",
        status: "FAIL",
        summary: "should be dropped",
        changed: [{ status: "M", path: "src/x.ts", add: 1, del: 0 }],
        error: ["boom"],
        found: "the cause",
        tried: ["t"],
        reason: "failed",
      }),
      job({ job: "j0c3", status: "PARTIAL", summary: "dropped", found: "partial finding", missing: ["tests"] }),
    ];
    const text = renderBatch({ ...batch, jobs: ["j0c1", "j0c2", "j0c3"] }, jobs);
    order(text, "FAIL j0c2", "PARTIAL j0c3", "OK j0c1");
    expect(text).toContain("risks:\n  - a risk");
    expect(text).toContain("error: boom");
    expect(text).toContain("found: the cause");
    expect(text).toContain("found: partial finding");
    expect(text).toContain("missing:");
    for (const dropped of ["summary:", "changed:", "review:", "log:"]) {
      expect(text).not.toContain(dropped);
    }
    expect(text).toContain("full blocks: jobs show j0c2, j0c3, j0c1");
  });

  it("merges consecutive RUNNING jobs into adjacent lines", () => {
    const jobs = [job({ job: "j0d1", status: "RUNNING" }), job({ job: "j0d2", status: "RUNNING" }), job({ job: "j0d3", status: "OK", landed: false })];
    const text = renderBatch({ ...batch, jobs: ["j0d1", "j0d2", "j0d3"] }, jobs);
    expect(text).toContain("RUNNING j0d1 step=1 turns=4\nRUNNING j0d2 step=1 turns=4");
    expect(text).not.toContain("RUNNING j0d1 step=1 turns=4\n\n");
    expect(text).toContain("next: jobs(action=\"wait\", job=\"b0abc\")");
  });

  it("shows integration errors without a full-blocks pointer when nothing settles compact", () => {
    const text = renderBatch(
      { ...batch, integration: "fail", integrationError: ["npm run check", "  type error"] },
      [job({ job: "j0e1", status: "CANCELLED", summary: "", reason: "user cancel" })],
    );
    expect(text).toContain("integration=fail");
    expect(text).toContain("error: npm run check\n  type error");
    expect(text).not.toContain("next:");
    expect(text).not.toContain("full blocks:");
  });
});

describe("consent and fail blocks", () => {
  it("renders CONSENT as four lines", () => {
    const text = renderConsent({ repo: "/work/app", send: "code + paths", retention: "7 days", approve: "claude-local-driver allow" });
    expect(text.split("\n")).toEqual([
      "CONSENT repo=/work/app",
      "send: code + paths",
      "retention: 7 days",
      "approve: claude-local-driver allow",
    ]);
  });

  it("renders a pre-job failure", () => {
    expect(failBlock("no repository")).toBe("FAIL reason: no repository");
  });
});
