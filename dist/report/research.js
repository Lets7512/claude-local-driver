/**
 * Research result block rendering (wireframe §4.9). Pure: no I/O.
 *
 * The headline carries the counts, then the brief's ranked files, reproduction, dead ends and
 * prose notes, then confidence and the retained worktree/cleanup state, then the log path.
 */
import { fitLine, oneLine, wrapLine } from "../util/text.js";
const LINE_MAX = 200;
/** Render one research block. */
export function renderResearch(record) {
    const headline = [
        record.status,
        record.job,
        `files_read=${record.filesRead}`,
        `turns=${record.usage.turns}`,
        `cost=$${record.usage.costUsd.toFixed(3)}`,
        record.models && record.models.final !== record.models.requested && `model=${record.models.final}`,
        record.partial && "status=partial",
    ]
        .filter(Boolean)
        .join(" ");
    const lines = [headline];
    if (record.refs.length) {
        lines.push(`files: ${record.refs
            .map((ref) => `${ref.path}:${ref.start}${ref.end !== ref.start ? `-${ref.end}` : ""}`)
            .join(", ")}`);
    }
    if (record.repro)
        lines.push(`repro: ${oneLine(record.repro)}`);
    if (record.deadEnds)
        lines.push(`dead ends: ${oneLine(record.deadEnds)}`);
    // Prose is word-wrapped, not elided like other long lines.
    if (record.answer.trim()) {
        lines.push("notes:", ...record.answer.trim().split("\n").flatMap((line) => wrapLine(line.trimEnd(), LINE_MAX)));
    }
    if (record.confidence)
        lines.push(`confidence: ${record.confidence}`);
    if (record.reason)
        lines.push(`reason: ${oneLine(record.reason)}`);
    if (record.cleanupError)
        lines.push(`cleanup error: ${oneLine(record.cleanupError)}`);
    if (record.worktree)
        lines.push(`worktree: ${record.worktree}/`);
    const unlanded = record.unlanded.length;
    if (unlanded) {
        lines.push(`note: ${unlanded} job${unlanded > 1 ? "s" : ""} not yet landed (${record.unlanded.join(", ")}); their changes are not visible to research`);
    }
    lines.push(`log: .claude-local-driver/jobs/${record.job}/`);
    return lines.map((line) => fitLine(line, LINE_MAX)).join("\n");
}
//# sourceMappingURL=research.js.map