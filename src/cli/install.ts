/**
 * Registering the MCP server with Claude Code (`claude mcp add`).
 *
 * The Claude Code CLI is optional: when it is absent, this prints the exact manual
 * commands and never throws, because setup already succeeded without it.
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { which } from "../util/platform.js";
import { redact } from "../util/text.js";
import type { CliContext } from "./index.js";

const SERVER = "claude-local-driver";

type CliRun = { status: number | null; stdout: string; stderr: string };

/** Run a CLI, capturing its output; an absent binary or a spawn error is a status of null. */
function runCli(
  command: string,
  args: string[],
  ctx: CliContext,
): CliRun | undefined {
  const result = spawnSync(command, args, {
    cwd: ctx.cwd,
    env: ctx.env,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error !== undefined) return undefined;
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

/**
 * The bundled MCP entry point next to this module. In a source checkout it is the
 * repository's `dist/mcp.mjs`; in the bundled `dist/cli.mjs` it is its sibling.
 */
function mcpEntry(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, "mcp.mjs"),
    join(here, "..", "dist", "mcp.mjs"),
    join(here, "..", "..", "dist", "mcp.mjs"),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0] ?? "dist/mcp.mjs";
}

/** The command a user can run by hand when the Claude Code CLI is absent or fails. */
function manualCommand(entry = mcpEntry()): string {
  return `claude mcp add ${SERVER} --scope user -- node ${JSON.stringify(entry)}`;
}

export function install(ctx: CliContext): number {
  const out = (line: string): void => {
    ctx.stdout.write(`${redact(line)}\n`);
  };
  const claude = which("claude", process.platform, ctx.env);
  if (claude === undefined) {
    out("! Claude Code CLI not found; register the MCP server yourself once it is installed:");
    out(`  ${manualCommand()}`);
    return 1;
  }
  const already = runCli(claude, ["mcp", "get", SERVER], ctx);
  if (already !== undefined && already.status === 0) {
    out(`✓ Claude Code already has the ${SERVER} MCP server`);
    return 0;
  }
  const entry = mcpEntry();
  const added = runCli(claude, ["mcp", "add", SERVER, "--scope", "user", "--", "node", entry], ctx);
  if (added === undefined || added.status !== 0) {
    const detail = (added?.stderr ?? added?.stdout ?? "").trim().split("\n")[0] ?? "";
    out(`✗ claude mcp add failed${detail.length > 0 ? ` (${detail})` : ""}. Run:`);
    out(`  ${manualCommand(entry)}`);
    return 1;
  }
  out(`✓ added the ${SERVER} MCP server to Claude Code (user scope)`);
  return 0;
}
