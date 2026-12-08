/**
 * Research citations: find `path:line(-line)` candidates in worker prose, keep
 * the ones that point at a real file inside the repository and the requested
 * scope, and resolve the user's `paths` into that scope.
 *
 * Pure filesystem/git reads; no process state beyond git.
 */

import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { ReviewRange } from "../domain.js";
import { git } from "../workspace/index.js";

export type RefToken = { path: string; start: number; end: number };

export type ScopeResolution =
  | { scope: string[]; resolved: string[] }
  | { fail: string };

/**
 * A `path:line` or `path:line-end` run, with a Windows drive prefix allowed.
 * The path must look like a path (contain a dot or a separator), so clock
 * times such as `10:30` are not mistaken for citations.
 */
const REF_RE = /(?:[A-Za-z]:[\\/])?[^\s,;(){}<>"'`]+?:\d+(?:-\d+)?/g;
const DRIVE_RE = /^[A-Za-z]:[\\/]/;

function lineCount(path: string): number {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return 0;
  }
  if (text.length === 0) return 0;
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  return lines.at(-1) === "" ? lines.length - 1 : lines.length;
}

/** Every `path:line(-line)` candidate in `text`, in order; validation is `collectRefs`' job. */
export function refTokens(text: string): RefToken[] {
  const tokens: RefToken[] = [];
  for (const match of text.matchAll(REF_RE)) {
    const raw = match[0];
    const parts = /^(.*):(\d+)(?:-(\d+))?$/s.exec(raw);
    if (parts === null) continue;
    const path = (parts[1] ?? "").trim();
    const start = Number(parts[2]);
    const end = parts[3] === undefined ? start : Number(parts[3]);
    if (path.length === 0 || !Number.isInteger(start) || !Number.isInteger(end)) continue;
    if (!/[./\\]/.test(path)) continue; // a number, a word, or a clock time
    if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(path) || path.startsWith("//")) continue; // a URL
    tokens.push({ path, start, end });
  }
  return tokens;
}

/** Repository-relative, forward-slash form of a candidate path, or undefined when it escapes. */
function relativePath(base: string, raw: string): string | undefined {
  const path = raw.replace(/\\/g, "/").replace(/^\.\/+/, "");
  if (path.length === 0 || path === ".") return undefined;
  const abs =
    isAbsolute(path) || /^[A-Za-z]:\//.test(path) ? resolve(path) : resolve(base, path);
  const rel = relative(base, abs);
  if (rel === "" || rel === ".." || rel.startsWith(`..${"/"}`) || isAbsolute(rel)) return undefined;
  return rel.replace(/\\/g, "/");
}

function inScope(rel: string, scope: readonly string[]): boolean {
  if (scope.length === 0 || scope.includes(".")) return true;
  return scope.some((entry) => {
    const clean = entry.replace(/\/+$/, "");
    return clean === "" || rel === clean || rel.startsWith(`${clean}/`);
  });
}

/**
 * Validated citations, at most `max`: the file exists in the main checkout,
 * lies inside the repository and the requested scope, and has the cited lines.
 * Kept in the order the worker named them.
 */
export function collectRefs(
  text: string,
  root: string,
  scope: readonly string[],
  max = 5,
): ReviewRange[] {
  const base = resolve(root);
  const seen = new Set<string>();
  const kept: ReviewRange[] = [];
  for (const token of refTokens(text)) {
    if (kept.length >= max) break;
    const rel = relativePath(base, token.path);
    if (rel === undefined || !inScope(rel, scope)) continue;
    const abs = join(base, rel);
    const lines = lineCount(abs);
    if (lines === 0) continue;
    if (token.start < 1 || token.end < token.start || token.end > lines) continue;
    const key = `${rel}:${token.start}-${token.end}`;
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push({ path: rel, start: token.start, end: token.end });
  }
  return kept;
}

function trackedFiles(base: string): string[] {
  try {
    const listed = git(base, ["ls-files"]);
    return listed
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  } catch {
    return [];
  }
}

function resolveOne(base: string, raw: string): { scope: string; resolved: string } | { fail: string } {
  const normal = raw.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
  if (isAbsolute(raw) || normal.startsWith("/") || DRIVE_RE.test(normal)) {
    return { fail: `${raw} is an absolute path; pass a path relative to the repository` };
  }
  if (normal === "" || normal === ".") return { scope: ".", resolved: base };
  if (normal === ".." || normal.startsWith("../") || normal.split("/").includes("..")) {
    return { fail: `${raw} is outside the repository` };
  }
  const abs = resolve(base, normal);
  const rel = relative(base, abs).replace(/\\/g, "/");
  if (rel === ".." || rel.startsWith("../") || isAbsolute(rel)) {
    return { fail: `${raw} is outside the repository` };
  }
  if (existsSync(abs)) return { scope: normal, resolved: abs };

  const baseName = normal.split("/").at(-1) ?? normal;
  const matches = trackedFiles(base).filter((file) => file.split("/").at(-1) === baseName);
  if (matches.length === 1) {
    const match = matches[0] as string;
    return { scope: match, resolved: join(base, match) };
  }
  if (matches.length > 1) {
    const shown = matches.slice(0, 5).join(", ");
    return {
      fail: `${raw} is ambiguous; did you mean: ${shown}${matches.length > 5 ? ", …" : ""}`,
    };
  }
  return { fail: `${raw} does not exist and no tracked file is named ${baseName}` };
}

/**
 * The user's `paths` as a validated scope. Each entry must be repository
 * relative; an existing entry becomes its relative path (`.` is the whole
 * repo), a missing one is looked up by basename among tracked files, and an
 * ambiguous or missing name is a precise failure.
 */
export function resolveScope(root: string, paths?: readonly string[]): ScopeResolution {
  const base = resolve(root);
  const wanted = (paths ?? []).map((path) => path.trim()).filter((path) => path.length > 0);
  if (wanted.length === 0) return { scope: ["."], resolved: [base] };

  const scope: string[] = [];
  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const raw of wanted) {
    const one = resolveOne(base, raw);
    if ("fail" in one) return one;
    if (!seen.has(one.scope)) {
      seen.add(one.scope);
      scope.push(one.scope);
    }
    if (!resolved.includes(one.resolved)) resolved.push(one.resolved);
  }
  return { scope, resolved };
}
