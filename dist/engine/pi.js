/**
 * The Pi engine: spawns `pi --mode rpc` directly in the job's worktree with
 * zero-session isolation, a generated extension for `finish` + `tool_call`
 * permission rules, and JSONL event streaming over stdin/stdout.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DriverError, } from "../domain.js";
import { existsSync as fsExists, readFileSync } from "node:fs";
import { localServer } from "../config/index.js";
import { modelName } from "../routing/index.js";
import { canAlwaysAllow, commandPrefix, isHardDenied, rejectionMessage } from "../permissions/index.js";
import { killProcessGroup } from "../util/platform.js";
import { RESEARCH_PROMPT, WORKER_PROMPT } from "./config.js";
/** Locate the `pi` binary on PATH or `~/.local/bin/pi`, or return undefined. */
export function findPiBinary(env = process.env) {
    const explicit = env.CLD_PI_BIN?.trim();
    if (explicit)
        return explicit;
    const cmd = process.platform === "win32" ? "where" : "which";
    const res = spawnSync(cmd, ["pi"], { encoding: "utf8", env, stdio: ["ignore", "pipe", "ignore"] });
    if (res.status === 0) {
        const first = res.stdout.trim().split(/\r?\n/)[0]?.trim();
        if (first)
            return first;
    }
    const local = join(env.HOME?.trim() || homedir(), ".local", "bin", process.platform === "win32" ? "pi.cmd" : "pi");
    return existsSync(local) ? local : undefined;
}
/**
 * Generated Pi extension loaded via `-e <path>`.
 * Registers the `finish` tool and enforces `CLD_PI_RULES` on `tool_call`.
 */
export const PI_EXTENSION_SOURCE = `export default function (pi) {
  let rules = [];
  try {
    rules = JSON.parse(process.env.CLD_PI_RULES || "[]");
  } catch {
    rules = [];
  }

  function globToRegex(pattern) {
    const escaped = pattern.replace(/[.+^$()|[\\]\\\\]/g, "\\\\$&").replace(/\\*/g, ".*").replace(/\\?/g, ".");
    return new RegExp("^" + escaped + "$");
  }

  function matchRule(permission, target) {
    let action = "allow";
    for (const r of rules) {
      if (r.permission === permission && (r.pattern === "*" || globToRegex(r.pattern).test(target))) {
        action = r.action;
      }
    }
    return action;
  }

  pi.registerTool({
    name: "finish",
    label: "Finish",
    description: "Report the completed task with summary, risks, review ranges, and optional repro command.",
    parameters: {
      type: "object",
      properties: {
        summary: { type: "string" },
        risks: { type: "array", items: { type: "string" } },
        review: { type: "array", items: { type: "string" } },
        missing: { type: "array", items: { type: "string" } },
        repro: { type: "string" },
        disagree: { type: "string" },
      },
      required: ["summary"],
    },
    async execute(_id, params) {
      return { content: [{ type: "text", text: "recorded" }], details: params };
    },
  });

  pi.on("tool_call", async (event, ctx) => {
    const name = String(event.toolName || "").toLowerCase();
    const input = event.input || {};
    if (name === "bash") {
      const cmd = String(input.command || "");
      const action = matchRule("bash", cmd);
      if (action === "deny") return { block: true, reason: "The user has specified a rule which prevents this command." };
      if (action === "ask") {
        const choice = await ctx.ui.select("Allow command: " + cmd.slice(0, 120), ["Allow once", "Always allow", "Refuse"]);
        if (choice === "Allow once" || choice === "Always allow") return undefined;
        return { block: true, reason: "the user refused this command; don't retry it or a variant" };
      }
      return undefined;
    }
    const path = String(input.path || input.filePath || input.file_path || "");
    if (!path) return undefined;
    const perm = name === "read" ? "read" : name === "edit" || name === "write" ? "edit" : name;
    const action = matchRule(perm, path);
    if (action === "deny") return { block: true, reason: "The user has specified a rule which prevents accessing " + path };
    return undefined;
  });
}
`;
export function writePiExtension(root) {
    const dir = join(root, ".claude-local-driver", "pi");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "worker-ext.mjs");
    writeFileSync(file, PI_EXTENSION_SOURCE, "utf8");
    return file;
}
function modelArg(model) {
    const base = modelName(model);
    return model.variant ? `${base}:${model.variant}` : base;
}
function emptyUsage() {
    return { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };
}
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function asStringArray(value) {
    return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}
