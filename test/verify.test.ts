import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, test } from "vitest";
import type { VerifyRun } from "../src/domain.js";
import { checkAllows, verifyCommands } from "../src/verify/commands.js";
import { STOPPED_MARKER, runVerify } from "../src/verify/run.js";
import { envFailure, errorTail, sameFailure } from "../src/verify/tail.js";

const posix = process.platform !== "win32";
const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cld-verify-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function run(overrides: Partial<VerifyRun>): VerifyRun {
  return { cmd: "npm test", ok: false, ms: 1, output: "", code: 1, signal: null, ...overrides };
}

// ---------------------------------------------------------------- commands

describe("verifyCommands", () => {
  test("takes every backticked fragment in order", () => {
    const cmds = verifyCommands([
      "all of `npm test` and `npm run lint` pass",
      "then `npm run build`",
    ], "npm test");
    expect(cmds).toEqual(["npm test", "npm run lint", "npm run build"]);
  });

  test("falls back to test_cmd when there is no backtick", () => {
    expect(verifyCommands(["the suite is green"], "pytest -q")).toEqual(["pytest -q"]);
    expect(verifyCommands([], "  pytest -q  ")).toEqual(["pytest -q"]);
  });

  test("ignores empty fragments and an empty fallback", () => {
    expect(verifyCommands(["`` and `  `"], "   ")).toEqual([]);
    expect(verifyCommands([], undefined)).toEqual([]);
  });
});

describe("checkAllows", () => {
  test("returns the command, each segment, and env-stripped segments once", () => {
    const allows = checkAllows(
      "CI=1 npm test && FOO=bar NODE_ENV=test npm run lint || node x.js; echo done | grep e",
    );
    expect(allows).toEqual([
      "CI=1 npm test && FOO=bar NODE_ENV=test npm run lint || node x.js; echo done | grep e",
      "CI=1 npm test",
      "npm test",
      "FOO=bar NODE_ENV=test npm run lint",
      "npm run lint",
      "node x.js",
      "echo done",
      "grep e",
    ]);
  });

  test("strips export prefixes and quoted values", () => {
    expect(checkAllows('export MSG="hello world" node app.js')).toEqual([
      'export MSG="hello world" node app.js',
      "node app.js",
    ]);
  });

  test("a bare command is not duplicated", () => {
    expect(checkAllows("npm test")).toEqual(["npm test"]);
    expect(checkAllows("FOO=1")).toEqual(["FOO=1"]);
  });
});

// ---------------------------------------------------------------- runner

describe.skipIf(!posix)("runVerify", () => {
  test("passes CI and FORCE_COLOR and stops at the first failure", async () => {
    const dir = await tempDir();
    const started: string[] = [];
    const runs = await runVerify(
      dir,
      [`printf '%s:%s' "$CI" "$FORCE_COLOR"`, "exit 3", "printf 'never'"],
      (cmd) => started.push(cmd),
    );

    expect(started).toHaveLength(2);
    expect(runs).toHaveLength(2);
    expect(runs[0]?.ok).toBe(true);
    expect(runs[0]?.code).toBe(0);
    expect(runs[0]?.output).toBe("1:0");
    expect(runs[1]?.ok).toBe(false);
    expect(runs[1]?.code).toBe(3);
    expect(runs[1]?.ms).toBeGreaterThanOrEqual(0);
  });

  test("records a failing command's output", async () => {
    const dir = await tempDir();
    const runs = await runVerify(dir, ["printf 'boom' >&2; exit 1"], () => {});
    expect(runs[0]?.output).toContain("boom");
    expect(runs[0]?.ok).toBe(false);
  });

  test("abort kills the whole process group and marks the run failed", async () => {
    const dir = await tempDir();
    const pidFile = join(dir, "child.pid");
    const controller = new AbortController();
    const started = Date.now();
    const runs = await runVerify(
      dir,
      [`echo $$ > "${pidFile}"; sleep 30`],
      () => {
        // Real timer on purpose: this test drives a real child process and needs
        // it alive long enough to record its pid before the abort lands.
        setTimeout(() => controller.abort(), 150);
      },
      controller.signal,
    );
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(5_000);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.ok).toBe(false);
    expect(runs[0]?.output).toContain(STOPPED_MARKER);

    const pid = Number((await readFile(pidFile, "utf8")).trim());
    expect(Number.isInteger(pid)).toBe(true);
    for (let i = 0; i < 40 && alive(pid); i += 1) await delay(50);
    expect(alive(pid)).toBe(false);
  });

  test("an already-aborted signal runs nothing", async () => {
    const dir = await tempDir();
    const started: string[] = [];
    const runs = await runVerify(dir, ["echo hi"], (cmd) => started.push(cmd), AbortSignal.abort());
    expect(runs).toEqual([]);
    expect(started).toEqual([]);
  });
});

