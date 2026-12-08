import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
/**
 * The spend ledger: Go's usage windows are per account, so every repository's jobs draw on the
 * same caps. One JSON line per model per job: `{at, model, costUsd}`.
 */
/** Go's monthly caps per model in USD; models without a known cap are not tracked against one. */
export const GO_CAPS = {
    "opencode-go/deepseek-v4.1-flash": 80,
    "opencode-go/deepseek-v4-pro": 15,
    "opencode-go/qwen3.8-max": 15,
    "opencode-go/qwen3.8-flash": 30,
    "opencode-go/qwen3.7-plus": 60,
};
/** Go enforces 20% of the monthly cap per 5 h, 50% per week, 100% per month, as rolling windows. */
const WINDOWS = [
    { name: "5h", ms: 5 * 3_600_000, share: 0.2 },
    { name: "weekly", ms: 7 * 86_400_000, share: 0.5 },
    { name: "monthly", ms: 30 * 86_400_000, share: 1 },
];
function stateHome(env) {
    const xdg = env.XDG_STATE_HOME;
    if (xdg !== undefined && xdg.length > 0)
        return xdg;
    const home = env.HOME;
    return join(home !== undefined && home.length > 0 ? home : homedir(), ".local", "state");
}
/** `<XDG_STATE_HOME|~/.local/state>/claude-local-driver/spend.jsonl`. */
export function ledgerFile(env = process.env) {
    return join(stateHome(env), "claude-local-driver", "spend.jsonl");
}
/** Append one line per model with a positive cost; the ledger is never pruned. */
export function recordSpend(spend, env = process.env) {
    const lines = Object.entries(spend)
        .filter(([, costUsd]) => costUsd > 0)
        .map(([model, costUsd]) => `${JSON.stringify({ at: new Date().toISOString(), model, costUsd })}\n`);
    if (lines.length === 0)
        return;
    mkdirSync(dirname(ledgerFile(env)), { recursive: true });
    appendFileSync(ledgerFile(env), lines.join(""));
}
function readLedger(env) {
    let text;
    try {
        text = readFileSync(ledgerFile(env), "utf8");
    }
    catch {
        return [];
    }
    const entries = [];
    for (const line of text.split("\n")) {
        if (line.trim().length === 0)
            continue;
        let parsed;
        try {
            parsed = JSON.parse(line);
        }
        catch {
            continue; // a torn or damaged line only loses that entry
        }
        if (typeof parsed !== "object" || parsed === null)
            continue;
        const { at, model, costUsd } = parsed;
        if (typeof model !== "string" || typeof costUsd !== "number" || !Number.isFinite(costUsd))
            continue;
        if (typeof at !== "string")
            continue;
        const ms = Date.parse(at);
        if (!Number.isFinite(ms))
            continue;
        entries.push({ at: ms, model, costUsd });
    }
    return entries;
}
function spentIn(entries, model, now, ms) {
    let total = 0;
    for (const entry of entries) {
        if (entry.model === model && now - entry.at < ms)
            total += entry.costUsd;
    }
    return total;
}
/**
 * A model's fullest tracked window: the share of its cap used, plus `extra` not yet recorded.
 * Undefined without a known cap.
 */
export function capUse(name, extra = 0, env = process.env, now = Date.now()) {
    const monthly = GO_CAPS[name];
    if (monthly === undefined)
        return undefined;
    const entries = readLedger(env);
    let fullest;
    for (const { name: window, ms, share } of WINDOWS) {
        const capUsd = monthly * share;
        const use = { used: (extra + spentIn(entries, name, now, ms)) / capUsd, window, capUsd };
        if (!fullest || use.used > fullest.used)
            fullest = use;
    }
    return fullest;
}
/** Tracked spend per model and window, with the window's cap where Go has one. */
export function spendWindows(now = Date.now(), env = process.env) {
    const ledger = readLedger(env);
    const models = [...new Set(ledger.map((entry) => entry.model))].sort();
    const rows = [];
    for (const model of models) {
        const monthlyCap = GO_CAPS[model];
        const windows = WINDOWS.map(({ name, ms, share }) => ({
            window: name,
            spent: spentIn(ledger, model, now, ms),
            ...(monthlyCap === undefined ? {} : { capUsd: monthlyCap * share }),
        }));
        if ((windows.at(-1)?.spent ?? 0) > 0)
            rows.push({ model, windows });
    }
    return rows;
}
/**
 * Whether the job ran on pay-as-you-go balance: a Go model whose tracked spend, this job included,
 * is past a window's cap and still answered could only have been billed against credits.
 */
export function usedBalance(spent, env = process.env) {
    return Object.keys(spent).some((model) => (capUse(model, 0, env)?.used ?? 0) > 1);
}
//# sourceMappingURL=ledger.js.map