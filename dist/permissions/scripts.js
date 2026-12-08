import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PACKAGE_MANAGERS } from "./deny.js";
const PLAIN_NAME = /^[\w:@./-]+$/;
const MAKE_TARGET = /^([A-Za-z0-9][\w.-]*)\s*:(?!=)/gm;
/** Script names from a package.json, or none when the file is unreadable or malformed. */
function packageScripts(dir) {
    const path = join(dir, "package.json");
    if (!existsSync(path))
        return [];
    let raw;
    try {
        raw = JSON.parse(readFileSync(path, "utf8"));
    }
    catch {
        return [];
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw) || !("scripts" in raw))
        return [];
    const scripts = raw.scripts;
    if (typeof scripts !== "object" || scripts === null || Array.isArray(scripts))
        return [];
    return Object.entries(scripts)
        .filter(([name, value]) => typeof value === "string" && PLAIN_NAME.test(name))
        .map(([name]) => name);
}
/**
 * The project's own runnable scripts: package.json scripts under each package
 * manager (`scripts`, arguments allowed) and make targets (`exact`, because
 * `make -f`/`--eval` would run anything). Names with spaces or wildcards are
 * skipped.
 */
export function projectScripts(dir) {
    const scripts = [];
    const exact = [];
    const names = packageScripts(dir);
    for (const name of names) {
        scripts.push(...PACKAGE_MANAGERS.map((pm) => `${pm} run ${name}`), `yarn ${name}`);
    }
    if (names.includes("test")) {
        scripts.push("npm test", "npm t", "pnpm test", "yarn test", "bun run test");
    }
    for (const file of ["Makefile", "makefile", "GNUmakefile"]) {
        const path = join(dir, file);
        if (!existsSync(path))
            continue;
        let text;
        try {
            text = readFileSync(path, "utf8");
        }
        catch {
            continue;
        }
        for (const match of text.matchAll(MAKE_TARGET)) {
            const target = match[1];
            if (target && PLAIN_NAME.test(target))
                exact.push(`make ${target}`);
        }
        exact.push("make");
    }
    return { scripts: [...new Set(scripts)], exact: [...new Set(exact)] };
}
//# sourceMappingURL=scripts.js.map