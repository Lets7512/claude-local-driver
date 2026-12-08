/**
 * `claude-local-driver allow`: the developer's opt-in for this repository.
 *
 * Non-interactive, so the plugin's user-only `/claude-local-driver:allow` command
 * can wrap it. Modes: every model (no flag), zero-retention only, or an explicit
 * list. The consent names the provider logged in now; a later switch asks again.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { consentGate, writeConsent } from "../consent/index.js";
import { renderConsent } from "../report/index.js";
import { detectProvider, LOGIN_COMMAND, providerLabel, usableProviders } from "../providers/index.js";
import { modelName, routeModels } from "../routing/index.js";
import { gitResult, projectRoot } from "../workspace/index.js";
import { ensureDir } from "../util/atomic.js";
import { redact } from "../util/text.js";
const USAGE = "usage: claude-local-driver allow [--zdr-only | --models <provider/model,…>] [--dir <repo>]";
/** Parse the flags; `undefined` means a usage error. */
function parseAllowArgs(args) {
    let mode = { mode: "all" };
    let dir;
    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i];
        if (arg === "--zdr-only") {
            if (mode.mode !== "all")
                return undefined;
            mode = { mode: "zdr-only" };
        }
        else if (arg === "--models") {
            if (mode.mode !== "all")
                return undefined;
            const value = args[i + 1];
            if (value === undefined)
                return undefined;
            const models = value
                .split(",")
                .map((name) => name.trim())
                .filter((name) => name.length > 0);
            if (models.length === 0)
                return undefined;
            mode = { mode: "models", models };
            i += 1;
        }
        else if (arg === "--dir" || arg === "--root") {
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
    return { mode, ...(dir === undefined ? {} : { dir }) };
}
/**
 * Keep `.claude-local-driver/` out of `git status` through the repository-local
 * `.git/info/exclude`, never the tracked `.gitignore`. Already-ignored is a no-op.
 */
export function excludeStateDir(root) {
    const ignored = gitResult(root, ["check-ignore", "-q", ".claude-local-driver"]);
    if (ignored.ok)
        return false;
    const file = join(root, ".git", "info", "exclude");
    ensureDir(join(root, ".git", "info"));
    const current = existsSync(file) ? readFileSync(file, "utf8") : "";
    if (current.split(/\r?\n/).some((line) => line.trim() === ".claude-local-driver/"))
        return false;
    const prefix = current.length > 0 && !current.endsWith("\n") ? "\n" : "";
    appendFileSync(file, `${prefix}.claude-local-driver/\n`);
    return true;
}
/** The models the gate resolves to, one per line for the caller. */
export function gateLines(root, provider) {
    const gate = consentGate(root, provider);
    if (gate.kind === "route") {
        return [`  models: ${routeModels(gate.route).map(modelName).join(", ")}`];
    }
    if (gate.kind === "fail")
        return [`! ${gate.reason}`];
    return renderConsent(gate.record).split("\n");
}
export function allow(args, ctx) {
    const out = (line) => {
        ctx.stdout.write(`${redact(line)}\n`);
    };
    const parsed = parseAllowArgs(args);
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
        root = projectRoot(target);
    }
    catch (err) {
        // In some Claude Code sessions (opened in ~) cwd is not a repository yet; fall back cleanly.
        out(`✗ ${err.message}`);
        out("  hint: cd into your git repository, or pass the repository path: /claude-local-driver:allow <path>");
        return 1;
    }
    const consent = {
        ...parsed.mode,
        provider: provider.provider,
        approvedAt: new Date().toISOString(),
    };
    writeConsent(root, consent);
    const shown = parsed.mode.mode === "models" ? `${parsed.mode.models?.length ?? 0} model(s)` : `${parsed.mode.mode} models`;
    out(`✓ ${root}: code may go to ${providerLabel(provider.provider)} (${shown})`);
    // The same gate delegate runs, so what this prints is what jobs will run.
    for (const line of gateLines(root, provider.provider))
        out(line);
    if (excludeStateDir(root)) {
        out("✓ .claude-local-driver/ added to .git/info/exclude (local, never committed)");
    }
    if (usableProviders(ctx.env).length === 0) {
        out(`! no provider is usable any more; run ${LOGIN_COMMAND}`);
    }
    return 0;
}
//# sourceMappingURL=allow.js.map