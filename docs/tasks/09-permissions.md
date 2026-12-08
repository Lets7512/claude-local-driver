# Unit 9 — permissions

Own: `src/permissions/rules.ts`, `src/permissions/deny.ts`, `src/permissions/scripts.ts`,
`src/permissions/index.ts`, `test/permissions.test.ts`.

Read wireframe §6. Port the upstream lists and ordering; no OpenCode dependency (plain data).

**deny.ts**
- `PACKAGE_MANAGERS`, `WRITE_OR_RUN` (programs whose always-allow prefix could write/execute),
  `HARD_DENY` (exactly the upstream set: installs, git mutations, rm variants, sudo/curl/wget/ssh/
  scp, shell invocations and pipe targets, command substitution, find exec/delete/fprint, sed -i,
  rg --no-ignore, `.env` segments, test-runner escape hatches, spaced/typo install forms),
  `LOCKFILES`, `PROTECTED` (git, claude-local-driver state, env, claude-local-driver.json, lockfiles), `ALWAYS`,
  `EXACT_ALWAYS`, `ENV_READS`.
- `canAlwaysAllow(prefix)` — false when the first program is in WRITE_OR_RUN.
- `isHardDenied(command)` — split on `&& || ; | \n $( backtick`, trim trailing `)`, plus the whole
  command; glob-match each segment against HARD_DENY.
- `commandPrefix(command)` — first program + a bare second word when it looks like a name.

**rules.ts**
- `workerRuleset({scripts?, exact?, allowCommands?, linked?, onBlockedCommand?}): PermissionRule[]`
  in the exact upstream order: deny `*`; allow read/glob/grep/list/lsp/todowrite/question/finish;
  env reads; deny external/webfetch/websearch/task/skill/doom_loop; allow edit + PROTECTED denies +
  linked dir denies; bash ask-or-deny; allowed commands (static + scripts + allow_commands) as
  `cmd` and `cmd *`; exact commands as typed; `*>*`; stderr forms for allowed commands; `*>*>*`;
  HARD_DENY last.
- `researchRuleset({scripts?, exact?, allowCommands?})` — read/glob/grep/list only; bash commands
  and exact checks; no edit/question/finish.
- `baselinePermission()` — the same static rules in OpenCode's `{permission: action | {pattern: action}}`
  config form, built with `onBlockedCommand: "deny"`; first `*` action per permission, later
  patterns in the nested object.
- `rejectionMessage(what)`.

**scripts.ts**
- `projectScripts(dir): {scripts: string[]; exact: string[]}` — package.json scripts → each package
  manager `run <name>` + `yarn <name>`; `test` adds `npm test`/`npm t`/…; Makefile targets as
  `make <target>` plus `make`; skip names with spaces/wildcards; unreadable package.json = none.

Tests: ruleset ordering/last-rule guarantees; hard deny matrix incl. spaced installs, `bash -c`,
pipe-to-shell, `$()`, `sed -i`, `rg -u`, `.env`; canAlwaysAllow; prefix; project scripts temp dirs;
baseline shape.
