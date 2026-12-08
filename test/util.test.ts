import { chmodSync, lstatSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DriverError, type IdPrefix } from "../src/domain.js";
import {
  IdGenerator,
  SystemClock,
  assertBatchId,
  assertJobId,
  assertResearchId,
  clip,
  createLogger,
  ensureDir,
  escapeRegExp,
  fitLine,
  gitBash,
  isAlive,
  isDirectory,
  isFile,
  isRealDirectory,
  killProcessGroup,
  newId,
  normalisePath,
  oneLine,
  pathWithin,
  readJsonFile,
  readTextFile,
  redact,
  relativePosix,
  removeDir,
  removeLink,
  sleep,
  symlinkDir,
  which,
  wrapLine,
  writeJsonAtomic,
  writeTextAtomic,
} from "../src/util/index.js";

let root = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cld-util-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("ids", () => {
  it("has the documented shape for every prefix", () => {
    const prefixes: IdPrefix[] = ["j", "b", "r", "q"];
    for (const prefix of prefixes) {
      expect(newId(prefix)).toMatch(new RegExp(`^${prefix}[0-9a-z]{4}$`));
    }
    for (let i = 0; i < 2000; i += 1) {
      expect(newId("j")).toMatch(/^[jbrq][0-9a-z]{4}$/);
    }
  });

  it("is unique across 2000 draws", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 2000; i += 1) {
      const id = newId(i % 2 === 0 ? "j" : "b");
      expect(seen.has(id)).toBe(false);
      seen.add(id);
    }
    expect(seen.size).toBe(2000);
  });

  it("generates hex tokens of the requested byte length", () => {
    const generator = new IdGenerator();
    expect(generator.token()).toHaveLength(16);
    expect(generator.token()).toMatch(/^[0-9a-f]{16}$/);
    expect(generator.token(4)).toHaveLength(8);
    expect(generator.token(16)).toHaveLength(32);
  });

  it("uses an injected random source", () => {
    const generator = new IdGenerator(() => Uint8Array.from([0, 0, 0, 1]));
    expect(generator.next("j")).toBe("j0001");
    expect(generator.next("b")).toBe("b0001");
  });

  it("accepts valid ids and rejects path-shaped ones with JOB_NOT_FOUND", () => {
    expect(assertJobId("j7f3a")).toBe("j7f3a");
    expect(assertBatchId("b0000")).toBe("b0000");
    expect(assertResearchId("rzzzz")).toBe("rzzzz");

    for (const bad of ["../etc", "j7F3A", "x1234", "j123", "j12345", ""]) {
      let caught: unknown;
      try {
        assertJobId(bad);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DriverError);
      expect((caught as DriverError).code).toBe("JOB_NOT_FOUND");
      expect((caught as DriverError).message).toContain(bad === "" ? '""' : bad);
    }
    expect(() => assertBatchId("j1234")).toThrowError(DriverError);
    expect(() => assertResearchId("r12/3")).toThrowError(DriverError);
  });
});

