# Development

```bash
npm ci
npm run typecheck
npm test
npm run build
npm run bundle
```

`dist/cli.mjs` and `dist/mcp.mjs` are committed because plugin installs run them directly from
`${CLAUDE_PLUGIN_ROOT}`. Re-run `npm run bundle` after any `src/` change that ships.

## Layout

| Path | Unit |
|---|---|
| `src/domain.ts` | frozen vocabulary: types, ports, error codes |
| `src/util/` | ids, atomic IO, paths, platform, text, clock, logger |
| `src/config/` | Zod schemas, precedence, `addAllowCommand` |
| `src/providers/` | provider registry and detection |
| `src/routing/` | presets, routes, fallback chains, spend ledger |
| `src/consent/` | store, gate, route movement, consent block |
| `src/plan/` | grammar, groups, overlap, needs |
| `src/report/` | pure result renderers |
| `src/verify/` | command runner, environment detection, error tails |
| `src/permissions/` | worker/research rulesets, hard denylist |
| `src/workspace/` | git, worktrees, diff, 3-way landing, lock |
| `src/engine/` | Engine port + Pi (`pi --mode rpc`) adapter |
| `src/jobs/` | phases, budget, attempts, records, repro, batches, integration |
| `src/research/` | scout loop, brief parser, ref validation |
| `src/cli/` | commands, login, hook |
| `src/mcp/` | MCP server, tools, instructions |

The seam between the runner and the batch scheduler is `src/jobs/contract.ts`.

## Tests

- Unit tests per module; no network, no real provider, temp dirs only.
- A real-git integration test for worktrees, diffs, landing and locks.
- Fake-engine job tests: `OK`, `FAIL`, `PARTIAL`, `BLOCKED`→reply→`OK`, permission asks, cancel.
- An in-memory MCP round trip.

Keep the suite under a minute. Tests must not depend on a developer's HOME, global git config or
an installed `pi` binary.

## Release

```bash
npm run bump patch     # or minor / major / X.Y.Z
git add -A
git commit -m "claude-local-driver 0.1.1: <headline>"
git tag v0.1.1
git push --follow-tags
```

The tag triggers `.github/workflows/release.yml`: typecheck, tests, build, bundle, manifest checks,
then a GitHub Release with the packed plugin and the changelog section (and an npm publish when
`NPM_TOKEN` is configured).

## Style

Boring code wins. Validate at boundaries, keep pure functions pure, inject the clock and engine for
tests, and never let a transport concern leak into `src/jobs/`.
