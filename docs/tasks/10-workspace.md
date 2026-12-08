# Unit 10 — workspace (git)

Own: `src/workspace/git.ts`, `src/workspace/worktree.ts`, `src/workspace/diff.ts`,
`src/workspace/land.ts`, `src/workspace/lock.ts`, `src/workspace/guards.ts`,
`src/workspace/index.ts`, `test/workspace.test.ts`.

Read wireframe §5.2, §5.3 (landing), §8. Use `src/util` (platform, paths) and `DriverError`.

**git.ts**
- `git(cwd, args, env?): string` — execFileSync, `core.longpaths` on win32, maxBuffer 256 MiB.
- `gitOrThrow`, `projectRoot(cwd)` → DriverError NOT_A_REPOSITORY with a clear message.
- `callRoot(root?)` — undefined → projectRoot(cwd); supplied must be absolute and a repository.
- `hasCommits(root)`, `operationInProgress(root): string | undefined` (merge/rebase/cherry-pick/
  revert markers via `rev-parse --git-path`, plus `ls-files --unmerged`).

**worktree.ts**
- Types: `Worktree {path, head, stash, base, links, linked}`.
- `createWorktree(root, job, linkDirs): Worktree` — HEAD; `stash create`; `worktree add --detach`;
  apply stash; copy untracked non-ignored files (skip `.claude-local-driver`, link dirs, nested-repo entries
  ending `/`); symlink existing link dirs that are not in the worktree; on failure unlink+remove+
  prune; stage excluding `.claude-local-driver`/linked dirs (skip gitignored exclusions) and `write-tree` → base.
- `removeWorktree(root, worktree)`, `jobWorktree(root, job, base, linkDirs)` (only a real directory;
  links from `lstat`).

**diff.ts**
- `worktreeDiff(worktree): {patch: string; changed: Changed[]}` — stage, `diff --cached --binary`,
  numstat/name-status `-z --no-renames`; binary `-` counts → 0.
- `reapply(worktree, patch): string[]` — `git apply --3way`, return unmerged paths.
- `leftoverMarkers(worktree): string[]` — `diff --cached --check <base>` parse “leftover conflict
  marker”.

**land.ts**
- `land(root, job, patch, paths): Promise<string | undefined>` — under the lock: throwaway index
  copied from the real index, `GIT_INDEX_FILE`, add present paths, `apply --3way --check` with
  parsed verdict (git can exit 0 with conflicts), then apply; return undefined or conflict text;
  never leave the user's index modified; remove the temp index.
- `conflictPaths(text): string[]`.

**lock.ts**
- `withLock<T>(root, fn): Promise<T>` — `.claude-local-driver/land.lock`; unique temp file written whole then
  hard-linked; stale holder (dead pid, or pid 0) broken via rename with token check; only the token
  owner removes; 10 min default (`CLD_LOCK_TIMEOUT_MS` hook); waits 200 ms; DriverError
  LOCK_TIMEOUT.

**guards.ts**
- `inside(root, path)` (pathWithin). Nothing else.

Tests (real git in mkdtemp; set `GIT_AUTHOR_NAME/EMAIL` & committer env or `git -c`): worktree
carries HEAD + dirty tracked + untracked, links dependency dirs, base excludes them; diff counts;
land success and conflict leaves the user tree untouched; reapply marks conflicts; lock mutual
exclusion and stale break; operationInProgress on a fabricated MERGE_HEAD; projectRoot error.