describe("atomic io", () => {
  it("writes the whole text under repeated concurrent-style reads", () => {
    const file = join(root, "data.txt");
    const text = `${"x".repeat(64 * 1024)}\nend\n`;
    writeTextAtomic(file, text);
    for (let i = 0; i < 200; i += 1) {
      expect(readTextFile(file)).toBe(text);
    }
    expect(readdirSync(root).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("writes and reads JSON atomically", () => {
    const file = join(root, "data.json");
    writeJsonAtomic(file, { a: 1, b: [true, "z"] });
    expect(readJsonFile(file)).toEqual({ a: 1, b: [true, "z"] });
    expect(readTextFile(file)).toBe(`${JSON.stringify({ a: 1, b: [true, "z"] }, null, 2)}\n`);
  });

  it("returns undefined for missing, empty and invalid JSON", () => {
    const file = join(root, "bad.json");
    writeFileSync(file, "{ not json");
    expect(readJsonFile(file)).toBeUndefined();
    writeFileSync(file, "   \n");
    expect(readJsonFile(file)).toBeUndefined();
    expect(readJsonFile(join(root, "missing.json"))).toBeUndefined();
    expect(readTextFile(join(root, "missing.txt"))).toBeUndefined();
  });

  it("creates nested directories", () => {
    const dir = join(root, "a", "b", "c");
    ensureDir(dir);
    expect(isDirectory(dir)).toBe(true);
  });
});

describe("paths", () => {
  it("accepts the root, children and '.'; rejects '..', escapes and siblings", () => {
    ensureDir(join(root, "child"));
    expect(pathWithin(root, root)).toBe(true);
    expect(pathWithin(root, join(root, "child"))).toBe(true);
    expect(pathWithin(root, join(root, "."))).toBe(true);
    expect(pathWithin(root, join(root, ".."))).toBe(false);
    expect(pathWithin(root, join(root, "child", "..", ".."))).toBe(false);
    expect(pathWithin(root, join(tmpdir(), "definitely-not-under-root"))).toBe(false);
    expect(pathWithin(join(root, "a", "b"), join(root, "a", "bc"))).toBe(false);
  });

  it("computes a posix-relative path", () => {
    expect(relativePosix(root, join(root, "a", "b"))).toBe("a/b");
    expect(relativePosix(root, root)).toBe(".");
  });

  it("distinguishes files, directories and real directories", () => {
    const dir = join(root, "real");
    ensureDir(dir);
    const file = join(root, "file.txt");
    writeFileSync(file, "hi");
    expect(isDirectory(dir)).toBe(true);
    expect(isRealDirectory(dir)).toBe(true);
    expect(isFile(file)).toBe(true);
    expect(isFile(dir)).toBe(false);
    expect(isDirectory(join(root, "nope"))).toBe(false);
  });

  it("removes a symlink without following it", () => {
    const target = join(root, "target");
    ensureDir(target);
    writeFileSync(join(target, "keep.txt"), "keep");
    const link = join(root, "link");
    symlinkDir(target, link);

    expect(isDirectory(link)).toBe(true);
    expect(isRealDirectory(link)).toBe(false);
    expect(readTextFile(join(link, "keep.txt"))).toBe("keep");

    removeLink(link);
    expect(() => lstatSync(link)).toThrow();
    expect(readTextFile(join(target, "keep.txt"))).toBe("keep");

    removeLink(target);
    expect(isRealDirectory(target)).toBe(true);
  });

  it("removes a directory tree recursively", () => {
    const dir = join(root, "tree", "nested");
    ensureDir(dir);
    writeFileSync(join(dir, "f"), "x");
    removeDir(join(root, "tree"));
    expect(isDirectory(join(root, "tree"))).toBe(false);
  });
});

describe("text", () => {
  it("redacts sk- and ci_live_ keys but not ordinary prose", () => {
    const sk = `sk-${"a1".repeat(10)}`;
    const ci = `ci_live_${"b2".repeat(10)}`;
    const out = redact(`keys ${sk} and ${ci} then hello world`);
    expect(out).not.toContain(sk);
    expect(out).not.toContain(ci);
    expect(out).toContain("[redacted]");
    expect(out).toContain("hello world");

    expect(redact("plain prose, no keys here.")).toBe("plain prose, no keys here.");
    expect(redact("sk-short")).toBe("sk-short");
    expect(redact("sk-abc_def-xyz")).toBe("sk-abc_def-xyz");
  });

  it("collapses text onto one line", () => {
    expect(oneLine(" a\n\n b\t c ")).toBe("a b c");
    expect(oneLine("")).toBe("");
  });

  it("clips with a trailing ellipsis", () => {
    expect(clip("abcdef", 3)).toBe("ab…");
    expect(clip("abc", 5)).toBe("abc");
    expect(clip("abc", 0)).toBe("");
  });

  it("elides the middle of a 300-char line and expands tabs", () => {
    const line = `${"H".repeat(150)}${"M".repeat(10)}${"T".repeat(150)}`;
    const fitted = fitLine(line, 200);
    expect(fitted).toHaveLength(200);
    expect(fitted).toContain("…");
    expect(fitted.startsWith("H".repeat(100))).toBe(true);
    expect(fitted.endsWith("T".repeat(99))).toBe(true);
    expect(fitted).not.toContain("MMMM");
    expect(fitLine("\tfoo", 10)).toBe("  foo");
  });

  it("wraps at spaces and leaves a long word intact", () => {
    const words = Array.from({ length: 60 }, (_, i) => `word${i}`);
    const lines = wrapLine(words.join(" "), 200);
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(200);
    expect(lines.join(" ")).toBe(words.join(" "));

    const longWord = "z".repeat(300);
    expect(wrapLine(longWord, 200)).toEqual([longWord]);
  });

  it("escapes every regex metacharacter", () => {
    const literal = "a.b(c)[d]{e}^$|?*+\\";
    expect(new RegExp(escapeRegExp(literal)).test(literal)).toBe(true);
  });
});

describe("clock and sleep", () => {
  it("reports real time and cancels a timer before it fires", () => {
    vi.useFakeTimers();
    try {
      const clock = new SystemClock();
      expect(clock.now()).toBeGreaterThan(0);

      let fired = false;
      const timer = clock.setTimeout(() => {
        fired = true;
      }, 20);
      expect(typeof timer.unref).toBe("function");
      timer.cancel();
      vi.advanceTimersByTime(1000);
      expect(fired).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fires an uncancelled, unref'd timer", () => {
    vi.useFakeTimers();
    try {
      const clock = new SystemClock();
      let fired = false;
      clock.setTimeout(() => {
        fired = true;
      }, 10).unref?.();
      vi.advanceTimersByTime(10);
      expect(fired).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("resolves early on abort", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      let resolved = false;
      const pending = sleep(10_000, controller.signal).then(() => {
        resolved = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(resolved).toBe(false);

      controller.abort();
      await pending;
      expect(resolved).toBe(true);

      await sleep(10_000, AbortSignal.abort());
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("logger", () => {
  it("writes one valid JSON object per line", () => {
    const chunks: string[] = [];
    const logger = createLogger({
      write(chunk: string) {
        chunks.push(chunk);
        return true;
      },
    });
    logger.info("hello", { job: "j1", n: 2 });
    logger.warn("careful");

    const records = chunks
      .join("")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ level: "info", message: "hello", job: "j1", n: 2 });
    expect(records[1]).toMatchObject({ level: "warn", message: "careful" });
    for (const record of records) expect(typeof record.time).toBe("string");
  });

  it("never throws, even with unserialisable fields or a broken stream", () => {
    const chunks: string[] = [];
    const logger = createLogger({
      write(chunk: string) {
        chunks.push(chunk);
        return true;
      },
    });
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => logger.error("still fine", { circular })).not.toThrow();
    expect(() => JSON.parse(chunks.at(-1) ?? "")).not.toThrow();

    const broken = createLogger({
      write() {
        throw new Error("stream closed");
      },
    });
    expect(() => broken.debug("x")).not.toThrow();
  });
});

describe("platform", () => {
  it("normalises separators", () => {
    expect(normalisePath("a\\b\\c")).toBe("a/b/c");
    expect(normalisePath("/a/b")).toBe("/a/b");
  });

  it("reports liveness and never throws on bad kills", () => {
    expect(isAlive(process.pid)).toBe(true);
    expect(isAlive(0)).toBe(false);
    expect(isAlive(999_999_999)).toBe(false);
    expect(() => killProcessGroup(undefined)).not.toThrow();
    expect(() => killProcessGroup(999_999_999)).not.toThrow();
  });

  it("finds executables on PATH", () => {
    const bin = join(root, "bin");
    ensureDir(bin);
    const tool = join(bin, "mytool");
    writeFileSync(tool, "#!/bin/sh\n");
    chmodSync(tool, 0o755);
    expect(which("mytool", "linux", { PATH: bin })).toBe(tool);
    expect(which("mytool", "linux", { PATH: root })).toBeUndefined();
    expect(which("no-such-command-xyz", "linux", { PATH: bin })).toBeUndefined();
  });

  it("is case-insensitive and uses PATHEXT on Windows", () => {
    const bin = join(root, "winbin");
    ensureDir(bin);
    const exe = join(bin, "TOOL.EXE");
    writeFileSync(exe, "");
    expect(which("tool", "win32", { PATH: bin, PATHEXT: ".EXE;.CMD" })).toBe(exe);
    expect(which("TOOL", "win32", { PATH: bin, PATHEXT: ".EXE" })).toBe(exe);
  });

  it("locates Git Bash on Windows and never accepts a bare bash", () => {
    const explicit = join(root, "custom-bash.exe");
    writeFileSync(explicit, "");
    expect(gitBash("win32", { CLAUDE_CODE_GIT_BASH_PATH: explicit })).toBe(explicit);

    const programFiles = join(root, "ProgramFiles");
    const gitBashPath = join(programFiles, "Git", "bin", "bash.exe");
    ensureDir(join(programFiles, "Git", "bin"));
    writeFileSync(gitBashPath, "");
    expect(gitBash("win32", { ProgramFiles: programFiles })).toBe(gitBashPath);

    const bareBin = join(root, "bare");
    ensureDir(bareBin);
    writeFileSync(join(bareBin, "bash.exe"), "");
    expect(gitBash("win32", { PATH: bareBin, PATHEXT: ".EXE" })).toBeUndefined();
  });
});
