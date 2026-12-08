/**
 * `claude-local-driver disable`: revert this workspace back to normal mode by
 * revoking consent (`.claude-local-driver/consent.json`) and turning off the
 * edit guard (`.claude-local-driver/hook.json`).
 */
import { existsSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { consentPath } from "../consent/index.js";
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
    const consentFile = consentPath(root);
    const hookFile = join(root, ".claude-local-driver", "hook.json");
    const hadConsent = existsSync(consentFile);
    const hadHook = existsSync(hookFile);
    rmSync(consentFile, { force: true });
    rmSync(hookFile, { force: true });
    if (!hadConsent && !hadHook) {
        out(`✓ ${root}: already in normal mode (no consent or edit guard active)`);
        return 0;
    }
    const removed = [
        ...(hadConsent ? ["consent revoked"] : []),
        ...(hadHook ? ["edit guard off"] : []),
    ];
    out(`✓ ${root}: reverted to normal mode (${removed.join(", ")})`);
    return 0;
}
//# sourceMappingURL=disable.js.map