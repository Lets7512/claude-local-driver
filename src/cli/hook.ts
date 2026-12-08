/**
 * `claude-local-driver hook`: the optional edit guard and the tool-result watcher.
 *
 * `hook on|off` toggles the guard for this repository (`.claude-local-driver/hook.json`,
 * shipped off). `hook guard` is the PreToolUse hook: it denies edits over `guard_lines`,
 * a third edit to one file in a user turn, and Bash commands that write files, pointing
 * at the delegate tool instead. `.plan/` is exempt, `CLD_ALLOW_EDITS=1` bypasses the
 * guard, and any error — a malformed hook input included — allows the call.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { isPlainObject, loadConfig } from "../config/index.js";
import { readJsonFile, writeJsonAtomic } from "../util/atomic.js";
import { redact } from "../util/text.js";
import { workspaceRoot } from "../workspace/index.js";
import type { CliContext } from "./index.js";

const USAGE = "usage: claude-local-driver hook [on | off]";
const STATE = ".claude-local-driver";
const EDIT_TOOLS: Record<string, true> = {
  Read: true,
  Edit: true,
  Write: true,
  MultiEdit: true,
  apply_patch: true,
  Bash: true,
};
/** Bash forms that write a file: redirects and heredocs, tee, and cp/mv targets. */
const BASH_WRITES = [
  /(?:^|[^<>])>{1,2}\s*(?!&)["']?(?<path>[^\s"'|;&]+)/g,
  /\btee\s+(?:-a\s+)?["']?(?<path>[^\s"'|;&]+)/g,
  /\b(?:cp|mv)\s+(?:-\S+\s+)*\S+\s+["']?(?<path>[^\s"'|;&]+)/g,
];
const BASH_INPLACE = /\b(?:sed|perl)\s+(?:-[a-zA-Z]*i|--in-place)\b/;
const BASH_CODE_WRITES = /\b(?:python3?|node)\s+-[ce]\b[\s\S]*(?:open\([^)]*["'][wa]|writeFile|writeFileSync|\.write_text)/;
const REDIRECT =
  "write a plan step and use the claude-local-driver MCP server's delegate tool (mcp__claude_local_driver__delegate) instead.";

/** Result words that mean the worker did not finish the step. */
const NOT_DONE = /^(?:FAIL|PARTIAL|TIMEOUT) j\w+ /;
const OK_PASSED = /^OK j\w+ step=\S+ .*\btests=pass\b/m;
const PERMISSION_BLOCK = /^BLOCKED (\S+) step=\S+ permission\b/m;
const CLEARED = /^OK j\w+ (?:applied|discarded)\b/m;

/** The one-line context the SessionStart hook adds. */
export const SESSION_CONTEXT =
  "claude-local-driver is connected: send every code change to its delegate tool (task: \"<what to change, which files, how to check>\"); its server instructions carry the rules.";

const CODEX_CONTEXT =
  "claude-local-driver is connected. Every code change goes to the delegate tool: task \"<what to change, which files, how to check>\". The server verifies the change in an isolated worktree before landing it.";

type HookInput = {
  session_id?: string;
  prompt_id?: string;
  agent_id?: string;
  cwd?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_response?: unknown;
};

function parseInput(raw: string): HookInput | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    return isPlainObject(value) ? (value as HookInput) : undefined;
  } catch {
    return undefined;
  }
}

/** The guard's flag file: its presence turns the guard on for the repository. */
function flag(root: string): string {
  return join(root, `${STATE}/hook.json`);
}

function hookStateFile(root: string, session: string): string {
  return join(root, STATE, "hook", `${session.replace(/[^\w-]/g, "_")}.json`);
}

type Turn = { prompt: string; edits: Record<string, number> };

function turnState(input: HookInput, root: string): { turn: Turn; file: string } | undefined {
  if (typeof input.prompt_id !== "string" || typeof input.session_id !== "string") return undefined;
  const file = hookStateFile(root, input.session_id);
  const saved = readJsonFile<unknown>(file);
  const edits: Record<string, number> = {};
  if (isPlainObject(saved) && saved.prompt === input.prompt_id && isPlainObject(saved.edits)) {
    for (const [path, count] of Object.entries(saved.edits)) {
      if (typeof count === "number") edits[path] = count;
    }
  }
  return { turn: { prompt: input.prompt_id, edits }, file };
}

function saveTurn(file: string, turn: Turn): void {
  mkdirSync(join(file, ".."), { recursive: true });
  writeJsonAtomic(file, turn);
}

/** The size rule, then the third-edit rule; a passing edit increments the file's count. */
function editRules(
  edits: Record<string, number> | undefined,
  name: string,
  file: string,
  lines: number,
  limit: number,
): string | undefined {
  if (lines > limit) return `Large edit (${lines} changed lines, over ${limit}): ${REDIRECT}`;
  if (edits === undefined) return undefined;
  if ((edits[file] ?? 0) >= 2) return `3rd edit to ${name} this turn: ${REDIRECT}`;
  edits[file] = (edits[file] ?? 0) + 1;
  return undefined;
}

function lineDiff(before: string, after: string): number {
  const a = before.split("\n");
  const b = after.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1;
  return Math.max(a.length - start - end, b.length - start - end);
}

function changedLines(name: string, tool: Record<string, unknown>, file: string): number {
  const text = (value: unknown): string => (typeof value === "string" ? value : "");
  if (name === "Edit") return lineDiff(text(tool.old_string), text(tool.new_string));
  if (name === "MultiEdit") {
    const edits = Array.isArray(tool.edits) ? tool.edits : [];
    return edits.reduce((total: number, edit: unknown) => {
      const item = isPlainObject(edit) ? edit : {};
      return total + lineDiff(text(item.old_string), text(item.new_string));
    }, 0);
  }
  let before = "";
  try {
    before = readFileSync(file, "utf8");
  } catch {
    before = "";
  }
  return lineDiff(before, text(tool.content));
}

/** Plans live in `.plan/` and are how Claude delegates, so the guard never blocks them. */
function isPlan(root: string, file: string): boolean {
  return file.startsWith(join(root, ".plan") + sep);
}

function fileCheck(input: HookInput, root: string, tool: Record<string, unknown>): string | undefined {
  const name = input.tool_name ?? "";
  const path = typeof tool.file_path === "string" ? tool.file_path : typeof tool.notebook_path === "string" ? tool.notebook_path : undefined;
  if (path === undefined) return undefined;
  const cwd = typeof input.cwd === "string" ? input.cwd : root;
  const file = resolve(cwd, path);
  if (isPlan(root, file)) return undefined;
  const limit = loadConfig(root).guard_lines;
  const lines = changedLines(name, tool, file);
  const state = turnState(input, root);
  const reason = editRules(state?.turn.edits, path, file, lines, limit);
  if (reason !== undefined) return reason;
  if (state !== undefined) saveTurn(state.file, state.turn);
  return undefined;
}

const PATCH_FILE = /^\*\*\* (?:Update|Add|Delete) File: (.+)$/;

/** A Codex patch split into one entry per file, with the lines its hunks add and remove. */
export function patchEdits(patch: string): { path: string; lines: number }[] {
  const edits: { path: string; lines: number }[] = [];
  let current: { path: string; lines: number } | undefined;
  for (const line of patch.split("\n")) {
    const file = PATCH_FILE.exec(line);
    if (file?.[1] !== undefined) {
      current = { path: file[1].trim(), lines: 0 };
      edits.push(current);
    } else if (line.startsWith("*** ") && !line.startsWith("*** Move to:")) {
      current = undefined;
    } else if (current !== undefined && (line.startsWith("+") || line.startsWith("-"))) {
      current.lines += 1;
    }
  }
  return edits;
}

function patchCheck(input: HookInput, root: string, patch: string): string | undefined {
  const edits = patchEdits(patch);
  if (edits.length === 0) return undefined;
  const cwd = typeof input.cwd === "string" ? input.cwd : root;
  const limit = loadConfig(root).guard_lines;
  const state = turnState(input, root);
  // A denied patch is never applied, so none of its files count until every one passes.
  const counts = state === undefined ? undefined : { ...state.turn.edits };
  for (const edit of edits) {
    const file = resolve(cwd, edit.path);
    if (isPlan(root, file)) continue;
    const reason = editRules(counts, edit.path, file, edit.lines, limit);
    if (reason !== undefined) return reason;
  }
  if (state !== undefined && counts !== undefined) {
    state.turn.edits = counts;
    saveTurn(state.file, state.turn);
  }
  return undefined;
}

function bashCheck(input: HookInput, root: string, command: string): string | undefined {
  const cwd = typeof input.cwd === "string" ? input.cwd : root;
  const targets: string[] = [];
  for (const pattern of BASH_WRITES) {
    for (const match of command.matchAll(pattern)) {
      const path = match.groups?.path;
      if (path !== undefined) targets.push(path);
    }
  }
  const inRepo = (path: string): boolean => {
    const abs = resolve(cwd, path);
    return abs.startsWith(root + sep) && !isPlan(root, abs);
  };
  const written = targets.filter((path) => path !== "/dev/null" && inRepo(path));
  if (written.length > 0) return `Bash writing ${written[0]}: ${REDIRECT}`;
  if (BASH_INPLACE.test(command)) return `Bash in-place edit (sed/perl -i): ${REDIRECT}`;
  if (BASH_CODE_WRITES.test(command)) return `Bash running code that writes files: ${REDIRECT}`;
  return undefined;
}

/**
 * The PreToolUse decision: the JSON to print on stdout, or undefined to allow the
 * call. A malformed input, a missing repository or a broken config allows: a guard
 * must never block editing because it failed.
 */
export function guard(raw: string, ctx: CliContext): string | undefined {
  try {
    if (ctx.env.CLD_ALLOW_EDITS === "1") return undefined;
    const input = parseInput(raw);
    if (input === undefined) return undefined;
    const tool = input.tool_name ?? "";
    if (EDIT_TOOLS[tool] !== true) return undefined;
    const cwd = typeof input.cwd === "string" ? input.cwd : ctx.cwd;
    const root = workspaceRoot(cwd);
    if (!existsSync(flag(root))) return undefined;
    const body = isPlainObject(input.tool_input) ? input.tool_input : {};
    const reason =
      tool === "Read"
        ? "Local-model mode is enabled: use mcp__claude-local-driver__research instead of Read."
        : tool === "Bash"
        ? typeof body.command === "string"
          ? bashCheck(input, root, body.command)
          : undefined
        : tool === "apply_patch"
          ? typeof body.command === "string"
            ? patchCheck(input, root, body.command)
            : undefined
          : fileCheck(input, root, body);
    if (reason === undefined) return undefined;
    return JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    });
  } catch {
    return undefined;
  }
}

/** The text of a tool response: a string, MCP content blocks, or an object holding them. */
function responseText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(responseText).join("\n");
  if (isPlainObject(value)) {
    if (typeof value.text === "string") return value.text;
    return responseText(value.content ?? "");
  }
  return "";
}

