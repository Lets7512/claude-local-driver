# Unit 6 — plan

Own: `src/plan/parse.ts`, `src/plan/groups.ts`, `src/plan/index.ts`, `test/plan.test.ts`.

Read wireframe §4.4. Implement:

- `PLAN_FORMAT: string` (the one-line grammar shown to Claude; keep upstream wording).
- `parsePlan(source: string): Plan` — one H1; `## s1|step-1|1 <title>`; duplicate ids rejected;
  fields are `^[a-z][a-z-]*:\s?(.*)$`, continuation lines start with ≥2 spaces and append trimmed;
  free prose stays in `text`, not a field.
  Validate: steps only after the title; at least one step; `files:` and `done-when:` required;
  difficulty enum; kind fix|change; no `files:` under `.claude-local-driver/`; **≥3 numbered/lettered changes
  in `do:`** rejected with the line number and the `3a/3b` suggestion. Count line-start and inline
  markers after `.`/`;`/`:`; hyphen/star bullets are not counted.
  Errors are `Error` messages starting `line N: …` or `step <id> (line N): …`.
- `Group = {label, steps}`; `selectGroups(plan, spec): Group[]` — `"3"`, `"3-5"`, `"1-2,3,4"`;
  normalise `s1/step-1`; reject unknown, backwards, duplicate membership; groups sorted by plan
  order; reject a `needs:` pointing at a later group.
- `overlap(a,b): string | undefined` — equal or nested `files:` entry, inner path returned.
- `needsOf(group): string[]` — ids outside the group, de-duplicated.
- `inlinePlan` text builder used by jobs: export
  `inlinePlanSource(task: string, files?: string, doneWhen?: string): string` producing
  `# <first line ≤70>\n\n## 1 task\nfiles: …\ndo: …\ndone-when: …` with multi-line values indented.

Tests: every rejection with its message shape; field continuation; normalisation; groups/ranges;
overlap nested vs sibling; needs; bullets vs numbered; inlinePlan indent. No filesystem.
