# Unit 8 — verify

Own: `src/verify/commands.ts`, `src/verify/run.ts`, `src/verify/tail.ts`, `src/verify/index.ts`,
`test/verify.test.ts`.

Read wireframe §5.3. Implement:

**commands.ts**
- `verifyCommands(doneWhen: string[], testCmd?: string): string[]` — all non-empty backticked
  fragments in order; else `[test_cmd]`; else `[]`.
- `checkAllows(cmd): string[]` — the command, each `&&||;|` segment, and each segment with leading
  `NAME=value` / `export NAME=value` stripped; de-duplicated, first-seen order.

**run.ts**
- `runVerify(cwd, cmds, onStart, signal?): Promise<VerifyRun[]>` — run in order, stop at first
  failure or abort; onStart before each.
- One command: shell execution in `cwd` with `CI=1`, `FORCE_COLOR=0`, own process group, detached
  on POSIX, 5-minute backstop, output kept to the last 1 MiB, on abort kill the process group and
  mark `ok:false`; resolve code/signal/ms/output. On Windows use `gitBash()` when available.
- Do not leave child processes behind: kill the group on exit/close.

**tail.ts**
- `errorTail(run, root): string[]` — strip ANSI, make `root` and its forward-slash form relative,
  split, drop pass/progress noise unless the line carries a failure marker; group at most 3
  distinct failures (key = headline with digits normalised, repeats ×N), each up to 5 lines
  (message, expected/received, first non-node_modules frame); else last lines. At most 25 lines,
  each ≤200 chars (middle elide); first line `` `<cmd>` ``.
- `envFailure(run): string | undefined` — undefined when ok or stopped by claude-local-driver; signal; exit
  127; exit 134; or loader phrases (`command not found`, `is not recognized …`, `cannot execute
  binary`, missing node/npx/python/pytest/go/cargo, dyld).
- `sameFailure(a,b)` — tails equal after digits→`#`.

Tests: extraction/segments/env prefixes; a passing then failing command stops the list; abort
kills a sleeping child (POSIX; skip on win32); error tail grouping and the 25/200 limits; env
detection; sameFailure ignoring timings.
