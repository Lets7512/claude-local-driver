/**
 * Shared domain vocabulary. No I/O, no process access: every module and every test
 * speaks these types, so the transport (MCP, CLI) never leaks into the core.
 */
// ---------------------------------------------------------------- identity
export const ID_PREFIXES = ["j", "b", "r", "q"];
export const JOB_ID_RE = /^j[0-9a-z]{4}$/;
export const BATCH_ID_RE = /^b[0-9a-z]{4}$/;
export const RESEARCH_ID_RE = /^r[0-9a-z]{4}$/;
// ---------------------------------------------------------------- providers and models
export const PROVIDER_IDS = [
    "opencode-go",
    "openrouter",
    "deepseek",
    "ollama",
    "commandcode",
    "opencode",
    "local",
];
export const DIFFICULTIES = ["easy", "medium", "hard"];
// ---------------------------------------------------------------- records
export const JOB_STATUSES = [
    "RUNNING",
    "OK",
    "PARTIAL",
    "FAIL",
    "BLOCKED",
    "CONFLICT",
    "CANCELLED",
    "TIMEOUT",
    "BUDGET",
    "PROVIDER",
];
// ---------------------------------------------------------------- errors
export const ERROR_CODES = [
    "NOT_A_REPOSITORY",
    "CONFIG_INVALID",
    "NO_PROVIDER",
    "NO_CONSENT",
    "NO_COMMITS",
    "OPERATION_IN_PROGRESS",
    "PLAN_INVALID",
    "PATH_OUTSIDE_REPO",
    "JOB_NOT_FOUND",
    "JOB_LIVE",
    "JOB_FINISHED",
    "LAND_CONFLICT",
    "LOCK_TIMEOUT",
    "ENGINE_UNAVAILABLE",
    "USAGE",
];
export class DriverError extends Error {
    code;
    details;
    constructor(code, message, details) {
        super(message);
        this.name = "DriverError";
        this.code = code;
        this.details = details;
    }
}
export const isDriverError = (err) => {
    if (err instanceof DriverError)
        return true;
    if (typeof err !== "object" || err === null || !("name" in err))
        return false;
    return err.name === "DriverError";
};
//# sourceMappingURL=domain.js.map