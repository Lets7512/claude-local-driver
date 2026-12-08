/**
 * The plan grammar: one H1 title, then `## <id> <title>` steps whose fields are
 * `name: value` lines with indented continuations. Pure: no I/O, no clock.
 */
/** The one-line grammar handed to the planner model. */
export const PLAN_FORMAT = '# <title>, then "## <id> <title>" steps with files: <paths>, do: <one change>, done-when: <check>, optional dont:, needs:, difficulty: easy|medium|hard, kind: fix|change';
const KINDS = ["fix", "change"];
const DIFFICULTIES = ["easy", "medium", "hard"];
const H1_RE = /^#(?!#)[ \t]*(.*)$/;
const H2_RE = /^##(?!#)[ \t]*(.*)$/;
const FIELD_RE = /^([a-z][a-z-]*):[ \t]?(.*)$/;
const CONTINUATION_RE = /^(?: {2,}|\t+)(.*)$/;
const STEP_ID_RE = /^(?:step-|s)?(\d+)$/;
const H2_SHAPE_RE = /^(\S+)(?:\s+([\s\S]*))?$/;
/** A numbered or lettered change at a line start, or after `.`, `;` or `:`. */
const CHANGE_RE = /(?:^[ \t]*|[.;:][ \t]*)(?:\d+|[A-Za-z])[.)](?=[ \t]|$)/gm;
/** `files:` entries, split on commas and newlines. */
export function filesOf(step) {
    const value = step.fields["files"];
    if (value === undefined)
        return [];
    return value
        .split(/[\n,]/)
        .map((entry) => entry.trim())
        .filter((entry) => entry !== "");
}
function fail(line, message) {
    throw new Error(`line ${line}: ${message}`);
}
function failStep(id, line, message) {
    throw new Error(`step ${id} (line ${line}): ${message}`);
}
export function parsePlan(source) {
    const lines = source.replace(/\r\n?/g, "\n").split("\n");
    let title;
    let titleLine = 1;
    const contextParts = [];
    const drafts = [];
    const ids = new Set();
    let current;
    let field;
    for (let i = 0; i < lines.length; i++) {
        const raw = lines[i] ?? "";
        const lineNo = i + 1;
        const h1 = H1_RE.exec(raw);
        if (h1 !== null) {
            if (title !== undefined)
                fail(lineNo, 'duplicate "# <title>" heading');
            title = (h1[1] ?? "").trim();
            titleLine = lineNo;
            if (title === "")
                fail(lineNo, '"# <title>" title is empty');
            continue;
        }
        if (title === undefined) {
            if (raw.trim() === "")
                continue;
            if (H2_RE.test(raw))
                fail(lineNo, 'step heading before the "# <title>" title');
            fail(lineNo, 'text before the "# <title>" title');
        }
        const h2 = H2_RE.exec(raw);
        if (h2 !== null) {
            const shape = H2_SHAPE_RE.exec((h2[1] ?? "").trim());
            if (shape === null)
                fail(lineNo, 'step heading must be "## <id> <title>"');
            const token = shape[1] ?? "";
            const idMatch = STEP_ID_RE.exec(token);
            if (idMatch === null) {
                fail(lineNo, 'step heading must be "## <id> <title>" (id is 1, s1 or step-1)');
            }
            const id = String(Number(idMatch[1]));
            const stepTitle = (shape[2] ?? "").trim();
            if (stepTitle === "")
                failStep(id, lineNo, "title is required");
            if (ids.has(id))
                failStep(id, lineNo, `duplicate step id ${id}`);
            ids.add(id);
            current = {
                id,
                title: stepTitle,
                headingLine: lineNo,
                fields: {},
                fieldLines: new Map(),
                textParts: [raw],
            };
            drafts.push(current);
            field = undefined;
            continue;
        }
        if (current === undefined) {
            if (raw.trim() !== "")
                contextParts.push(raw.trim());
            continue;
        }
        current.textParts.push(raw);
        const continuation = CONTINUATION_RE.exec(raw);
        if (continuation !== null && field !== undefined) {
            const piece = (continuation[1] ?? "").trim();
            const before = current.fields[field] ?? "";
            current.fields[field] = before === "" ? piece : `${before}\n${piece}`;
            continue;
        }
        const fieldMatch = FIELD_RE.exec(raw);
        if (fieldMatch !== null) {
            const name = fieldMatch[1] ?? "";
            current.fields[name] = (fieldMatch[2] ?? "").trim();
            current.fieldLines.set(name, lineNo);
            field = name;
        }
    }
    if (title === undefined)
        fail(1, 'missing "# <title>" heading');
    if (drafts.length === 0)
        fail(titleLine, "plan has no steps");
    for (const draft of drafts) {
        const { id, headingLine, fields, fieldLines } = draft;
        const lineOf = (name) => fieldLines.get(name) ?? headingLine;
        const files = fields["files"];
        if (files === undefined || files === "")
            failStep(id, lineOf("files"), "files: is required");
        const doneWhen = fields["done-when"];
        if (doneWhen === undefined || doneWhen === "") {
            failStep(id, lineOf("done-when"), "done-when: is required");
        }
        const difficulty = fields["difficulty"];
        if (difficulty !== undefined && !DIFFICULTIES.includes(difficulty)) {
            failStep(id, lineOf("difficulty"), `difficulty must be one of ${DIFFICULTIES.join(", ")}`);
        }
        const kind = fields["kind"];
        if (kind !== undefined && !KINDS.includes(kind)) {
            failStep(id, lineOf("kind"), `kind must be one of ${KINDS.join(", ")}`);
        }
        for (const entry of files.split(/[\n,]/).map((item) => item.trim())) {
            const path = entry.replace(/^\.\/+/, "").replace(/\/+$/, "");
            if (path === ".claude-local-driver" || path.startsWith(".claude-local-driver/")) {
                failStep(id, lineOf("files"), `files: may not include "${entry}" under .claude-local-driver/`);
            }
        }
        const doValue = fields["do"];
        if (doValue !== undefined) {
            const changes = [...doValue.matchAll(CHANGE_RE)].length;
            if (changes >= 3) {
                failStep(id, lineOf("do"), `do: lists ${changes} numbered changes; split them into steps 3a/3b so each step is one delegated change`);
            }
        }
    }
    return {
        title: title ?? "",
        context: contextParts.join("\n"),
        steps: drafts.map((draft) => ({
            id: draft.id,
            title: draft.title,
            fields: draft.fields,
            text: draft.textParts.join("\n").trimEnd(),
        })),
    };
}
const fieldBlock = (name, value) => {
    const [first = "", ...rest] = value.split("\n");
    return [`${name}: ${first}`, ...rest.map((line) => `  ${line}`)].join("\n");
};
/**
 * The `.claude-local-driver/plans/` source for an inline `task`, so every downstream consumer
 * sees an ordinary one-step plan.
 */
export function inlinePlanSource(task, files, doneWhen) {
    const lines = task.replace(/\r\n?/g, "\n").split("\n");
    const title = (lines[0] ?? "").trim().slice(0, 70).trimEnd() || "task";
    const body = lines.join("\n").trim() || task.trim();
    const filesValue = files?.trim() || "(unspecified)";
    const doneValue = doneWhen?.trim() || "the task is done";
    return [
        `# ${title}`,
        "",
        "## 1 task",
        fieldBlock("files", filesValue),
        fieldBlock("do", body),
        fieldBlock("done-when", doneValue),
    ].join("\n");
}
//# sourceMappingURL=parse.js.map