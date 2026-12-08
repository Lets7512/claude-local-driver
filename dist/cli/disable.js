/**
 * `claude-local-driver disable`: revert this workspace back to normal mode by
 * turning off the local-model guard (`.claude-local-driver/hook.json`).
 */
import { existsSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { redact } from "../util/text.js";
import { workspaceRoot } from "../workspace/index.js";
const USAGE = "usage: claude-local-driver disable [--dir <path> | <path>]";
function parseDisableArgs(args) {
    let dir;
    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i];
        if (arg === "--dir" || arg === "--root") {
            const value = args[i + 1];
            if (value === undefined || !value.trim())
                return undefined;
            dir = value.trim();
            i += 1;
        }
        else if (arg !== undefined && !arg.startsWith("-") && dir === undefined) {
            dir = arg;
        }
        else {
            return undefined;
        }
    }
    return dir === undefined ? {} : { dir };
}
export function disable(args, ctx) {
    const out = (line) => {
        ctx.stdout.write(`${redact(line)}\n`);
    };
    const parsed = parseDisableArgs(args);
    if (parsed === undefined) {
        out(`✗ ${USAGE}`);
        return 1;
    }
    const target = parsed.dir ?? ctx.cwd;
    let root;
    try {
        root = workspaceRoot(target);
    }
    catch {
        root = resolve(target);
        if (!existsSync(root)) {
            out(`✗ directory does not exist: ${root}`);
            return 1;
        }
    }
    const hookFile = join(root, ".claude-local-driver", "hook.json");
    const hadHook = existsSync(hookFile);
    rmSync(hookFile, { force: true });
    if (!hadHook) {
        out(`✓ ${root}: already in normal mode`);
        return 0;
    }
    out(`✓ ${root}: reverted to normal mode (local-model guard off)`);
    return 0;
}
//# sourceMappingURL=disable.js.map