/**
 * `claude-local-driver enable`: turn on forced delegation for this workspace so
 * every Read, Edit, Write, MultiEdit, apply_patch, and Bash file write is
 * redirected to the local model (`delegate` / `research`).
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { detectProvider, LOGIN_COMMAND, providerLabel } from "../providers/index.js";
import { redact } from "../util/text.js";
import { workspaceRoot } from "../workspace/index.js";
const USAGE = "usage: claude-local-driver enable [--dir <path> | <path>]";
function parseEnableArgs(args) {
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
export function enable(args, ctx) {
    const out = (line) => {
        ctx.stdout.write(`${redact(line)}\n`);
    };
    const parsed = parseEnableArgs(args);
    if (parsed === undefined) {
        out(`✗ ${USAGE}`);
        return 1;
    }
    const provider = detectProvider(ctx.env);
    if (provider === undefined) {
        out(`✗ no worker provider; run ${LOGIN_COMMAND} first`);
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
    const stateDir = join(root, ".claude-local-driver");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "hook.json"), `${JSON.stringify({ on: true, mode: "strict" })}\n`);
    out(`✓ ${root}: local-model mode enabled (${providerLabel(provider.provider)}); every read and write now routes through delegate/research`);
    return 0;
}
//# sourceMappingURL=enable.js.map