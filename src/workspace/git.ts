import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { DriverError } from "../domain.js";

const MAX_BUFFER = 256 * 1024 * 1024;

/** One git invocation, including failures, without converting them to exceptions. */
export type GitResult = {
  ok: boolean;
  status: number;
  stdout: string;
  stderr: string;
};

/** A git command that ran but exited non-zero. */
export class GitFailedError extends Error {
  readonly status: number;
  readonly stderr: string;

  constructor(args: readonly string[], status: number, stdout: string, stderr: string) {
    const detail = stderr.trim() || stdout.trim() || "(no output)";
    super(`git ${args.join(" ")} failed (exit ${status}): ${detail}`);
    this.name = "GitFailedError";
    this.status = status;
    this.stderr = stderr;
  }
}

function run(args: readonly string[], cwd: string, env?: NodeJS.ProcessEnv): GitResult {
  const argv = process.platform === "win32" ? ["-c", "core.longpaths=true", ...args] : [...args];
  const childEnv = env === undefined ? process.env : { ...process.env, ...env };
  const result = spawnSync("git", argv, {
    cwd,
    encoding: "utf8",
    maxBuffer: MAX_BUFFER,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: childEnv,
  });
  if (result.error !== undefined) {
    throw new DriverError(
      "NOT_A_REPOSITORY",
      `git could not run in ${cwd}: ${result.error.message}. Is git installed?`,
      { cwd },
    );
  }
  const status = result.status ?? (result.signal === null ? 1 : 143);
  return {
    ok: status === 0 && result.signal === null,
    status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

/** Run git, returning the raw stdout (patch and NUL-delimited lists must not be trimmed). */
export function gitRaw(cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv): string {
  const result = run(args, cwd, env);
  if (!result.ok) throw new GitFailedError(args, result.status, result.stdout, result.stderr);
  return result.stdout;
}

/** Run git and return trimmed stdout; a non-zero exit throws `GitFailedError`. */
export function git(cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv): string {
  return gitRaw(cwd, args, env).trim();
}

/** Run git without throwing, for callers that interpret the exit status themselves. */
export function gitResult(cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv): GitResult {
  return run(args, cwd, env);
}

/**
 * Run git after proving `cwd` is inside a repository, so a missing repository
 * surfaces as `NOT_A_REPOSITORY` rather than a raw git failure.
 */
export function gitOrThrow(cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv): string {
  const root = projectRoot(cwd);
  return git(root, args, env);
}

/** The repository's top-level directory (the main checkout for a worktree). */
export function projectRoot(cwd: string = process.cwd()): string {
  const result = run(["rev-parse", "--show-toplevel"], cwd);
  const top = result.stdout.trim();
  if (!result.ok || top.length === 0) {
    const detail = result.stderr.trim().split("\n")[0];
    throw new DriverError(
      "NOT_A_REPOSITORY",
      `Not a git repository: ${resolve(cwd)}. Run \`git init\` there, or pass a directory inside a repository.${
        detail === undefined || detail.length === 0 ? "" : ` (git: ${detail})`
      }`,
      { cwd: resolve(cwd) },
    );
  }
  return resolve(top);
}
/**
 * Resolve the workspace root a command or tool operates on. Inside a git
 * repository, this returns the repository top-level; outside a git repository,
 * it returns the resolved directory itself as long as it exists.
 */
export function workspaceRoot(cwd: string = process.cwd()): string {
  const result = run(["rev-parse", "--show-toplevel"], cwd);
  const top = result.stdout.trim();
  if (result.ok && top.length > 0) return resolve(top);
  const abs = resolve(cwd);
  if (existsSync(abs)) return abs;
  throw new DriverError("NOT_A_REPOSITORY", `Directory does not exist: ${abs}`, { cwd: abs });
}

/**
 * Resolve the directory a request operates on. With no argument, use the
 * current directory; a supplied root must be absolute and exist.
 */
export function callRoot(root?: string): string {
  const candidate = root ?? process.cwd();
  if (!isAbsolute(candidate)) {
    throw new DriverError(
      "NOT_A_REPOSITORY",
      `root must be an absolute path, got "${candidate}". Pass the project directory itself.`,
      { root: candidate },
    );
  }
  return workspaceRoot(candidate);
}

/** Whether HEAD points at a commit (a fresh `git init` has none). */
export function hasCommits(root: string): boolean {
  return run(["rev-parse", "--verify", "--quiet", "HEAD"], root).ok;
}

const OPERATION_MARKERS: ReadonlyArray<readonly [string, string]> = [
  ["MERGE_HEAD", "merge"],
  ["rebase-merge", "rebase"],
  ["rebase-apply", "rebase"],
  ["CHERRY_PICK_HEAD", "cherry-pick"],
  ["REVERT_HEAD", "revert"],
];

/**
 * A human-readable name of a git operation in progress that would make a
 * worktree snapshot unreliable, or `undefined` when the tree is settled.
 */
export function operationInProgress(root: string): string | undefined {
  for (const [marker, label] of OPERATION_MARKERS) {
    const result = run(["rev-parse", "--git-path", marker], root);
    if (!result.ok) continue;
    const path = result.stdout.trim();
    if (path.length > 0 && existsSync(resolve(root, path))) return `${label} in progress`;
  }
  const unmerged = run(["ls-files", "--unmerged"], root);
  if (unmerged.ok && unmerged.stdout.trim().length > 0) return "unmerged files";
  return undefined;
}
