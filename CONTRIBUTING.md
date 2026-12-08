# Contributing

PRs are welcome.

## Before you start

- Open an issue for a behaviour change; bugs can go straight to a PR.
- Read [docs/development.md](docs/development.md) and [docs/wireframe.md](docs/wireframe.md).
- Keep the core engine-free: no transport (MCP/CLI) imports inside `src/jobs/`, `src/workspace/`,
  `src/verify/`, `src/report/`, `src/plan/`.
- New behaviour needs a test that fails without it. Job-level tests use the fake engine; only the
  workspace test touches real git.

## The checks

```bash
npm run typecheck
npm test
npm run bundle
npm run checksums
```

All four must pass. Do not commit a `dist/` change without the matching `src/` change, or the other
way round.

## Commits

One concern per commit. If the change is user-visible, add a `CHANGELOG.md` line under
`## Unreleased` and bump the version in the release PR, not in every contribution.

## Adding a provider

1. Add it to `PROVIDER_IDS` in `src/domain.ts` and `PROVIDERS` in `src/providers/registry.ts`.
2. Add its role defaults and presets in `src/routing/models.ts`.
3. Declare it in `src/engine/config.ts` if it needs a custom OpenCode provider block.
4. Add the login branch in `src/cli/login.ts`.
5. Tests: detection, route defaults, config generation, and the consent line.
