/**
 * The static permission data and the hard denylist.
 *
 * The ruleset is a guardrail against commands the model types, not a sandbox:
 * a program the worker is allowed to run can still do whatever the developer's
 * user can. The lists below are deliberately conservative and are checked as
 * glob patterns against every command segment the engine enforces separately.
 */
/** Package managers whose install/add subcommands mutate the tree or fetch code. */
export const PACKAGE_MANAGERS = ["npm", "pnpm", "yarn", "bun"];
/**
 * Programs whose "always allow" prefix could write files or run arbitrary
 * code. They may be allowed once, never always.
 */
export const WRITE_OR_RUN = new Set([
    "sed",
    "awk",
    "perl",
    "python",
    "python3",
    "node",
    "ruby",
    "bash",
    "sh",
    "zsh",
    "find",
    "xargs",
    "env",
    "tee",
    "dd",
    "cp",
    "mv",
    "rm",
    "ln",
    "chmod",
    "git",
    "npx",
    "npm",
    "pnpm",
    "yarn",
    "bun",
    "make",
]);
/** Whether "always allow" may be offered for a command's prefix. */
export function canAlwaysAllow(prefix) {
    return !WRITE_OR_RUN.has(prefix.trim().split(/\s+/)[0] ?? "");
}
/** Commands no project script or config may allow: last rules, so they always win. */
export const HARD_DENY = [
    ...PACKAGE_MANAGERS.flatMap((pm) => [`${pm} install*`, `${pm} i`, `${pm} i *`, `${pm} add*`, `${pm} ci*`]),
    "pip install*",
    "pip3 install*",
    "python -m pip install*",
    "python3 -m pip install*",
    "uv add*",
    "uv pip install*",
    "go get*",
    "go install*",
    "cargo add*",
    "cargo install*",
    "brew *",
    ...["commit", "push", "reset", "checkout", "switch", "rebase", "merge", "stash", "clean"].map((verb) => `git ${verb}*`),
    "rm -rf*",
    "rm -fr*",
    "sudo*",
    "curl*",
    "wget*",
    "ssh*",
    "scp*",
    "npm publish*",
    "chmod -R*",
    // Writes past the edit rules, or arbitrary programs.
    "*>*",
    "git *--output*",
    "git *--ext-diff*",
    "go test*-exec*",
    "go test*-toolexec*",
    "cargo test*--config*",
    "npm exec*",
    "pnpm dlx*",
    "yarn dlx*",
    "bunx*",
    // find can execute or delete, and its output flags write files.
    "find*-exec*",
    "find*-ok*",
    "find*-delete*",
    "find*-fprint*",
    "find*-fls*",
    // In-place sed is a file write the edit rules never see.
    "sed *-i*",
    // Bash segments naming a .env file, and rg flags that read gitignored files.
    "* .env*",
    "*/.env*",
    "rg*--no-ignore*",
    "rg* -u*",
    // A shell as a command or a pipe target, command substitution, and installs
    // written with extra spaces or misspelled.
    ...["sh", "bash", "zsh"].flatMap((sh) => [
        sh,
        `${sh} *`,
        ...["", " ", "  "].flatMap((gap) => [`*|${gap}${sh}`, `*|${gap}${sh} *`]),
    ]),
    "*$(*",
    "*`*",
    "rm -Rf*",
    "rm -fR*",
    "rm -r -f*",
    "rm -f -r*",
    ...PACKAGE_MANAGERS.flatMap((pm) => [`${pm} -*install*`, `${pm} -*add*`, `${pm} in`, `${pm} in *`, `${pm} isntall*`]),
    ...PACKAGE_MANAGERS.flatMap((pm) => ["  ", "   "].flatMap((gap) => ["install", "add", "ci", "i"].flatMap((verb) => [`${pm}${gap}${verb}`, `${pm}${gap}${verb} *`]))),
];
/** Lockfiles no dependency-installing command is allowed to rewrite through the edit tool. */
export const LOCKFILES = [
    "package-lock.json",
    "npm-shrinkwrap.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lock",
    "bun.lockb",
    "Cargo.lock",
    "poetry.lock",
    "uv.lock",
    "Pipfile.lock",
    "Gemfile.lock",
    "composer.lock",
    "go.sum",
];
/** Paths the worker may never edit: git internals, state, env files, lockfiles. */
export const PROTECTED = [
    ".git",
    ".git/**",
    "**/.git",
    "**/.git/**",
    ".claude-local-driver/**",
    ".env*",
    "**/.env*",
    // A worker must not loosen its own (or a later job's) rules.
    "claude-local-driver.json",
    ...LOCKFILES.flatMap((file) => [file, `**/${file}`]),
];
/** Always-allowed commands: read-only basics, git reads, and the common test runners. */
export const ALWAYS = [
    "ls",
    "pwd",
    "cat",
    "head",
    "tail",
    "wc",
    "echo",
    "find",
    "node --version",
    "node -v",
    "git status",
    "git diff",
    "git log",
    "git show",
    "git -C * diff",
    "git -C * status",
    "git -C * log",
    "git -C * show",
    "git --no-pager diff",
    "git --no-pager status",
    "git --no-pager log",
    "git --no-pager show",
    "rg",
    "npx eslint",
    "npx tsc",
    "npx prettier",
    "pytest",
    "python -m pytest",
    "python3 -m pytest",
    "go test",
    "cargo test",
    "bun test",
];
/** Commands allowed only in these exact forms (`git branch` otherwise creates or deletes branches). */
export const EXACT_ALWAYS = ["git branch", "git branch --show-current"];
/** Secrets: deny every env read, then re-allow the examples (last matching rule wins). */
export const ENV_READS = [
    ...[".env*", "**/.env*"].map((pattern) => ({ permission: "read", pattern, action: "deny" })),
    ...[".env.example", "**/.env.example", ".env.sample", "**/.env.sample"].map((pattern) => ({
        permission: "read",
        pattern,
        action: "allow",
    })),
];
const globToRegExp = (pattern) => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`);
const HARD_DENY_MATCHERS = HARD_DENY.map(globToRegExp);
/** The command segments the engine checks separately, plus the whole line. */
const commandSegments = (command) => [
    command,
    ...command
        .split(/&&|\|\||;|\||\n|\$\(|`/)
        .map((part) => part.trim().replace(/\)+$/, "")),
];
/** Whether any part of a command is on `HARD_DENY`: those are refused, never asked. */
export function isHardDenied(command) {
    return commandSegments(command).some((part) => part.length > 0 && HARD_DENY_MATCHERS.some((re) => re.test(part)));
}
/** The program a command names, plus a bare second word, for an "always allow" prefix. */
export function commandPrefix(command) {
    const [first, second] = command.trim().split(/\s+/);
    return first && second && /^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(second)
        ? `${first} ${second}`
        : (first ?? command.trim());
}
//# sourceMappingURL=deny.js.map