/**
 * `claude-local-driver provider`: list the providers already set up, or switch the
 * worker to one of them by writing the user config's `provider` key. After a switch,
 * the repository's gate is re-checked and printed, because consent always names one
 * provider.
 */
import { PROVIDERS, detectProvider, providerLabel, usableProviders } from "../providers/index.js";
import { LOGIN_COMMAND } from "../providers/index.js";
import { redact } from "../util/text.js";
import { workspaceRoot } from "../workspace/index.js";
import { gateLines } from "./allow.js";
import { setUserConfigKey } from "./model.js";
const USAGE = "usage: claude-local-driver provider [<provider id>]";
/** Match an id or a label, case-insensitively. */
function findProvider(value) {
    const wanted = value.trim().toLowerCase();
    return PROVIDERS.find((entry) => entry.id === wanted || entry.label.toLowerCase() === wanted)?.id;
}
export async function provider(args, ctx) {
    const out = (line = "") => {
        ctx.stdout.write(`${redact(line)}\n`);
    };
    const usable = usableProviders(ctx.env);
    const current = detectProvider(ctx.env)?.provider;
    if (args.length === 0 || (args.length === 1 && args[0] === "--list")) {
        if (usable.length === 0) {
            out(`✗ no provider set up; run ${LOGIN_COMMAND}`);
            return 1;
        }
        out("Providers set up:");
        for (const id of usable)
            out(`  ${id}  ${providerLabel(id)}${id === current ? "  (in use)" : ""}`);
        const missing = PROVIDERS.filter((entry) => !usable.includes(entry.id)).map((entry) => entry.label);
        if (missing.length > 0)
            out(`Not set up: ${missing.join(", ")}. Add one with ${LOGIN_COMMAND}`);
        return 0;
    }
    if (args.length !== 1) {
        out(`✗ ${USAGE}`);
        return 1;
    }
    const wanted = args[0] ?? "";
    const target = findProvider(wanted);
    if (target === undefined) {
        out(`✗ "${wanted}" is not a provider; use one of ${PROVIDERS.map((entry) => entry.id).join(", ")}`);
        return 1;
    }
    if (!usable.includes(target)) {
        out(`✗ ${providerLabel(target)} is not set up yet; run ${LOGIN_COMMAND} and pick it (the key is typed there)`);
        return 1;
    }
    if (target === current) {
        out(`✓ already using ${providerLabel(target)}`);
        return 0;
    }
    setUserConfigKey(ctx.env, "provider", target);
    out(`✓ switched the worker from ${current === undefined ? "nothing" : providerLabel(current)} to ${providerLabel(target)}`);
    // Consent names a provider, so a switch is only half the story: show what the gate says now.
    let root;
    try {
        root = workspaceRoot(ctx.cwd);
    }
    catch {
        root = undefined;
    }
    if (root !== undefined) {
        for (const line of gateLines(root, target))
            out(line);
    }
    out(`✓ now using ${providerLabel(target)}; the next job runs on it`);
    return 0;
}
//# sourceMappingURL=provider.js.map