// ---------------------------------------------------------------- error tail

describe("errorTail", () => {
  test("strips ANSI, makes the root relative, and groups repeats with ×N", () => {
    const root = join(tmpdir(), "cld-root");
    const output = [
      "✓ passes",
      "\u001b[31mFAIL  " + root + "/src/a.test.ts > adds\u001b[0m",
      "AssertionError: expected 1 to be 2",
      "  at src/a.test.ts:10:5",
      "  at node_modules/vitest/index.js:1:1",
      "FAIL  src/b.test.ts > subtracts",
      "Expected: 3",
      "Received: 4",
      "  at src/b.test.ts:20:5",
      "FAIL  src/c.test.ts > third",
      "Error: boom",
      "FAIL  src/d.test.ts > fourth",
      "Error: nope",
      "FAIL  src/b.test.ts > subtracts",
    ].join("\n");

    const tail = errorTail(run({ cmd: "npm test", output }), root);
    expect(tail[0]).toBe("`npm test`");
    expect(tail.some((line) => line.includes("×2"))).toBe(true);
    expect(tail.some((line) => line.includes("Expected: 3"))).toBe(true);
    expect(tail.some((line) => line.includes("node_modules"))).toBe(false);
    expect(tail.some((line) => line.includes(root))).toBe(false);
    expect(tail.some((line) => line.includes("src/a.test.ts"))).toBe(true);
    expect(tail.some((line) => line.includes("src/d.test.ts"))).toBe(false);
    expect(tail.some((line) => line.includes("\u001b"))).toBe(false);
  });

  test("falls back to the last lines and enforces 25 lines of 200 chars", () => {
    const long = "x".repeat(500);
    const output = Array.from({ length: 40 }, (_, i) => `line ${i} ${long}`).join("\n");
    const tail = errorTail(run({ cmd: "make check", output }), "/repo");

    expect(tail[0]).toBe("`make check`");
    expect(tail).toHaveLength(25);
    for (const line of tail) expect(line.length).toBeLessThanOrEqual(200);
  });

  test("falls back to an error line when no reporter header exists", () => {
    const output = ["starting", "TypeError: x is not a function", "    at src/main.ts:3:9"].join("\n");
    const tail = errorTail(run({ cmd: "node main.js", output }), "/repo");
    expect(tail.join("\n")).toContain("TypeError: x is not a function");
  });
});

describe("envFailure", () => {
  test("is silent for a passing run or one we stopped", () => {
    expect(envFailure(run({ ok: true }))).toBeUndefined();
    expect(envFailure(run({ output: `${STOPPED_MARKER}\n`, signal: "SIGTERM" }))).toBeUndefined();
  });

  test("reports signals, 127 and 134", () => {
    expect(envFailure(run({ code: null, signal: "SIGKILL" }))).toMatch(/SIGKILL/);
    expect(envFailure(run({ code: 127 }))).toMatch(/127/);
    expect(envFailure(run({ code: 134 }))).toMatch(/134/);
  });

  test("reports loader and missing-runtime phrases", () => {
    expect(envFailure(run({ code: 0, output: "sh: pytest: command not found" }))).toMatch(/pytest/);
    expect(envFailure(run({ code: 0, output: "env: node: No such file or directory" }))).toMatch(/node/);
    expect(envFailure(run({ code: 0, output: "foo is not recognized as an internal or external command" })))
      .toBeTruthy();
    expect(envFailure(run({ code: 0, output: "cannot execute binary file" }))).toBeTruthy();
    expect(envFailure(run({ code: 0, output: "dyld[12]: Library not loaded: libfoo.dylib" }))).toBeTruthy();
  });

  test("is silent for an ordinary test failure", () => {
    expect(envFailure(run({ code: 1, output: "FAIL src/a.test.ts\nAssertionError: expected 1 to be 2" })))
      .toBeUndefined();
  });
});

describe("sameFailure", () => {
  test("ignores timings and counts", () => {
    const a = ["`npm test`", "FAIL src/a.test.ts (12ms)", "AssertionError: expected 1 to be 2"];
    const b = ["`npm test`", "FAIL src/a.test.ts (15ms)", "AssertionError: expected 1 to be 2"];
    expect(sameFailure(a, b)).toBe(true);
    expect(sameFailure(a, ["`npm test`", "FAIL src/b.test.ts (12ms)"])).toBe(false);
  });
});
