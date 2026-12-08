/**
 * The CLI entry: routing for every human command, and the MCP server for the host.
 *
 * `main` takes its streams, environment and working directory as arguments so the
 * non-interactive commands can be driven from tests without touching the real HOME,
 * the real terminal, or the project repository.
 */

import { enable } from "./enable.js";
import { clean } from "./clean.js";
import { disable } from "./disable.js";
import { hook } from "./hook.js";
import { locallm } from "./locallm.js";
import { login } from "./login.js";
import { model } from "./model.js";
import { provider } from "./provider.js";
import { status } from "./status.js";
import { follow, watch } from "./watch.js";
import { workspaceRoot } from "../workspace/index.js";

/** Anything that accepts text; `process.stdout` and a test buffer both fit. */
export type CliSink = { write(chunk: string): unknown };

/** One command's view of the world. */
export type CliContext = {
  env: NodeJS.ProcessEnv;
  cwd: string;
  stdout: CliSink;
  stderr: CliSink;
  stdin: NodeJS.ReadStream;
  /** Whether the input is a terminal; interactive wizards require it. */
  isTTY: boolean;
};

export type CliOptions = Partial<CliContext>;

/** Build a context, defaulting to the process's own streams and location. */
export function cliContext(options: CliOptions = {}): CliContext {
  return {
    env: options.env ?? process.env,
    cwd: options.cwd ?? process.cwd(),
    stdout: options.stdout ?? process.stdout,
    stderr: options.stderr ?? process.stderr,
    stdin: options.stdin ?? process.stdin,
    isTTY: options.isTTY ?? Boolean(process.stdin.isTTY),
  };
}

/**
 * Route one invocation. `login` (or no arguments in a terminal) sets up a provider;
 * every other named command is non-interactive; anything else — including no
 * arguments with a piped stdin — is the MCP server the host spawned.
 */
export async function main(argv: string[] = process.argv.slice(2), options: CliOptions = {}): Promise<number> {
  const ctx = cliContext(options);
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case undefined:
        if (ctx.isTTY) return await login([], ctx, { setup: true });
        return await serve();
      case "login":
        return await login(rest, ctx);
      case "locallm":
        return await locallm(rest, ctx);
      case "enable":
        return enable(rest, ctx);
      case "disable":
        return disable(rest, ctx);
      case "model":
        return await model(rest, ctx);
      case "provider":
        return await provider(rest, ctx);
      case "clean":
        return clean(rest, ctx);
      case "status":
        return status(rest, ctx);
      case "watch": {
        const ids = rest.filter((arg) => !arg.startsWith("-"));
        const root = workspaceRoot(ctx.cwd);
        if (ids.length > 0) return await follow(root, ids, ctx.stdout);
        return await watch(root, ctx.stdout);
      }
      case "hook":
        return await hook(rest, ctx);
      case "codex":
        return await serve("codex");
      default:
        return await serve();
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    ctx.stderr.write(`claude-local-driver: ${message}\n`);
    return 1;
  }
}

/**
 * Start the MCP server. The import stays lazy on purpose: `status`, `allow` and the
 * guard hooks must not load the SDK or start a server, and the MCP entry is the one
 * module a CLI-only install can be missing.
 */
async function serve(host?: string): Promise<number> {
  const module: { serve?: (host?: "claude" | "codex") => Promise<unknown> } = await import("../mcp/index.js");
  if (typeof module.serve !== "function") {
    throw new Error("the MCP server is not installed; run login first");
  }
  await module.serve(host === "codex" ? "codex" : undefined);
  return 0;
}
