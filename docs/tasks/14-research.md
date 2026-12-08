# Unit 14 — research

Own: `src/research/parse.ts`, `src/research/refs.ts`, `src/research/run.ts`,
`src/research/index.ts`, `test/research.test.ts`.

Read wireframe §4.9 and §5.6. Depend on frozen barrels: config, consent (Gate union), routing,
permissions (researchRuleset), verify (checkAllows), workspace, report (renderResearch/failBlock),
jobs (`records` for unlanded), engine port, domain.

Implement:

**parse.ts**
- `Answer` type (`status`, `answer`, `refs`, `confidence`, `repro`, `deadEnds`, `partial`).
- `parseAnswer(text, root, scope, maxWords): Answer | undefined` — last fenced
  `claude-local-driver-research` block, lenient keys (status/confidence/refs|files/repro/
  dead ends|dead_ends/answer|notes), prose continuation, `unsure` status, partial flag; no block →
  final text as UNSURE low confidence; empty → undefined.
- `verifyRepro(answer, ran)` — claimed `` `cmd` `` must appear in commands actually run (normalised
  whitespace, either direction); else prefix `unverified (not run): ` and confidence `low`;
  `not attempted`/`none` pass through.
- `capWords(text, max)`.

**refs.ts**
- `refTokens(text)` — path:line(-line) candidates, Windows drive/backslash aware.
- `collectRefs(text, root, scope, max=5)` — absolute → relative, inside repo/scope, file exists,
  line range valid (1 ≤ start ≤ end ≤ line count), dedupe, rank order.
- `resolveScope(root, paths): {scope: string[]; resolved: string[]} | {fail: string}` — reject
  absolute/escaping; existing entry -> relative (`.` = whole repo); missing -> basename lookup among
  tracked files, ambiguous → `did you mean`, missing → fail.

**run.ts**
- `research(input, ctx): Promise<string>` where
  `ctx = {provider, engineFor(route), clock, ids, logger, progress, signal?}`.
  Steps: scope → config → commits → maxWords (default 200, cap 600) → engineFor/hold → research log
  dir → research chain → one worktree → research ruleset → session → routed prompt → turn-cap partial
  prompt (30 s) → parse/refs/verifyRepro → record (research.json + result.txt) → remove worktree
  (cleanup error never replaces the answer) → unlanded note → gzip events on ANSWER.
- Prompt includes scope, REPRO_RULE, word cap, BRIEF_FORMAT (exported).
- `unlandedJobs(root)` — jobs not landed that are live or hold a worktree with changes, oldest first.

Tests: parse aliases/partial/unsure; refs validation (missing file, out-of-range, scope, Windows
path); resolveScope ambiguous; verifyRepro claimed vs not run. Runner test with a fake engine and a
temp git repo: ANSWER with refs, UNSURE, turn-cap partial, worktree removed. Keep it short.
