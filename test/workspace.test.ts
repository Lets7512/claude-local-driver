import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DriverError } from "../src/domain.js";
import { leftoverMarkers, reapply, worktreeDiff } from "../src/workspace/diff.js";
import {
  GitFailedError,
  callRoot,
  git,
  hasCommits,
  operationInProgress,
  projectRoot,
  workspaceRoot,
} from "../src/workspace/git.js";
import { inside } from "../src/workspace/guards.js";
import { conflictPaths, land } from "../src/workspace/land.js";
import { withLock } from "../src/workspace/lock.js";
import { createWorktree, jobWorktree, removeWorktree } from "../src/workspace/worktree.js";

const roots: string[] = [];
const savedEnv = { ...process.env };

beforeEach(() => {
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_AUTHOR_NAME = "Test";
  process.env.GIT_AUTHOR_EMAIL = "test@example.com";
  process.env.GIT_COMMITTER_NAME = "Test";
  process.env.GIT_COMMITTER_EMAIL = "test@example.com";
  delete process.env.CLD_LOCK_TIMEOUT_MS;
});

afterEach(() => {
  for (const key of ["CLD_LOCK_TIMEOUT_MS", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"]) {
    const saved = savedEnv[key];
    if (saved === undefined) delete process.env[key];
    else process.env[key] = saved;
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function shRaw(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function sh(cwd: string, args: string[]): string {
  return shRaw(cwd, args).trim();
}

/** A temporary repository with one commit and the given tracked files. */
function makeRepo(files: Record<string, string | Buffer> = { "a.txt": "one\n" }): string {
  const root = mkdtempSync(join(tmpdir(), "claude-local-driver-workspace-"));
  roots.push(root);
  sh(root, ["init", "-q", "."]);
  sh(root, ["config", "user.name", "Test"]);
  sh(root, ["config", "user.email", "test@example.com"]);
  sh(root, ["config", "commit.gpgsign", "false"]);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  sh(root, ["add", "-A"]);
  sh(root, ["commit", "-qm", "init"]);
  return root;
}

/** A promise plus its resolver, for tests that coordinate two lock holders. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeDirtyRepo(): string {
  const root = makeRepo({ "a.txt": "one\n", "b.txt": "two\n", ".gitignore": "node_modules/\n" });
  mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(root, "node_modules", "pkg", "index.js"), "dep\n");
  mkdirSync(join(root, ".claude-local-driver"), { recursive: true });
  writeFileSync(join(root, ".claude-local-driver", "junk.txt"), "state\n");
  writeFileSync(join(root, "a.txt"), "one\ndirty\n");
  writeFileSync(join(root, "u.txt"), "untracked\n");
  return root;
}

describe("git helpers", () => {
  it("resolves the project root and rejects directories outside a repository", () => {
    const root = makeRepo();
    expect(projectRoot(root)).toBe(realpathSync(root));
    expect(callRoot(root)).toBe(realpathSync(root));

    const outside = mkdtempSync(join(tmpdir(), "claude-local-driver-notrepo-"));
    roots.push(outside);
    expect(() => projectRoot(outside)).toThrow(DriverError);
    try {
      projectRoot(outside);
    } catch (err) {
      expect((err as DriverError).code).toBe("NOT_A_REPOSITORY");
    }
    expect(workspaceRoot(outside)).toBe(realpathSync(outside));
    expect(callRoot(outside)).toBe(realpathSync(outside));
    expect(() => callRoot("relative/path")).toThrow(DriverError);
    expect(() => callRoot("relative/path")).toThrow(/absolute/);
  });

  it("reports whether HEAD has a commit", () => {
    const root = mkdtempSync(join(tmpdir(), "claude-local-driver-empty-"));
    roots.push(root);
    sh(root, ["init", "-q", "."]);
    expect(hasCommits(root)).toBe(false);
    writeFileSync(join(root, "a.txt"), "one\n");
    sh(root, ["add", "-A"]);
    sh(root, ["commit", "-qm", "init"]);
    expect(hasCommits(root)).toBe(true);
  });

  it("throws a GitFailedError for a failing command", () => {
    const root = makeRepo();
    expect(() => git(root, ["rev-parse", "does-not-exist"])).toThrow(GitFailedError);
  });

  it("detects a merge in progress and unmerged index entries", () => {
    const root = makeRepo();
    expect(operationInProgress(root)).toBeUndefined();
    const head = sh(root, ["rev-parse", "HEAD"]);
    writeFileSync(join(root, ".git", "MERGE_HEAD"), `${head}\n`);
    expect(operationInProgress(root)).toContain("merge");
    rmSync(join(root, ".git", "MERGE_HEAD"));
    expect(operationInProgress(root)).toBeUndefined();
  });
});

describe("worktrees", () => {
  it("carries HEAD, dirty tracked files, untracked files and links dependency dirs", () => {
    const root = makeDirtyRepo();
    const worktree = createWorktree(root, "j0001", ["node_modules"]);

    expect(worktree.head).toBe(sh(root, ["rev-parse", "HEAD"]));
    expect(worktree.stash.length).toBeGreaterThan(0);
    expect(worktree.base.length).toBeGreaterThan(0);
    expect(readFileSync(join(worktree.path, "a.txt"), "utf8")).toBe("one\ndirty\n");
    expect(readFileSync(join(worktree.path, "u.txt"), "utf8")).toBe("untracked\n");
    expect(existsSync(join(worktree.path, ".claude-local-driver"))).toBe(false);

    const depLink = join(worktree.path, "node_modules");
    expect(lstatSync(depLink).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(depLink, "pkg", "index.js"), "utf8")).toBe("dep\n");
    expect(worktree.links).toEqual(["node_modules"]);
    expect(worktree.linked).toEqual([depLink]);

    const tracked = sh(root, ["ls-tree", "-r", "--name-only", worktree.base]).split("\n");
    expect(tracked).toContain("a.txt");
    expect(tracked).toContain("u.txt");
    expect(tracked).not.toContain("node_modules/pkg/index.js");
    expect(tracked).not.toContain(".claude-local-driver/junk.txt");
    expect(sh(root, ["show", `${worktree.base}:a.txt`])).toBe("one\ndirty");

    const recovered = jobWorktree(root, "j0001", worktree.base, ["node_modules"]);
    expect(recovered?.head).toBe(worktree.head);
    expect(recovered?.links).toEqual(["node_modules"]);
    expect(recovered?.base).toBe(worktree.base);

    removeWorktree(root, worktree);
    expect(existsSync(worktree.path)).toBe(false);
    expect(sh(root, ["worktree", "list", "--porcelain"])).not.toContain(worktree.path);
    expect(jobWorktree(root, "j0001", worktree.base, ["node_modules"])).toBeUndefined();
  });

  it("does not symlink over a tracked dependency directory", () => {
    const root = makeRepo({ "a.txt": "one\n", "vendor/dep.txt": "tracked\n" });
    const worktree = createWorktree(root, "j0002", ["vendor"]);
    expect(worktree.links).toEqual([]);
    expect(lstatSync(join(worktree.path, "vendor")).isSymbolicLink()).toBe(false);
    expect(sh(worktree.path, ["ls-tree", "-r", "--name-only", worktree.base])).toBe(
      "a.txt\nvendor/dep.txt",
    );
  });

  it("creates an isolated worktree and lands changes in a non-git directory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-local-driver-nongit-"));
    roots.push(dir);
    writeFileSync(join(dir, "hello.txt"), "before\n");

    const wt = createWorktree(dir, "j9999", []);
    expect(readFileSync(join(wt.path, "hello.txt"), "utf8")).toBe("before\n");
    writeFileSync(join(wt.path, "hello.txt"), "after\n");
    const diff = worktreeDiff(wt);
    expect(diff.changed).toHaveLength(1);

    const conflict = await land(dir, "j9999", diff.patch, ["hello.txt"]);
    expect(conflict).toBeUndefined();
    expect(readFileSync(join(dir, "hello.txt"), "utf8")).toBe("after\n");
    removeWorktree(dir, wt);
  });
});

describe("diffs", () => {
  it("counts modified, added, deleted and binary files", () => {
    const root = makeRepo({ "a.txt": "one\n", "del.txt": "bye\n" });
    const worktree = createWorktree(root, "j0003");
    writeFileSync(join(worktree.path, "a.txt"), "one\ntwo\nthree\n");
    rmSync(join(worktree.path, "del.txt"));
    writeFileSync(join(worktree.path, "new.txt"), "n1\nn2\n");
    writeFileSync(join(worktree.path, "blob.bin"), Buffer.from([0, 1, 2, 255]));

    const { patch, changed } = worktreeDiff(worktree);
    expect(patch).toContain("GIT binary patch");
    const byPath = new Map(changed.map((file) => [file.path, file]));
    expect(byPath.get("a.txt")).toMatchObject({ status: "M", add: 2, del: 0 });
    expect(byPath.get("del.txt")).toMatchObject({ status: "D", add: 0, del: 1 });
    expect(byPath.get("new.txt")).toMatchObject({ status: "A", add: 2, del: 0 });
    expect(byPath.get("blob.bin")).toMatchObject({ add: 0, del: 0 });
  });

  it("reapplies a patch and reports the paths it could not merge", () => {
    const root = makeRepo({ "a.txt": "one\ntwo\n" });
    const worktree = createWorktree(root, "j0004");
    writeFileSync(join(worktree.path, "a.txt"), "job\ntwo\n");
    const { patch } = worktreeDiff(worktree);

    git(worktree.path, ["reset", "-q"]);
    writeFileSync(join(worktree.path, "a.txt"), "other\ntwo\n");
    git(worktree.path, ["add", "a.txt"]);

    expect(reapply(worktree, patch)).toEqual(["a.txt"]);
    expect(readFileSync(join(worktree.path, "a.txt"), "utf8")).toContain("<<<<<<<");
  });

  it("finds leftover conflict markers in staged content", () => {
    const root = makeRepo({ "a.txt": "one\n" });
    const worktree = createWorktree(root, "j0005");
    writeFileSync(
      join(worktree.path, "a.txt"),
      "one\n<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> b\n",
    );
    worktreeDiff(worktree);
    expect(leftoverMarkers(worktree)).toEqual(["a.txt"]);
  });
});

describe("landing", () => {
  it("applies a patch to the checkout and leaves the user's index untouched", async () => {
    const root = makeRepo({ "a.txt": "one\n", "keep.txt": "k\n" });
    const worktree = createWorktree(root, "j0006");
    writeFileSync(join(worktree.path, "a.txt"), "one\nlanded\n");
    writeFileSync(join(worktree.path, "new.txt"), "new\n");
    const { patch, changed } = worktreeDiff(worktree);

    const conflict = await land(root, "j0006", patch, changed.map((file) => file.path));
    expect(conflict).toBeUndefined();
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("one\nlanded\n");
    expect(readFileSync(join(root, "new.txt"), "utf8")).toBe("new\n");
    expect(sh(root, ["diff", "--cached", "--name-only"])).toBe("");
    const status = shRaw(root, ["status", "--porcelain"]);
    expect(status).toContain(" M a.txt");
    expect(status).toContain("?? new.txt");
  });

  it("reports a conflict without touching the checkout or the index", async () => {
    const root = makeRepo({ "a.txt": "one\ntwo\n" });
    const first = createWorktree(root, "j0007");
    writeFileSync(join(first.path, "a.txt"), "first\ntwo\n");
    const firstDiff = worktreeDiff(first);

    const second = createWorktree(root, "j0008");
    writeFileSync(join(second.path, "a.txt"), "second\ntwo\n");
    const secondDiff = worktreeDiff(second);

    expect(await land(root, "j0007", firstDiff.patch, firstDiff.changed.map((file) => file.path))).toBeUndefined();
    const text = await land(root, "j0008", secondDiff.patch, secondDiff.changed.map((file) => file.path));

    expect(text).toBeDefined();
    expect(conflictPaths(text ?? "")).toContain("a.txt");
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("first\ntwo\n");
    expect(sh(root, ["diff", "--cached", "--name-only"])).toBe("");
  });

  it("parses conflict paths from git output", () => {
    expect(
      conflictPaths(
        [
          "Applied patch to 'src/a.ts' with conflicts.",
          "error: patch failed: src/b.ts:12",
          "error: src/c.ts: patch does not apply",
          "U\tsrc/d.ts",
        ].join("\n"),
      ),
    ).toEqual(["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"]);
  });
});

describe("landing lock", () => {
  it("never lets two holders run at once", async () => {
    const root = makeRepo();
    const acquired = deferred();
    const release = deferred();
    let secondStarted = false;

    const first = withLock(root, async () => {
      acquired.resolve();
      await release.promise;
      return "first";
    });
    await acquired.promise;
    const second = withLock(root, () => {
      secondStarted = true;
      return "second";
    });
    expect(secondStarted).toBe(false);

    release.resolve();
    expect(await first).toBe("first");
    expect(await second).toBe("second");
    expect(existsSync(join(root, ".claude-local-driver", "land.lock"))).toBe(false);
  });

  it("breaks a stale pid-0 lock", async () => {
    const root = makeRepo();
    mkdirSync(join(root, ".claude-local-driver"), { recursive: true });
    writeFileSync(
      join(root, ".claude-local-driver", "land.lock"),
      JSON.stringify({ pid: 0, at: Date.now(), token: "stale" }),
    );
    await expect(withLock(root, () => "acquired")).resolves.toBe("acquired");
    expect(existsSync(join(root, ".claude-local-driver", "land.lock"))).toBe(false);
  });

  // The lock polls the filesystem every 200 ms on a real clock; that interval is
  // the behavior under test, so a genuine (short) wait is intended here.
  it("times out while a live holder keeps the lock", async () => {
    const root = makeRepo();
    process.env.CLD_LOCK_TIMEOUT_MS = "150";
    const acquired = deferred();
    const release = deferred();
    const holder = withLock(root, async () => {
      acquired.resolve();
      await release.promise;
    });
    await acquired.promise;

    await expect(withLock(root, () => "never")).rejects.toMatchObject({ code: "LOCK_TIMEOUT" });
    release.resolve();
    await holder;
  });
});

describe("guards", () => {
  it("keeps paths inside the repository", () => {
    const root = makeRepo();
    expect(inside(root, root)).toBe(true);
    expect(inside(root, join(root, "src", "a.ts"))).toBe(true);
    expect(inside(root, `${root}-sibling`)).toBe(false);
    expect(inside(root, join(root, "..", "outside.ts"))).toBe(false);
  });
});
