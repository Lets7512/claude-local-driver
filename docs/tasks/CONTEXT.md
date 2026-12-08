# Shared brief for all implementation agents

Repo: `this repository`
Runtime: Node 26, ESM, TypeScript strict (NodeNext, `noUncheckedIndexedAccess`), vitest 3.
Installed: zod, @modelcontextprotocol/sdk. Read `src/domain.ts` first — it is the frozen contract.
Read `docs/wireframe.md` §4 (data contracts) and §9 (why this port is cleaner).

## Hard rules
- Create/overwrite ONLY the files named in your task. Never edit package.json, tsconfig*.json,
  vitest.config.ts, src/domain.ts, or another unit's files; another agent owns them.
- Local imports use `.js` extensions. No new dependencies. No network. No Bun APIs.
- Validate parsed files/JSON at the boundary. No casts that fabricate a shape; narrow with
  `typeof`/`in` or a zod schema.
- Tests: `test/<unit>.test.ts`, temp dirs via `mkdtemp` + cleanup. Never touch the real HOME,
  global git config, or the project repo. Gate: `npx vitest run test/<unit>.test.ts` passes.
  Do not run the whole suite or a full-repo typecheck; siblings are writing concurrently.
- Public functions: explicit return types, small, no dead code.

## Compatibility contract
Keep upstream cheap-ag behaviour where `docs/wireframe.md` states it: result statuses, block
grammar, plan grammar, `.claude-local-driver/` layout, MCP tool names. Improve internals only.
