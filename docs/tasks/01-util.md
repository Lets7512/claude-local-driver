# Unit 1 — util

Own: `src/util/platform.ts`, `src/util/ids.ts`, `src/util/atomic.ts`, `src/util/paths.ts`,
`src/util/text.ts`, `src/util/log.ts`, `src/util/index.ts` (barrel), `test/util.test.ts`.

Implement:

**platform.ts**
- `isAlive(pid): boolean` — `process.kill(pid,0)`; EPERM = alive.
- `killProcessGroup(pid: number | undefined, signal?: NodeJS.Signals): void` — POSIX kill(-pid);
  Windows `taskkill /pid <p> /T /F`; never throws.
- `which(name, platform?, env?): string | undefined` — PATH, Windows PATHEXT and case-insensitive.
- `gitBash(platform?, env?): string | undefined` — Windows only; CLAUDE_CODE_GIT_BASH_PATH,
  `<git>/../bin/bash.exe`, ProgramFiles / LOCALAPPDATA default installs. Never bare `bash`.
- `normalisePath(p): string` — separators to `/`.

**ids.ts**
- `newId(prefix: IdPrefix): string` — prefix + 4 base36 chars from 4 random bytes, padded.
- `class IdGenerator implements IdSource` — injectable `random?: (n)=>Uint8Array`; `next(prefix)`,
  `token(bytes=8): string` hex.
- `assertJobId/assertBatchId/assertResearchId(id): string` — throw `DriverError("JOB_NOT_FOUND", …)`
  with a helpful message; the shape is a path-safety control.

**atomic.ts**
- `ensureDir(path)`; `writeTextAtomic(path,text)` (temp name with pid+token, then rename);
  `writeJsonAtomic(path,value)` (pretty + trailing newline); `readJsonFile<T>(path): T|undefined`
  (undefined on ENOENT/empty/invalid, never throws); `readTextFile(path): string|undefined`.

**paths.ts**
- `pathWithin(root,candidate): boolean` — resolve, candidate == root or below; reject sibling
  prefix (`/a/bc` vs `/a/b`).
- `relativePosix(root,abs)`, `isDirectory`, `isRealDirectory` (not symlink), `isFile`,
  `symlinkDir(target,path)` (junction on win32), `removeLink(path)` (only symlinks),
  `removeDir(path)` (recursive force, retry EBUSY/EPERM).

**text.ts**
- `redact(s)` — strip `sk-…` and `ci_live-…` key-shaped runs (≥16 chars).
- `oneLine(s)`, `clip(s,max)` (end ellipsis), `fitLine(line,max=200)` (tabs→2 spaces; over max,
  elide the MIDDLE), `wrapLine(line,max=200)` (spaces; long word kept), `escapeRegExp`.

**log.ts**
- `class SystemClock implements Clock` — `now()`, `setTimeout(fn,ms)` with `cancel()` + `unref()`.
- `sleep(ms, signal?)` resolves early on abort.
- `createLogger(stream = process.stderr): Logger` — one JSON object per line, never throws.

Tests must cover: id shape `^[jbrq][0-9a-z]{4}$`, 2000 unique draws, token length; atomic record
visible whole under repeated reads + readJsonFile undefined for garbage; pathWithin escaping `..`
and `/a/bc`; removeLink not following the target; both key prefixes redacted with prose untouched;
middle elision; wrap; clock cancel; logger lines parse as JSON.
