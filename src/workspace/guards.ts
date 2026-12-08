import { pathWithin } from "../util/paths.js";

/** Whether `path` is `root` itself or somewhere below it. */
export function inside(root: string, path: string): boolean {
  return pathWithin(root, path);
}