function parseFinishArgs(raw) {
    if (!isRecord(raw) || typeof raw.summary !== "string")
        return undefined;
    return {
        summary: raw.summary,
        risks: asStringArray(raw.risks),
        review: asStringArray(raw.review),
        missing: asStringArray(raw.missing),
        ...(typeof raw.repro === "string" && raw.repro.trim() ? { repro: raw.repro.trim() } : {}),
        ...(typeof raw.disagree === "string" && raw.disagree.trim() ? { disagree: raw.disagree.trim() } : {}),
    };
}
class PiSession {
    id;
    proc;
    options;
    currentModel;
    turnCount = 0;
    callCount = 0;
    usage = emptyUsage();
    spend = {};
    rejections = [];
    reqCounter = 0;
    pendingResponses = new Map();
    activeTurn;
    closed = false;
    buffer = "";
    toolNames = new Map();
    toolInputs = new Map();
    constructor(id, proc, options) {
        this.id = id;
        this.proc = proc;
        this.options = options;
        this.currentModel = options.model;
        let stderrTail = "";
        proc.stderr?.on("data", (chunk) => {
            const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
            stderrTail = (stderrTail + text).slice(-2000);
        });
        proc.on("exit", (code) => {
            this.closed = true;
            const detail = stderrTail.trim() ? `: ${stderrTail.trim().split("\n").slice(-3).join(" | ")}` : "";
            for (const pending of this.pendingResponses.values()) {
                pending.reject(new Error(`pi exited (${code ?? "signal"})${detail}`));
            }
            this.pendingResponses.clear();
            if (this.activeTurn !== undefined) {
                const turn = this.activeTurn;
                this.activeTurn = undefined;
                if (turn.signal && turn.onAbort)
                    turn.signal.removeEventListener("abort", turn.onAbort);
                turn.resolve({
                    text: turn.text,
                    ...(turn.finish ? { finish: turn.finish } : {}),
                    ...(turn.error ? { error: turn.error } : turn.interrupted ? {} : { error: `pi exited (${code ?? "signal"})${detail}` }),
                    ...(turn.httpStatus !== undefined ? { httpStatus: turn.httpStatus } : {}),
                    ...(turn.limit ? { limit: turn.limit } : {}),
                    ...(turn.interrupted ? { interrupted: true } : {}),
                });
            }
        });
        proc.stdout.on("data", (chunk) => {
            this.buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
            for (;;) {
                const idx = this.buffer.indexOf("\n");
                if (idx === -1)
                    break;
                const line = this.buffer.slice(0, idx).replace(/\r$/, "");
                this.buffer = this.buffer.slice(idx + 1);
                if (line.trim().length > 0)
                    this.handleLine(line);
            }
        });
        proc.on("exit", (code) => {
            this.closed = true;
            for (const pending of this.pendingResponses.values()) {
                pending.reject(new Error(`pi exited (${code ?? "signal"})`));
            }
            this.pendingResponses.clear();
            if (this.activeTurn !== undefined) {
                const turn = this.activeTurn;
                this.activeTurn = undefined;
                if (turn.signal && turn.onAbort)
                    turn.signal.removeEventListener("abort", turn.onAbort);
                turn.resolve({
                    text: turn.text,
                    ...(turn.finish ? { finish: turn.finish } : {}),
                    ...(turn.error ? { error: turn.error } : turn.interrupted ? {} : { error: `pi exited (${code ?? "signal"})` }),
                    ...(turn.httpStatus !== undefined ? { httpStatus: turn.httpStatus } : {}),
                    ...(turn.limit ? { limit: turn.limit } : {}),
                    ...(turn.interrupted ? { interrupted: true } : {}),
                });
            }
        });
        proc.on("error", (err) => {
            this.closed = true;
            for (const pending of this.pendingResponses.values())
                pending.reject(err);
            this.pendingResponses.clear();
            if (this.activeTurn !== undefined) {
                const turn = this.activeTurn;
                this.activeTurn = undefined;
                turn.resolve({ text: turn.text, error: err.message });
            }
        });
    }
    send(payload) {
        if (this.closed)
            return;
        this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
    }
    request(command) {
        if (this.closed)
            return Promise.reject(new Error("pi session is closed"));
        const id = `req-${++this.reqCounter}`;
        return new Promise((resolve, reject) => {
            this.pendingResponses.set(id, { resolve, reject });
            this.send({ id, ...command });
        });
    }
    emit(event) {
        try {
            this.options.onEvent?.(event);
        }
        catch {
            // Event listeners never crash the session.
        }
    }
    handleLine(line) {
        let msg;
        try {
            msg = JSON.parse(line);
        }
        catch {
            return;
        }
        if (!isRecord(msg))
            return;
        this.emit({ type: "raw", payload: msg });
        const type = typeof msg.type === "string" ? msg.type : "";
        if (type === "response" && typeof msg.id === "string") {
            const pending = this.pendingResponses.get(msg.id);
            if (pending) {
                this.pendingResponses.delete(msg.id);
                if (msg.success === false)
                    pending.reject(new Error(typeof msg.error === "string" ? msg.error : "pi command failed"));
                else
                    pending.resolve(msg);
            }
            return;
        }
        if (type === "extension_ui_request") {
            void this.handleUiRequest(msg);
            return;
        }
        if (type === "turn_start") {
            this.turnCount += 1;
            return;
        }
        if (type === "tool_execution_start") {
            const callId = typeof msg.toolCallId === "string" ? msg.toolCallId : "";
            const tool = typeof msg.toolName === "string" ? msg.toolName : "";
            const args = isRecord(msg.args) ? msg.args : {};
            if (callId) {
                this.toolNames.set(callId, tool);
                this.toolInputs.set(callId, args);
            }
            this.callCount += 1;
            if (tool.toLowerCase() === "finish" && this.activeTurn) {
                const parsed = parseFinishArgs(args);
                if (parsed)
                    this.activeTurn.finish = parsed;
            }
            this.emit({ type: "tool", turn: Math.max(1, this.turnCount), tool, input: args, status: "running" });
            return;
        }
        if (type === "tool_execution_end") {
            const callId = typeof msg.toolCallId === "string" ? msg.toolCallId : "";
            const tool = typeof msg.toolName === "string" ? msg.toolName : (this.toolNames.get(callId) ?? "");
            const args = this.toolInputs.get(callId) ?? {};
            const isError = msg.isError === true;
            const errText = isError && isRecord(msg.result) && Array.isArray(msg.result.content)
                ? String(msg.result.content[0]?.text ?? "tool error")
                : undefined;
            this.emit({
                type: "tool",
                turn: Math.max(1, this.turnCount),
                tool,
                input: args,
                status: isError ? "error" : "completed",
                ...(errText !== undefined ? { error: errText } : {}),
            });
            return;
        }
        if (type === "message_end" && isRecord(msg.message) && msg.message.role === "assistant") {
            const m = msg.message;
            if (Array.isArray(m.content) && this.activeTurn) {
                for (const part of m.content) {
                    if (isRecord(part) && part.type === "text" && typeof part.text === "string") {
                        this.activeTurn.text = part.text;
                        this.emit({ type: "text", messageID: typeof m.id === "string" ? m.id : "", text: part.text });
                    }
                }
            }
            if (isRecord(m.usage)) {
                const u = m.usage;
                const input = typeof u.input === "number" ? u.input : 0;
                const output = typeof u.output === "number" ? u.output : 0;
                const cacheRead = typeof u.cacheRead === "number" ? u.cacheRead : 0;
                const cacheWrite = typeof u.cacheWrite === "number" ? u.cacheWrite : 0;
                const costObj = isRecord(u.cost) ? u.cost : undefined;
                const cost = typeof costObj?.total === "number" ? costObj.total : 0;
                this.usage.inputTokens += input;
                this.usage.outputTokens += output;
                this.usage.cacheRead += cacheRead;
                this.usage.cacheWrite += cacheWrite;
                this.usage.costUsd += cost;
                const key = modelName(this.currentModel);
                this.spend[key] = (this.spend[key] ?? 0) + cost;
                this.emit({ type: "usage", usage: { ...this.usage }, turns: this.turnCount });
            }
            if (m.stopReason === "error" && typeof m.errorMessage === "string" && this.activeTurn) {
                this.activeTurn.error = m.errorMessage;
                const statusMatch = /\b(429|5\d\d)\b/.exec(m.errorMessage);
                if (statusMatch)
                    this.activeTurn.httpStatus = Number(statusMatch[1]);
                this.emit({ type: "error", message: m.errorMessage, ...(this.activeTurn.httpStatus ? { httpStatus: this.activeTurn.httpStatus } : {}) });
            }
            return;
        }
        if (type === "agent_settled" || type === "agent_end") {
            this.emit({ type: "idle" });
            if (this.activeTurn !== undefined && type === "agent_settled") {
                const turn = this.activeTurn;
                this.activeTurn = undefined;
                if (turn.signal && turn.onAbort)
                    turn.signal.removeEventListener("abort", turn.onAbort);
                turn.resolve({
                    text: turn.text,
                    ...(turn.finish ? { finish: turn.finish } : {}),
                    ...(turn.error ? { error: turn.error } : {}),
                    ...(turn.httpStatus !== undefined ? { httpStatus: turn.httpStatus } : {}),
                    ...(turn.limit ? { limit: turn.limit } : {}),
                    ...(turn.interrupted ? { interrupted: true } : {}),
                });
            }
        }
    }
    async handleUiRequest(msg) {
        const id = typeof msg.id === "string" ? msg.id : "";
        const method = typeof msg.method === "string" ? msg.method : "";
        const title = typeof msg.title === "string" ? msg.title : "";
        if (!id)
            return;
        if (method === "select" && title.startsWith("Allow command: ")) {
            const command = title.slice("Allow command: ".length);
            if (isHardDenied(command)) {
                this.rejections.push({ kind: "denied", permission: "bash", what: command });
                this.send({ type: "extension_ui_response", id, value: "Refuse" });
                return;
            }
            if (!this.options.askPermission) {
                this.rejections.push({ kind: "asked", permission: "bash", what: command });
                this.send({ type: "extension_ui_response", id, value: "Refuse" });
                return;
            }
            const prefix = commandPrefix(command);
            const answer = await this.options.askPermission({
                permission: "bash",
                command,
                title: `Run ${prefix || command}`,
                why: rejectionMessage(command),
                prefix,
                canAlwaysAllow: canAlwaysAllow(command),
            });
            const value = answer === "once" ? "Allow once" : answer === "always" ? "Always allow" : "Refuse";
            if (answer === "reject")
                this.rejections.push({ kind: "asked", permission: "bash", what: command });
            this.send({ type: "extension_ui_response", id, value });
            return;
        }
        this.send({ type: "extension_ui_response", id, cancelled: true });
    }
    async prompt(text, opts) {
        if (this.closed)
            return { text: "", error: "pi session is closed" };
        if (opts?.model && modelName(opts.model) !== modelName(this.currentModel)) {
            await this.rotate(opts.model);
        }
        const signal = opts?.signal ?? opts?.abort;
        if (signal?.aborted)
            return { text: "", interrupted: true };
        return new Promise((resolve) => {
            const onAbort = () => {
                if (this.activeTurn)
                    this.activeTurn.interrupted = true;
                this.send({ type: "abort" });
            };
            this.activeTurn = { resolve, text: "", signal, onAbort };
            signal?.addEventListener("abort", onAbort, { once: true });
            void this.request({ type: "prompt", message: text })
                .then((res) => {
                const data = isRecord(res.data) ? res.data : undefined;
                if (data?.disposition === "handled" && this.activeTurn) {
                    const turn = this.activeTurn;
                    this.activeTurn = undefined;
                    if (signal)
                        signal.removeEventListener("abort", onAbort);
                    turn.resolve({ text: turn.text });
                }
            })
                .catch((err) => {
                if (this.activeTurn) {
                    const turn = this.activeTurn;
                    this.activeTurn = undefined;
                    if (signal)
                        signal.removeEventListener("abort", onAbort);
                    turn.resolve({ text: turn.text, error: err.message });
                }
            });
        });
    }
    async rotate(model) {
        if (!model) {
            try {
                await this.request({ type: "new_session" });
                return true;
            }
            catch {
                return false;
            }
        }
        try {
            await this.request({ type: "set_model", provider: model.providerID, modelId: model.id });
            this.currentModel = model;
            return true;
        }
        catch {
            return false;
        }
    }
    totals() {
        return {
            sessionID: this.id,
            turns: this.turnCount,
            calls: this.callCount,
            usage: { ...this.usage },
            rejections: [...this.rejections],
            spend: { ...this.spend },
        };
    }
    close() {
        if (this.closed)
            return;
        this.closed = true;
        try {
            this.proc.stdin.end();
        }
        catch {
            // Ignore closed stdin.
        }
        if (this.proc.pid)
            killProcessGroup(this.proc.pid);
    }
}
export async function createPiEngine(options) {
    const env = options.env ?? process.env;
    const binary = options.binary ?? findPiBinary(env);
    if (binary === undefined) {
        throw new DriverError("ENGINE_UNAVAILABLE", "pi coding agent binary not found on PATH or ~/.local/bin/pi");
    }
    const extPath = writePiExtension(options.root);
    const local = options.provider.provider === "local" ? localServer(env) : undefined;
    let localAgentDir;
    let localKey;
    if (local !== undefined) {
        localAgentDir = join(options.root, ".claude-local-driver", "pi-agent");
        mkdirSync(localAgentDir, { recursive: true });
        localKey = local.api_key_file && fsExists(local.api_key_file)
            ? readFileSync(local.api_key_file, "utf8").trim()
            : local.api_key_env
                ? env[local.api_key_env]?.trim()
                : undefined;
        writeFileSync(join(localAgentDir, "models.json"), `${JSON.stringify({
            providers: {
                local: {
                    baseUrl: local.base_url,
                    api: "openai-completions",
                    apiKey: localKey || "local",
                    models: [{ id: local.model }],
                },
            },
        }, null, 2)}\n`, "utf8");
    }
    const spawnImpl = options.spawn ??
        ((command, args, opts) => spawn(command, args, { ...opts, detached: process.platform !== "win32" }));
    const sessions = new Map();
    let seq = 0;
    return {
        async start(sessionOpts) {
            const id = `pi_${++seq}`;
            const tools = sessionOpts.agent === "research" ? "read,grep,find,ls,bash" : "read,bash,edit,write";
            const systemPrompt = sessionOpts.agent === "research" ? RESEARCH_PROMPT : WORKER_PROMPT;
            const args = [
                "--mode",
                "rpc",
                "--no-session",
                "--no-extensions",
                "--no-skills",
                "--no-mcp",
                "--no-themes",
                "--no-context-files",
                "--offline",
                "-e",
                extPath,
                "--model",
                modelArg(sessionOpts.model),
                "--tools",
                tools,
                "--append-system-prompt",
                systemPrompt,
            ];
            const proc = spawnImpl(binary, args, {
                cwd: sessionOpts.directory,
                stdio: ["pipe", "pipe", "pipe"],
                env: {
                    ...env,
                    CLD_PI_RULES: JSON.stringify(sessionOpts.rules),
                    ...(localAgentDir ? { PI_CODING_AGENT_DIR: localAgentDir } : {}),
                },
                windowsHide: true,
            });
            const session = new PiSession(id, proc, sessionOpts);
            sessions.set(sessionOpts.directory, session);
            return session;
        },
        async release(directory) {
            const session = sessions.get(directory);
            if (session) {
                sessions.delete(directory);
                session.close();
            }
        },
        hold() {
            return () => undefined;
        },
        stop() {
            for (const session of sessions.values())
                session.close();
            sessions.clear();
        },
    };
}
//# sourceMappingURL=pi.js.map