type PromptState = { prompt: string; notDone?: boolean; okPassed?: boolean; permission?: string };

/**
 * The PostToolUse watcher: records what this prompt's job result means in the
 * session's state file. Never blocks and never throws.
 */
export function result(raw: string, ctx: CliContext): void {
  try {
    const input = parseInput(raw);
    if (input === undefined || typeof input.session_id !== "string" || typeof input.prompt_id !== "string") return;
    const text = responseText(input.tool_response);
    const notDone = text
      .split("\n")
      .some((line) => NOT_DONE.test(line) && !(line.startsWith("FAIL ") && /\bcheck=env\b/.test(line)));
    const okPassed = OK_PASSED.test(text);
    const cleared = CLEARED.test(text);
    const permission = PERMISSION_BLOCK.exec(text)?.[1];
    if (!notDone && !okPassed && !cleared && permission === undefined) return;
    const cwd = typeof input.cwd === "string" ? input.cwd : ctx.cwd;
    const root = workspaceRoot(cwd);
    const dir = join(root, STATE, "hook");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${input.session_id.replace(/[^\w-]/g, "_")}.takeover.json`);
    const saved = readJsonFile<unknown>(file);
    let state: PromptState = { prompt: input.prompt_id };
    if (isPlainObject(saved) && saved.prompt === input.prompt_id) state = saved as PromptState;
    if (notDone) state.notDone = true;
    if (okPassed) state.okPassed = true;
    if (permission !== undefined) state.permission = permission;
    if (cleared) delete state.notDone;
    writeFileSync(file, JSON.stringify(state));
    writeFileSync(join(dir, "takeover"), "");
  } catch {
    // Never block a tool call.
  }
}

/** The SessionStart context JSON for Claude or Codex. */
export function sessionContext(host: "claude" | "codex"): string {
  return `${JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: host === "codex" ? CODEX_CONTEXT : SESSION_CONTEXT,
    },
  })}\n`;
}

function readStdin(): string {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

export function hook(args: string[], ctx: CliContext): number {
  const out = (line: string): void => {
    ctx.stdout.write(`${redact(line)}\n`);
  };
  if (args.length === 1 && args[0] === "guard") {
    const decision = guard(readStdin(), ctx);
    if (decision !== undefined) ctx.stdout.write(`${decision}\n`);
    return 0;
  }
  if (args.length === 1 && args[0] === "result") {
    result(readStdin(), ctx);
    return 0;
  }
  if (args.length === 1 && args[0] === "context") {
    ctx.stdout.write(sessionContext("claude"));
    return 0;
  }
  if (args.length === 2 && args[0] === "context" && args[1] === "codex") {
    ctx.stdout.write(sessionContext("codex"));
    return 0;
  }

  const action = args[0];
  if (args.length > 1 || (action !== undefined && action !== "on" && action !== "off")) {
    out(`✗ ${USAGE}`);
    return 1;
  }
  const root = workspaceRoot(ctx.cwd);
  const file = flag(root);
  if (action === "on") {
    mkdirSync(join(root, STATE), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ on: true })}\n`);
  } else if (action === "off") {
    rmSync(file, { force: true });
  }
  let limit: number | string;
  try {
    limit = loadConfig(root).guard_lines;
  } catch (err) {
    limit = `? (${(err as Error).message})`;
  }
  out(
    existsSync(file)
      ? `✓ edit guard on for ${root}: an edit over ${limit} changed lines, a 3rd edit to one file in a turn, or a Bash command writing a file is denied with a pointer to delegate (.plan/ is exempt). CLD_ALLOW_EDITS=1 bypasses it.`
      : `✓ edit guard off for ${root}: Claude's edits are not limited.`,
  );
  return 0;
}

