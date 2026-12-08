import { ALWAYS, ENV_READS, EXACT_ALWAYS, HARD_DENY, PROTECTED } from "./deny.js";
const allow = (permission, pattern = "*") => ({ permission, pattern, action: "allow" });
const deny = (permission, pattern = "*") => ({ permission, pattern, action: "deny" });
/** A command allowed as typed, and with any arguments after it. */
const command = (cmd) => [allow("bash", cmd), allow("bash", `${cmd} *`)];
/** Stderr suppression on commands already allowed: never a bare `<anything> 2>/dev/null`. */
const stderr = (cmd, args) => ["2>/dev/null", "2>&1"].flatMap((redir) => [
    allow("bash", `${cmd} ${redir}`),
    ...(args ? [allow("bash", `${cmd} * ${redir}`)] : []),
]);
/**
 * The full ruleset for one worker session: catch-all deny first, then explicit
 * allows and denies for every permission, then the hard denylist.
 *
 * `scripts` and `allowCommands` are allowed with any arguments; `exact` only as
 * written (make targets, the step's done-when checks); `linked` are dependency
 * dirs in the worktree (readable, never editable).
 */
export function workerRuleset(options = {}) {
    const commands = [...ALWAYS, ...(options.scripts ?? []), ...(options.allowCommands ?? [])];
    const exact = [...EXACT_ALWAYS, ...(options.exact ?? [])];
    return [
        deny("*"),
        // `finish` is this driver's own tool; custom tools are permission-checked
        // by name, so the catch-all would otherwise hide it from the worker.
        ...["read", "glob", "grep", "list", "lsp", "todowrite", "question", "finish"].map((permission) => allow(permission)),
        ...ENV_READS,
        ...["external_directory", "webfetch", "websearch", "task", "skill", "doom_loop"].map((permission) => deny(permission)),
        allow("edit"),
        ...PROTECTED.map((pattern) => deny("edit", pattern)),
        ...(options.linked ?? []).flatMap((dir) => [deny("edit", dir), deny("edit", `${dir}/**`)]),
        options.onBlockedCommand === "ask" ? { permission: "bash", pattern: "*", action: "ask" } : deny("bash"),
        ...commands.flatMap(command),
        ...exact.map((cmd) => allow("bash", cmd)),
        deny("bash", "*>*"),
        ...commands.flatMap((cmd) => stderr(cmd, true)),
        ...exact.flatMap((cmd) => stderr(cmd, false)),
        deny("bash", "*>*>*"),
        ...HARD_DENY.filter((pattern) => pattern !== "*>*").map((pattern) => deny("bash", pattern)),
    ];
}
/** The read-only ruleset for the research worker; it never edits or questions. */
export function researchRuleset(options = {}) {
    const commands = [...ALWAYS, ...(options.scripts ?? []), ...(options.allowCommands ?? [])];
    const exact = [...EXACT_ALWAYS, ...(options.exact ?? [])];
    return [
        deny("*"),
        ...["read", "glob", "grep", "list"].map((permission) => allow(permission)),
        ...ENV_READS,
        ...["edit", "question", "lsp", "todowrite", "finish", "external_directory", "webfetch", "websearch", "task", "skill", "doom_loop"].map((permission) => deny(permission)),
        deny("bash"),
        ...commands.flatMap(command),
        ...exact.map((cmd) => allow("bash", cmd)),
        deny("bash", "*>*"),
        ...commands.flatMap((cmd) => stderr(cmd, true)),
        ...exact.flatMap((cmd) => stderr(cmd, false)),
        deny("bash", "*>*>*"),
        ...HARD_DENY.filter((pattern) => pattern !== "*>*").map((pattern) => deny("bash", pattern)),
    ];
}
/**
 * The same static rules in OpenCode's config form, for the server-wide
 * `OPENCODE_PERMISSION` baseline. It never asks: a session that can be asked
 * carries its own ruleset, which can only be stricter.
 */
export function baselinePermission() {
    const config = {};
    for (const rule of workerRuleset({ onBlockedCommand: "deny" })) {
        if (rule.pattern === "*" && !(rule.permission in config)) {
            config[rule.permission] = rule.action;
        }
        else {
            const current = config[rule.permission];
            config[rule.permission] = {
                ...(typeof current === "string" ? { "*": current } : (current ?? {})),
                [rule.pattern]: rule.action,
            };
        }
    }
    return config;
}
/** What a worker sees when a permission request is auto-rejected. */
export function rejectionMessage(what) {
    return `Not allowed in claude-local-driver: \`${what}\`. If you need a dependency, use the question tool. Otherwise finish and list it in risks.`;
}
//# sourceMappingURL=rules.js.map