import { pathWithin } from "../util/paths.js";
/** Whether `path` is `root` itself or somewhere below it. */
export function inside(root, path) {
    return pathWithin(root, path);
}
//# sourceMappingURL=guards.js.map