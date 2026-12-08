/**
 * One OpenCode session, reduced to the `EngineSession` port.
 *
 * The event stream is the only source of truth: tool calls, usage, finish reports,
 * provider limits and errors all arrive there. Every event is forwarded as a typed
 * `EngineEvent` (plus `raw` for the job log), and questions and permission asks are
 * bridged to the job layer that knows the user.
 */
import { DriverError } from "../domain.js";
import { NO_SUMMARY } from "../report/index.js";
import { canAlwaysAllow, commandPrefix, isHardDenied, rejectionMessage } from "../permissions/index.js";
import { modelName } from "../routing/index.js";
import { isRecord } from "./sdk-types.js";
import { RESEARCH_AGENT, WORKER_AGENT } from "./config.js";
/** How long an aborted prompt may take to go idle before its stream is dropped. */
export const ABORT_GRACE_MS = 10_000;
/** A job puts at most this many bash commands to the user. */
export const MAX_PERMISSION_ASKS = 3;
/** The worker is told not to retry a command the user refused, or a variant of it. */
export const REFUSED_MESSAGE = "the user refused this command; don't retry it or a variant";
/** OpenCode's wording for a call its ruleset denied; update if a new pin rewords it. */
const DENIED_PREFIX = "The user has specified a rule which prevents";
function deferred() {
    let resolve;
    const promise = new Promise((done) => {
        resolve = done;
    });
    const state = {
        promise,
        resolve: () => {
            if (state.resolved)
                return;
            state.resolved = true;
            resolve();
        },
        resolved: false,
    };
    return state;
}
function str(source, key) {
    const value = source[key];
    return typeof value === "string" ? value : undefined;
}
function num(source, key) {
    const value = source[key];
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
/** The event payload, whichever shape this OpenCode build sends. */
function payload(event) {
    const raw = event.properties ?? event.data;
    return isRecord(raw) ? raw : {};
}
function messageOf(err) {
    if (isRecord(err)) {
        const data = isRecord(err.data) ? err.data : undefined;
        const message = data ? str(data, "message") : undefined;
        return message ?? str(err, "name") ?? "unknown worker error";
    }
    return typeof err === "string" ? err : "unknown worker error";
}
function statusOf(err) {
    if (!isRecord(err))
        return undefined;
    const data = isRecord(err.data) ? err.data : undefined;
    const value = data?.statusCode;
    return typeof value === "number" ? value : undefined;
}
/** The command or path a tool call targeted, for rejection records. */
function describeCall(input) {
    const value = input.command ?? input.filePath ?? input.url ?? input.pattern ?? JSON.stringify(input);
    return String(value).slice(0, 200);
}
function zeroUsage() {
    return { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };
}
const USAGE_KEYS = ["inputTokens", "outputTokens", "reasoningTokens", "cacheRead", "cacheWrite", "costUsd"];
/** OpenCode validates tool args, but the record must not trust a malformed one either. */
function asReport(input) {
    const list = (value) => Array.isArray(value) ? value.map(String) : typeof value === "string" && value ? [value] : [];
    const report = {
        summary: String(input.summary ?? ""),
        risks: list(input.risks),
        review: list(input.review),
        missing: list(input.missing),
    };
    const repro = typeof input.repro === "string" ? input.repro.trim() : "";
    if (repro)
        report.repro = repro;
    const disagree = typeof input.disagree === "string" ? input.disagree.trim() : "";
    if (disagree)
        report.disagree = disagree;
    return report;
}
/** The last fenced `claude-local-driver-result` block, parsed leniently; undefined when there is none. */
export function parseFinishBlock(text) {
    const blocks = [...text.matchAll(/```claude-local-driver-result\s*\n([\s\S]*?)```/g)];
    const block = blocks.at(-1)?.[1];
    if (block === undefined)
        return undefined;
    const report = { summary: "", risks: [], review: [], missing: [] };
    let list;
    for (const line of block.split("\n")) {
        const match = /^(summary|risks|review|missing|repro|disagree):\s*(.*)$/.exec(line);
        if (match) {
            const key = match[1];
            const value = (match[2] ?? "").trim();
            if (key === "summary") {
                if (value)
                    report.summary = value;
                list = undefined;
            }
            else if (key === "repro") {
                if (value)
                    report.repro = value;
                list = undefined;
            }
            else if (key === "disagree") {
                if (value)
                    report.disagree = value;
                list = undefined;
            }
            else if (key === "risks" || key === "review" || key === "missing") {
                list = key;
                if (value)
                    report[key].push(...value.split(",").map((item) => item.trim()).filter(Boolean));
            }
        }
        else if (list && /^\s*-\s+/.test(line)) {
            report[list].push(line.replace(/^\s*-\s+/, "").trim());
        }
    }
    return report;
}
/** The finish report the job records: tool input wins, then the fenced fallback, then a placeholder. */
export function finishReport(turn) {
    if (turn.finish)
        return turn.finish;
    const parsed = parseFinishBlock(turn.text);
    if (!parsed) {
        return { summary: NO_SUMMARY, risks: ["worker did not report; review diff"], review: [], missing: [] };
    }
    return { ...parsed, summary: parsed.summary || NO_SUMMARY };
}
function toRules(rules) {
    return rules.map((rule) => ({ permission: rule.permission, pattern: rule.pattern, action: rule.action }));
}
/** Open one session and return the adapter. */
export async function createSession(client, options, deps = {}) {
    const agent = options.agent === "research" ? RESEARCH_AGENT : WORKER_AGENT;
    const rules = toRules(options.rules);
    const created = await client.session.create({
        directory: options.directory,
        agent,
        model: {
            providerID: options.model.providerID,
            id: options.model.id,
            ...(options.model.variant ? { variant: options.model.variant } : {}),
        },
        ...(rules.length ? { permission: rules } : {}),
    });
    const id = created.data?.id;
    if (typeof id !== "string" || !id) {
        throw new DriverError("ENGINE_UNAVAILABLE", `could not create an OpenCode session: ${messageOf(created.error)}`);
    }
    return new OpencodeSession(client, options, id, deps);
}
export class OpencodeSession {
    sessionID;
    client;
    options;
    graceMs;
    calls = new Set();
    rounds = new Set();
    messages = new Map();
    rejections = [];
    allowedPrefixes = new Set();
    refusedCommands = new Set();
    permissionAsks = 0;
    constructor(client, options, sessionID, deps = {}) {
        this.client = client;
        this.options = options;
        this.sessionID = sessionID;
        this.graceMs = deps.graceMs ?? ABORT_GRACE_MS;
    }
    get id() {
        return this.sessionID;
    }
    async prompt(prompt, opts = {}) {
        const signal = opts.afterStop ? undefined : this.options.signal;
        if (signal?.aborted)
            return { text: "", error: "aborted" };
        const model = opts.model ?? this.options.model;
        const abort = new AbortController();
        const done = deferred();
        let graceExpired = false;
        const run = {
            texts: new Map(),
            reasonings: new Map(),
            toolInputs: new Map(),
            runningTools: new Set(),
            idle: false,
            stopped: deferred(),
            stop: () => { },
        };
        let backstop;
        run.stop = () => {
            run.stopped.resolve();
            void Promise.resolve(this.client.session.abort({ sessionID: this.sessionID, directory: this.options.directory })).catch(() => { });
            if (backstop === undefined) {
                backstop = setTimeout(() => {
                    graceExpired = true;
                    abort.abort();
                    done.resolve();
                }, this.graceMs);
                backstop.unref?.();
            }
        };
        const subscription = await this.client.event.subscribe({ directory: this.options.directory }, { signal: abort.signal });
        const pump = (async () => {
            try {
                for await (const raw of subscription.stream) {
                    await this.handle(raw, run, model);
                    if (run.idle)
                        break;
                }
            }
            catch (err) {
                if (!abort.signal.aborted)
                    run.error ??= messageOf(err);
            }
            finally {
                if (!run.idle) {
                    if (abort.signal.aborted)
                        run.error ??= "aborted";
                    else
                        run.error ??= "worker event stream ended before the session went idle";
                }
                done.resolve();
            }
        })();
        const variant = model.variant;
        try {
            const prompted = await this.client.session.promptAsync({
                sessionID: this.sessionID,
                directory: this.options.directory,
                parts: [{ type: "text", text: prompt }],
                ...(model.providerID !== this.options.model.providerID || model.id !== this.options.model.id
                    ? { model: { providerID: model.providerID, modelID: model.id } }
                    : {}),
                ...(variant ? { variant } : {}),
            });
            if (prompted.error)
                run.error ??= `could not prompt the worker: ${messageOf(prompted.error)}`;
            // Attached after the prompt so an abort can never race ahead of it.
            signal?.addEventListener("abort", run.stop, { once: true });
            if (signal?.aborted)
                run.stop();
            opts.interrupt?.addEventListener("abort", run.stop, { once: true });
            if (opts.interrupt?.aborted)
                run.stop();
            if (prompted.error)
                abort.abort();
            await done.promise;
        }
        catch (err) {
            run.error ??= `could not prompt the worker: ${messageOf(err)}`;
            abort.abort();
            await pump.catch(() => { });
        }
        finally {
            signal?.removeEventListener("abort", run.stop);
            opts.interrupt?.removeEventListener("abort", run.stop);
            clearTimeout(backstop);
            abort.abort();
            if (graceExpired)
                void pump.catch(() => { });
            else
                await pump.catch(() => { });
        }
        const last = [...run.texts.values()].at(-1)?.messageID;
        const text = last
            ? [...run.texts.values()].filter((entry) => entry.messageID === last).map((entry) => entry.text).join("\n")
            : "";
        if (opts.interrupt?.aborted && !signal?.aborted) {
            return { finish: run.finish, text, interrupted: true };
        }
        const error = run.error ?? (signal?.aborted ? "aborted" : undefined);
        return {
            finish: run.finish,
            text,
            ...(error ? { error } : {}),
            ...(run.limit ? { limit: run.limit } : {}),
            ...(run.httpStatus !== undefined ? { httpStatus: run.httpStatus } : {}),
        };
    }
    async rotate() {
        const forked = await this.client.session.fork({
            sessionID: this.sessionID,
            directory: this.options.directory,
        }).catch(() => undefined);
        const info = forked?.data;
        if (!info || typeof info.id !== "string" || !info.id)
            return false;
        const rules = toRules(this.options.rules);
        if (rules.length && !(info.permission && info.permission.length)) {
            const updated = await this.client.session.update({
                sessionID: info.id,
                directory: this.options.directory,
                permission: rules,
            }).catch(() => undefined);
            if (!updated?.data)
                return false;
        }
        this.sessionID = info.id;
        return true;
    }
    totals() {
        const usage = zeroUsage();
        const spend = {};
        for (const message of this.messages.values()) {
            for (const key of USAGE_KEYS)
                usage[key] += message[key];
            spend[message.model] = (spend[message.model] ?? 0) + message.costUsd;
        }
        return {
            sessionID: this.sessionID,
            turns: this.rounds.size,
            calls: this.calls.size,
            usage,
            rejections: [...this.rejections],
            spend,
        };
    }
    // -------------------------------------------------------------- event reduction
    emit(event) {
        this.options.onEvent?.(event);
    }
    usage() {
        const usage = zeroUsage();
        for (const message of this.messages.values()) {
            for (const key of USAGE_KEYS)
                usage[key] += message[key];
        }
        return usage;
    }
    async handle(raw, run, model) {
        this.emit({ type: "raw", payload: raw });
        const props = payload(raw);
        const sessionID = str(props, "sessionID");
        if (sessionID !== undefined && sessionID !== this.sessionID)
            return;
        switch (raw.type) {
            case "message.part.updated":
                this.part(props, run);
                return;
            case "message.updated":
                this.message(props, run);
                return;
            case "permission.asked":
                await this.permission(props, run);
                return;
            case "question.asked":
                await this.question(props, run);
                return;
            case "session.error": {
                const error = props.error;
                run.error = messageOf(error);
                const httpStatus = statusOf(error);
                if (httpStatus !== undefined)
                    run.httpStatus = httpStatus;
                this.emit({ type: "error", message: run.error, ...(httpStatus !== undefined ? { httpStatus } : {}) });
                return;
            }
            case "session.status": {
                const status = props.status;
                if (!isRecord(status) || status.type !== "retry" || run.limit)
                    return;
                if (!isLimit(status, model.providerID))
                    return;
                const action = isRecord(status.action) ? status.action : undefined;
                const next = typeof status.next === "number" ? status.next : Date.now();
                run.limit = {
                    model: modelName(model),
                    reason: action ? str(action, "reason") : undefined,
                    message: (action ? str(action, "message") : undefined) ?? str(status, "message") ?? "provider limit",
                    next,
                };
                this.emit({ type: "limit", limit: run.limit });
                run.stop();
                return;
            }
            case "session.idle":
                run.idle = true;
                this.emit({ type: "idle" });
                return;
            default:
                return;
        }
    }
    part(props, run) {
        const part = props.part;
        if (!isRecord(part))
            return;
        const type = part.type;
        if (type === "text") {
            const id = str(part, "id");
            const messageID = str(part, "messageID");
            if (!id || !messageID)
                return;
            const text = str(part, "text") ?? "";
            run.texts.set(id, { messageID, text });
            this.emit({ type: "text", messageID, text });
            return;
        }
        if (type === "reasoning") {
            const id = str(part, "id");
            const messageID = str(part, "messageID");
            if (id && messageID)
                run.reasonings.set(id, { messageID, text: str(part, "text") ?? "" });
            return;
        }
        if (type !== "tool")
            return;
        const callID = str(part, "callID");
        if (!callID)
            return;
        const tool = str(part, "tool") ?? "";
        const state = isRecord(part.state) ? part.state : {};
        const input = isRecord(state.input) ? state.input : {};
        if (isRecord(state.input))
            run.toolInputs.set(callID, state.input);
        const status = str(state, "status");
        const messageID = str(part, "messageID") ?? "";
        if (status === "running") {
            if (run.runningTools.has(callID))
                return;
            run.runningTools.add(callID);
            this.emit({ type: "tool", turn: this.rounds.size, tool, input, status: "running" });
            return;
        }
        if (status !== "completed" && status !== "error")
            return;
        const error = str(state, "error");
        if (status === "error" && error?.startsWith(DENIED_PREFIX) && !this.calls.has(callID)) {
            this.rejections.push({ kind: "denied", permission: tool, what: describeCall(input) });
        }
        this.calls.add(callID);
        if (messageID)
            this.rounds.add(messageID);
        this.emit({
            type: "tool",
            turn: this.rounds.size,
            tool,
            input,
            status,
            ...(error ? { error } : {}),
        });
        if (tool === "finish" && status === "completed")
            run.finish = asReport(input);
    }
    message(props, run) {
        const info = props.info;
        if (!isRecord(info) || info.role !== "assistant")
            return;
        const id = str(info, "id");
        if (!id)
            return;
        const tokens = isRecord(info.tokens) ? info.tokens : {};
        const cache = isRecord(tokens.cache) ? tokens.cache : {};
        const failed = info.error;
        if (failed !== undefined) {
            run.error ??= messageOf(failed);
            const httpStatus = statusOf(failed);
            if (httpStatus !== undefined)
                run.httpStatus ??= httpStatus;
        }
        this.messages.set(id, {
            model: `${str(info, "providerID") ?? "?"}/${str(info, "modelID") ?? "?"}`,
            inputTokens: num(tokens, "input"),
            outputTokens: num(tokens, "output"),
            reasoningTokens: num(tokens, "reasoning"),
            cacheRead: num(cache, "read"),
            cacheWrite: num(cache, "write"),
            costUsd: num(info, "cost"),
        });
        this.emit({ type: "usage", usage: this.usage(), turns: this.rounds.size });
    }
    async question(props, run) {
        const requestID = str(props, "id");
        if (!requestID)
            return;
        const rawQuestions = Array.isArray(props.questions) ? props.questions : [];
        const questions = rawQuestions.flatMap((entry) => {
            if (!isRecord(entry))
                return [];
            const text = str(entry, "question");
            if (!text)
                return [];
            const options = Array.isArray(entry.options)
                ? entry.options.flatMap((option) => {
                    if (!isRecord(option))
                        return [];
                    const label = str(option, "label");
                    return label ? [label] : [];
                })
                : [];
            return [{ text, options }];
        });
        const stopped = run.stopped.promise;
        const ask = this.options.askQuestions;
        if (!ask || questions.length === 0 || run.stopped.resolved) {
            if (!ask && questions.length) {
                this.rejections.push({
                    kind: "asked",
                    permission: "question",
                    what: questions.map((question) => question.text).join(" / "),
                });
            }
            await this.rejectQuestion(requestID, run);
            return;
        }
        const answers = await Promise.race([
            ask(questions).catch(() => undefined),
            stopped.then(() => undefined),
        ]);
        if (answers === undefined || answers.length === 0) {
            await this.rejectQuestion(requestID, run);
            return;
        }
        const replied = await this.client.question.reply({
            requestID,
            directory: this.options.directory,
            answers: questions.map((_, index) => [answers[index] ?? ""]),
        }).catch((err) => ({ error: err }));
        if (replied.error) {
            run.error ??= `could not answer the worker's question: ${messageOf(replied.error)}`;
            run.idle = true;
        }
    }
    async rejectQuestion(requestID, run) {
        const rejected = await this.client.question.reject({
            requestID,
            directory: this.options.directory,
        }).catch((err) => ({ error: err }));
        if (rejected.error) {
            run.error ??= `could not reject the worker's question: ${messageOf(rejected.error)}`;
            run.idle = true;
        }
    }
    async permission(props, run) {
        const requestID = str(props, "id");
        if (!requestID)
            return;
        const permission = str(props, "permission") ?? "";
        const patterns = Array.isArray(props.patterns) ? props.patterns : [];
        const what = patterns.map(String).join(" ") || permission;
        const metadata = isRecord(props.metadata) ? props.metadata : {};
        const command = (str(metadata, "command")?.trim() || what).trim();
        const prefix = commandPrefix(command);
        const reject = async (message, record) => {
            if (record)
                this.rejections.push({ kind: "asked", permission, what });
            const replied = await this.client.permission.reply({
                requestID,
                directory: this.options.directory,
                reply: "reject",
                message,
            }).catch((err) => ({ error: err }));
            if (replied.error) {
                run.error ??= `could not reject a ${permission} permission request: ${messageOf(replied.error)}`;
                run.idle = true;
            }
        };
        const allowOnce = async () => {
            const replied = await this.client.permission.reply({
                requestID,
                directory: this.options.directory,
                reply: "once",
            }).catch((err) => ({ error: err }));
            if (replied.error) {
                run.error ??= `could not answer a ${permission} permission request: ${messageOf(replied.error)}`;
                run.idle = true;
            }
        };
        const ask = this.options.askPermission;
        if (permission !== "bash" || !ask || isHardDenied(command) || run.stopped.resolved) {
            await reject(rejectionMessage(what), true);
            return;
        }
        if (this.refusedCommands.has(command)) {
            await reject(REFUSED_MESSAGE, false);
            return;
        }
        const matchesPrefix = command === prefix || command.startsWith(`${prefix} `);
        if (this.allowedPrefixes.has(prefix) && matchesPrefix) {
            await allowOnce();
            return;
        }
        if (this.permissionAsks >= MAX_PERMISSION_ASKS) {
            await reject(rejectionMessage(what), true);
            return;
        }
        this.permissionAsks += 1;
        const toolRef = isRecord(props.tool) ? props.tool : {};
        const callID = str(toolRef, "callID");
        const call = callID ? run.toolInputs.get(callID) : undefined;
        const description = (call ? str(call, "description")?.trim() : undefined) || str(metadata, "description")?.trim();
        const step = this.options.step;
        const stepTitle = step?.title.trim().slice(0, 60);
        const title = description ??
            (step ? `${prefix} for step ${step.label}: ${stepTitle}` : command.split(/\s+/)[0] ?? command);
        const messageID = str(toolRef, "messageID");
        const said = messageID
            ? [...run.texts.values()].filter((entry) => entry.messageID === messageID).map((entry) => entry.text).join(" ")
            : "";
        const thought = said
            ? ""
            : messageID
                ? [...run.reasonings.values()].filter((entry) => entry.messageID === messageID).map((entry) => entry.text).join(" ")
                : "";
        const why = (said || thought).replace(/\s+/g, " ").trim().slice(0, 200) || "the worker gave no reason";
        const request = {
            permission,
            command,
            title,
            why,
            prefix,
            canAlwaysAllow: canAlwaysAllow(prefix),
        };
        const answer = await Promise.race([
            ask(request).catch(() => undefined),
            run.stopped.promise.then(() => undefined),
        ]);
        if (answer === "once") {
            await allowOnce();
        }
        else if (answer === "always") {
            this.allowedPrefixes.add(prefix);
            await allowOnce();
        }
        else if (answer === "reject") {
            this.refusedCommands.add(command);
            await reject(REFUSED_MESSAGE, false);
        }
        else {
            await reject(rejectionMessage(what), false);
        }
    }
}
/**
 * A retry that means a limit, not a blip: a Go account or free-tier limit, any
 * OpenRouter retry (its 429s), or a retry scheduled more than a minute out.
 */
function isLimit(status, providerID) {
    const action = isRecord(status.action) ? status.action : undefined;
    const reason = action ? str(action, "reason") : undefined;
    if (reason === "account_rate_limit" || reason === "free_tier_limit")
        return true;
    if (providerID === "openrouter")
        return true;
    const next = typeof status.next === "number" ? status.next : 0;
    return next - Date.now() > 60_000;
}
//# sourceMappingURL=session.js.map