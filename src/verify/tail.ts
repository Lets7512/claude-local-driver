import type { VerifyRun } from "../domain.js";
import { normalisePath } from "../util/platform.js";
import { fitLine } from "../util/text.js";
import { STOPPED_MARKER } from "./run.js";

const ANSI_RE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g;

/** Lines that start a new distinct failure in the common reporters. */
const HEADER_RE =
  /^\s*(?:FAIL\b|FAILED\b|✗|✘|×|✖|●|--- FAIL:|not ok\b|Traceback \(most recent call last\)|panic:)/i;
const ERROR_HEADER_RE = /^\s*[\w.$]*(?:Error|Exception)(?:\s*\[[^\]]*\])?\s*:/;

const EXPECTED_RE =
  /^\s*(?:Expected|Received|Actual|expected|received|actual)\b|expected .+ to (?:be|equal|deeply|match|have)|^\s*E\s+(?:assert|AssertionError)|^\s*[+-]\s+\S/;
const FRAME_RE = /^\s+at\s+(?:.+?\s+\()?([^()\s]+):\d+(?::\d+)?\)?\s*$/;

const FAILURE_MARK =
  /(?:FAIL|fail(?:ed|ure)?|✗|✘|×|✖|error|Error|expected|received|assert|panic|Traceback|not ok|Cannot|ENOENT|command not found|is not recognized|cannot execute binary|dyld)/i;
const NOISE_RE =
  /^\s*(?:✓|✔|√|PASS\b|passing?\b|ok\s+\d|#\s*(?:pass|fail)|Tests?\s*:|Test Files\s*|Duration\s*|Start at\s*|Snapshots?\s*|Coverage\s*|RUNS?\s|Version\s*|Transform\s*|Collecting\b|collected\b|\d+\s+pass(?:ed|ing)?\b)/i;
const PROGRESS_ONLY_RE = /^\s*(?:[.·•…]+|[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]+)\s*$/;

const MAX_LINES = 25;
const MAX_LINE_CHARS = 200;
const MAX_FAILURES = 3;
const MAX_FAILURE_LINES = 5;

type FailureGroup = { key: string; headline: string; details: string[]; count: number; frame: boolean };

function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

/** Keep failure evidence and ordinary output; drop passes, progress and our own notes. */
function keepLine(line: string): boolean {
  const text = line.trim();
  if (text.length === 0 || text.startsWith("claude-local-driver:")) return false;
  if (FAILURE_MARK.test(text)) return true;
  if (PROGRESS_ONLY_RE.test(text)) return false;
  return !NOISE_RE.test(text);
}

/** The headline with numbers replaced, so repeated failures group together. */
function groupKey(line: string): string {
  return line.replace(/\d+/g, "#").replace(/\s+/g, " ").trim();
}

function isRepoFrame(file: string): boolean {
  return !/node_modules|node:internal/.test(file) && !file.startsWith("node:");
}

/** Add one useful evidence line to a group: expectation, then first repo frame, then a message. */
function addDetail(group: FailureGroup, line: string): void {
  if (group.details.length >= MAX_FAILURE_LINES - 1) return;
  const text = line.trim();
  if (text.length === 0 || group.details.includes(text)) return;

  const frame = FRAME_RE.exec(text);
  if (frame !== null) {
    if (!group.frame && isRepoFrame(frame[1] ?? "")) {
      group.frame = true;
      group.details.push(text);
    }
    return;
  }
  if (EXPECTED_RE.test(text)) {
    group.details.push(text);
    return;
  }
  if (/error|assert|panic|cannot|not found|ENOENT|unexpected/i.test(text) && !/^\s*at\s/.test(text)) {
    group.details.push(text);
  }
}

function collectFailures(lines: string[], header: RegExp): FailureGroup[] {
  const groups: FailureGroup[] = [];
  const byKey = new Map<string, FailureGroup>();
  let current: FailureGroup | undefined;

  for (const line of lines) {
    const text = line.trim();
    if (header.test(text)) {
      const key = groupKey(text);
      const seen = byKey.get(key);
      if (seen !== undefined) {
        seen.count += 1;
        current = seen;
      } else {
        const group: FailureGroup = { key, headline: text, details: [], count: 1, frame: false };
        groups.push(group);
        byKey.set(key, group);
        current = group;
      }
      continue;
    }
    if (current !== undefined) addDetail(current, line);
  }
  return groups;
}

/** Rewrite absolute `root` paths in the output to repo-relative ones. */
function relativise(text: string, root: string): string {
  const slashRoot = normalisePath(root).replace(/\/+$/, "");
  let out = text;
  for (const variant of new Set([slashRoot, root.replace(/\/+$/, "")])) {
    if (variant.length === 0) continue;
    out = out.split(`${variant}/`).join("");
    out = out.split(`${variant}\\`).join("");
    out = out.split(variant).join(".");
  }
  return out;
}

/**
 * Compress a failed run into a small reviewable tail: the command, then at most
 * three distinct failures with their best evidence, or the last output lines.
 */
export function errorTail(run: VerifyRun, root: string): string[] {
  const text = relativise(stripAnsi(run.output), root);
  const lines = text.replace(/\r\n?/g, "\n").split("\n").filter(keepLine);

  let groups = collectFailures(lines, HEADER_RE);
  if (groups.length === 0) groups = collectFailures(lines, ERROR_HEADER_RE);

  const body: string[] = [];
  if (groups.length > 0) {
    for (const group of groups.slice(0, MAX_FAILURES)) {
      body.push(group.count > 1 ? `${group.headline} ×${group.count}` : group.headline);
      body.push(...group.details);
    }
  } else {
    body.push(...lines.slice(-(MAX_LINES - 1)));
  }

  const tail = [`\`${run.cmd}\``, ...body]
    .slice(0, MAX_LINES)
    .map((line) => fitLine(line, MAX_LINE_CHARS));
  return tail;
}

const MISSING_BINARY_RE =
  /\b(node|npx|python3?|pytest|go|cargo)\b[^\n]{0,120}?(?:command not found|not found|No such file or directory)/i;
const MISSING_ENV_RE =
  /env:\s+['"]?(node|npx|python3?|pytest|go|cargo)['"]?:\s+No such file or directory/i;

/**
 * Whether a failed run failed because the environment cannot run the check at
 * all, rather than because the check found a problem. Deliberately quiet for
 * runs this process stopped and for passing runs.
 */
export function envFailure(run: VerifyRun): string | undefined {
  if (run.ok) return undefined;
  if (run.output.includes(STOPPED_MARKER)) return undefined;
  if (run.signal !== null) return `killed by signal ${run.signal}`;
  if (run.code === 127) return "command not found (exit 127)";
  if (run.code === 134) return "command aborted (exit 134)";

  const text = stripAnsi(run.output);
  const missing = MISSING_BINARY_RE.exec(text) ?? MISSING_ENV_RE.exec(text);
  if (missing !== null) return `missing ${missing[1] ?? "runtime"}`;
  if (/cannot execute binary/i.test(text)) return "cannot execute binary";
  if (/command not found/i.test(text)) return "command not found";
  if (/is not recognized as an internal or external command/i.test(text)) {
    return "command not recognized by the shell";
  }
  if (/dyld(?:\s*\[[^\]]*\])?:|Library not loaded|image not found/i.test(text)) {
    return "dynamic loader failure (dyld)";
  }
  return undefined;
}

/** Whether two tails describe the same failure once timings and counts are erased. */
export function sameFailure(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((line, index) => line.replace(/\d+/g, "#").trimEnd() === (b[index] ?? "").replace(/\d+/g, "#").trimEnd());
}
