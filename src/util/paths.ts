import {
  lstatSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

/**
 * Whether `candidate` resolves to `root` itself or somewhere below it.
 * `/a/bc` is not within `/a/b`; a literal `.` resolves to the root and counts.
 */
export function pathWithin(root: string, candidate: string): boolean {
  const base = resolve(root);
  const target = resolve(candidate);
  const rel = relative(base, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) && !isAbsolute(rel));
}

/** `abs` relative to `root`, always with forward slashes. */
export function relativePosix(root: string, abs: string): string {
  const rel = relative(resolve(root), resolve(abs)).replace(/\\/g, "/");
  return rel.length === 0 ? "." : rel;
}

export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** A directory that is not itself a symlink. */
export function isRealDirectory(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Link `path` to directory `target` (junction on Windows). */
export function symlinkDir(target: string, path: string): void {
  symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
}

/**
 * Remove a symlink without ever touching what it points at. A non-symlink is
 * left alone.
 */
export function removeLink(path: string): void {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    return;
  }
  if (!stat.isSymbolicLink()) return;
  try {
    rmSync(path, { force: true });
  } catch {
    unlinkSync(path);
  }
}

/** Remove a directory tree, retrying transient EBUSY/EPERM on Windows. */
export function removeDir(path: string): void {
  rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
