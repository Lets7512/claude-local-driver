/**
 * `claude-local-driver clean [--all]`: retention cleanup lives in `src/cleanup` so the MCP server
 * and the CLI share exactly one implementation.
 */
import { cleanup, cleanProject, type Cleaned } from "../cleanup/index.js";
import { recoverJobs } from "../jobs/index.js";
import { workspaceRoot } from "../workspace/index.js";
import { redact } from "../util/text.js";
import type { CliContext } from "./index.js";

export { cleanup, type Cleaned };

const USAGE = "usage: claude-local-driver clean [--all]   (--all: remove everything not in flight)";

export function clean(args: string[], ctx: CliContext): number {
  const out = (line: string): void => {
    ctx.stdout.write(`${redact(line)}\n`);
  };
  if (args.length > 1 || (args.length === 1 && args[0] !== "--all")) {
    out(`✗ ${USAGE}`);
    return 1;
  }
  let result: Cleaned;
  try {
    recoverJobs(workspaceRoot(ctx.cwd));
    result = cleanProject(ctx.cwd, args[0] === "--all");
  } catch (err) {
    out(`✗ ${(err as Error).message}`);
    return 1;
  }
  out(`✓ removed ${result.removed.length}, kept ${result.kept.length}`);
  for (const line of result.removed) out(`  removed ${line}`);
  for (const line of result.kept) out(`  kept ${line}`);
  return 0;
}
