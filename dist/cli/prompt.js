/**
 * Terminal prompts: an arrow-key list, a plain question, and a hidden key prompt.
 * Every function takes its streams so a test (or a wizard with a piped stdin) can
 * drive it without a real terminal.
 */
import { emitKeypressEvents } from "node:readline";
import { createInterface } from "node:readline/promises";
const WINDOW = 12;
/**
 * An arrow-key list: ↑/↓ move, Enter picks, typing a number jumps to that row.
 * Redraws in place and always gives the terminal back (raw mode off, cursor shown).
 */
export function select(question, options, initial = 0, io = {}) {
    if (options.length === 0)
        return Promise.reject(new Error("select needs at least one option"));
    const input = io.input ?? process.stdin;
    const output = io.output ?? process.stdout;
    return new Promise((resolve, reject) => {
        let index = Math.min(Math.max(initial, 0), options.length - 1);
        let typed = "";
        let drawn = 0;
        const size = Math.min(options.length, WINDOW);
        const fit = (line) => line.slice(0, Math.max(1, (output.columns || 100) - 1));
        const draw = () => {
            const top = Math.min(Math.max(index - Math.floor(size / 2), 0), options.length - size);
            const rows = options
                .slice(top, top + size)
                .map((option, offset) => fit(`${top + offset === index ? "❯" : " "} ${top + offset + 1}) ${option.label}${option.hint ? `  ${option.hint}` : ""}`));
            if (drawn > 0)
                output.write(`\x1b[${drawn}A\x1b[J`);
            output.write(`${[question, ...rows].join("\n")}\n`);
            drawn = rows.length + 1;
        };
        const done = () => {
            input.off("keypress", onKey);
            input.off("end", onEnd);
            input.setRawMode?.(false);
            input.pause();
            output.write("\x1b[?25h");
        };
        const onEnd = () => {
            done();
            reject(new Error("input ended before a choice was picked"));
        };
        function onKey(str, key = {}) {
            try {
                if (key.ctrl === true && key.name === "c") {
                    done();
                    process.exit(130);
                }
                if (key.name === "return" || key.name === "enter") {
                    const picked = options[index];
                    done();
                    output.write(`\x1b[${drawn}A\x1b[J${question} ${picked?.label ?? ""}\n`);
                    resolve(index);
                    return;
                }
                if (key.name === "up" || key.name === "down") {
                    typed = "";
                    index = (index + (key.name === "up" ? -1 : 1) + options.length) % options.length;
                }
                else if (str !== undefined && /^\d$/.test(str)) {
                    typed = Number(typed + str) > options.length ? str : typed + str;
                    if (Number(typed) >= 1 && Number(typed) <= options.length)
                        index = Number(typed) - 1;
                }
                draw();
            }
            catch (err) {
                done();
                reject(err);
            }
        }
        emitKeypressEvents(input);
        input.setRawMode?.(true);
        input.resume();
        output.write("\x1b[?25l");
        input.on("keypress", onKey);
        input.once("end", onEnd);
        draw();
    });
}
/** A plain question; empty input returns the empty string. */
export async function ask(question, io = {}) {
    const input = io.input ?? process.stdin;
    const output = io.output ?? process.stdout;
    const rl = createInterface({ input, output, terminal: Boolean(input.isTTY) });
    try {
        const answer = await rl.question(question);
        return answer.trim();
    }
    finally {
        rl.close();
    }
}
/**
 * A hidden prompt for a key: typed characters echo as `*`, Backspace edits, Enter
 * ends. A non-TTY stdin is read as one line without echoing (a pipe is not a
 * terminal, so nothing can leak to a screen).
 */
export async function askHidden(question, io = {}) {
    const input = io.input ?? process.stdin;
    const output = io.output ?? process.stdout;
    if (!input.isTTY)
        return ask(question, io);
    return new Promise((resolve, reject) => {
        let value = "";
        let drawn = 0;
        const draw = () => {
            const hidden = "*".repeat(Math.min(value.length, 40));
            output.write(`${drawn === 0 ? question : `\x1b[${drawn}A\x1b[J${question}`}${hidden}`);
            drawn = 1;
        };
        const done = () => {
            input.off("keypress", onKey);
            input.off("end", onEnd);
            input.setRawMode?.(false);
            input.pause();
            output.write("\n");
        };
        const onEnd = () => {
            done();
            resolve(value);
        };
        function onKey(str, key = {}) {
            try {
                if (key.ctrl === true && key.name === "c") {
                    done();
                    process.exit(130);
                }
                if (key.name === "return" || key.name === "enter") {
                    done();
                    resolve(value);
                    return;
                }
                if (key.name === "backspace") {
                    value = value.slice(0, -1);
                    draw();
                }
                else if (str !== undefined && str >= " " && !key.ctrl) {
                    value += str;
                    draw();
                }
            }
            catch (err) {
                done();
                reject(err);
            }
        }
        emitKeypressEvents(input);
        input.setRawMode?.(true);
        input.resume();
        input.on("keypress", onKey);
        input.once("end", onEnd);
        draw();
    });
}
//# sourceMappingURL=prompt.js.map