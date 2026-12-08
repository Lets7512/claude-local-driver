/**
 * Verification command extraction and the allowlist's view of a shell command.
 * Pure string work: no process access, so it is cheap to unit-test.
 */
const BACKTICK_RE = /`([^`]*)`/g;
/** Every non-empty backticked fragment, in order; else `testCmd`; else nothing. */
export function verifyCommands(doneWhen, testCmd) {
    const commands = [];
    for (const text of doneWhen) {
        if (typeof text !== "string")
            continue;
        BACKTICK_RE.lastIndex = 0;
        for (let match = BACKTICK_RE.exec(text); match !== null; match = BACKTICK_RE.exec(text)) {
            const fragment = (match[1] ?? "").trim();
            if (fragment.length > 0)
                commands.push(fragment);
        }
    }
    if (commands.length > 0)
        return commands;
    const fallback = testCmd?.trim() ?? "";
    return fallback.length > 0 ? [fallback] : [];
}
/** `&&`, `||`, `;` and `|` all start a new independently-visible command. */
const SEGMENT_RE = /&&|\|\||[;|]/;
/**
 * Leading environment assignments: `FOO=bar cmd`, `FOO="a b" cmd`,
 * `export FOO=bar cmd`, several in a row.
 */
const ENV_PREFIX_RE = /^(?:export\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s*)+/;
/**
 * The strings an allowlist must match for `cmd`: the whole command, every
 * shell segment, and every segment with its leading environment stripped.
 */
export function checkAllows(cmd) {
    const seen = new Set();
    const out = [];
    const push = (value) => {
        if (value.length === 0 || seen.has(value))
            return;
        seen.add(value);
        out.push(value);
    };
    push(cmd.trim());
    for (const part of cmd.split(SEGMENT_RE)) {
        const segment = part.trim();
        if (segment.length === 0)
            continue;
        push(segment);
        push(segment.replace(ENV_PREFIX_RE, "").trim());
    }
    return out;
}
//# sourceMappingURL=commands.js.map