/**
 * Minimal, zero-dependency MCP JSON-RPC 2.0 server and stdio transport.
 *
 * Implements the server lifecycle (`initialize`, `notifications/initialized`, `ping`,
 * `tools/list`, `tools/call`, and `notifications/progress`) against the same `connect(transport)`
 * contract used by `@modelcontextprotocol/sdk`, so tests can still verify protocol compliance with
 * the official SDK `Client`, `InMemoryTransport`, and `StdioClientTransport`.
 */
import { isPlainObject } from "../config/index.js";
export class StdioServerTransport {
    stdin;
    stdout;
    onmessage;
    onerror;
    onclose;
    started = false;
    buffer = Buffer.alloc(0);
    constructor(stdin = process.stdin, stdout = process.stdout) {
        this.stdin = stdin;
        this.stdout = stdout;
    }
    onData = (chunk) => {
        const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        this.buffer = this.buffer.length === 0 ? bytes : Buffer.concat([this.buffer, bytes]);
        for (;;) {
            const nl = this.buffer.indexOf(0x0a);
            if (nl === -1)
                break;
            const line = this.buffer.subarray(0, nl).toString("utf8").replace(/\r$/, "");
            this.buffer = this.buffer.subarray(nl + 1);
            if (!line.trim())
                continue;
            try {
                const parsed = JSON.parse(line);
                if (isMessage(parsed))
                    this.onmessage?.(parsed);
                else
                    this.onerror?.(new Error("invalid JSON-RPC message"));
            }
            catch (err) {
                this.onerror?.(err instanceof Error ? err : new Error(String(err)));
            }
        }
    };
    onError = (err) => {
        this.onerror?.(err);
    };
    onEnd = () => {
        void this.close();
    };
    async start() {
        if (this.started)
            throw new Error("StdioServerTransport already started");
        this.started = true;
        this.stdin.on("data", this.onData);
        this.stdin.on("error", this.onError);
        this.stdin.on("end", this.onEnd);
    }
    async send(message) {
        const line = `${JSON.stringify(message)}\n`;
        await new Promise((resolve, reject) => {
            const ok = this.stdout.write(line, (err) => {
                if (err)
                    reject(err);
                else
                    resolve();
            });
            if (ok)
                resolve();
        });
    }
    async close() {
        this.stdin.off("data", this.onData);
        this.stdin.off("error", this.onError);
        this.stdin.off("end", this.onEnd);
        this.buffer = Buffer.alloc(0);
        this.onclose?.();
    }
}
function makeField(baseSchema, validate, optional = false) {
    return {
        jsonSchema: baseSchema,
        optional,
        parse(value, key) {
            if (value === undefined) {
                if (optional)
                    return undefined;
                throw new Error(`missing required field "${key}"`);
            }
            return validate(value, key);
        },
        optionalField() {
            return makeField(baseSchema, validate, true);
        },
        describe(text) {
            return makeField({ ...baseSchema, description: text }, validate, optional);
        },
    };
}
export const schema = {
    string(opts = {}) {
        const json = { type: "string" };
        if (opts.min !== undefined)
            json.minLength = opts.min;
        if (opts.max !== undefined)
            json.maxLength = opts.max;
        return makeField(json, (value, key) => {
            if (typeof value !== "string")
                throw new Error(`${key} must be a string`);
            if (opts.min !== undefined && value.length < opts.min) {
                throw new Error(`${key} must be at least ${opts.min} character(s)`);
            }
            if (opts.max !== undefined && value.length > opts.max) {
                throw new Error(`${key} must be at most ${opts.max} character(s)`);
            }
            return value;
        });
    },
    integer(opts = {}) {
        const json = { type: "integer" };
        const min = opts.positive ? 1 : opts.min;
        if (min !== undefined)
            json.minimum = min;
        if (opts.max !== undefined)
            json.maximum = opts.max;
        return makeField(json, (value, key) => {
            if (typeof value !== "number" || !Number.isInteger(value))
                throw new Error(`${key} must be an integer`);
            if (min !== undefined && value < min)
                throw new Error(`${key} must be >= ${min}`);
            if (opts.max !== undefined && value > opts.max)
                throw new Error(`${key} must be <= ${opts.max}`);
            return value;
        });
    },
    boolean() {
        return makeField({ type: "boolean" }, (value, key) => {
            if (typeof value !== "boolean")
                throw new Error(`${key} must be a boolean`);
            return value;
        });
    },
    enum(values) {
        return makeField({ type: "string", enum: [...values] }, (value, key) => {
            if (typeof value !== "string" || !values.includes(value)) {
                throw new Error(`${key} must be one of ${values.join(", ")}`);
            }
            return value;
        });
    },
};
const SUPPORTED_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"];
export class McpServer {
    info;
    options;
    tools = new Map();
    transport;
    inflight = new Map();
    pendingClientRequests = new Map();
    clientReqSeq = 0;
    constructor(info, options = {}) {
        this.info = info;
        this.options = options;
    }
    registerTool(name, config, handler) {
        this.tools.set(name, {
            name,
            description: config.description,
            fields: config.inputSchema,
            ...(config._meta === undefined ? {} : { meta: config._meta }),
            handler: (input, extra) => handler(input, extra),
        });
    }
    async connect(transport) {
        this.transport = transport;
        transport.onmessage = (message) => {
            void this.handle(message);
        };
        transport.onclose = () => {
            for (const controller of this.inflight.values())
                controller.abort();
            this.inflight.clear();
        };
        await transport.start();
    }
    async close() {
        for (const controller of this.inflight.values())
            controller.abort();
        this.inflight.clear();
        await this.transport?.close();
    }
    async send(message) {
        await this.transport?.send(message);
    }
    async handle(message) {
        if (message.method === undefined) {
            if (message.id !== undefined) {
                const pending = this.pendingClientRequests.get(message.id);
                if (pending) {
                    this.pendingClientRequests.delete(message.id);
                    if (message.error)
                        pending.reject(new Error(message.error.message));
                    else
                        pending.resolve(isPlainObject(message.result) ? message.result : {});
                }
            }
            return;
        }
        const id = message.id;
        // Notifications (no id) never send a response.
        if (id === undefined) {
            if (message.method === "notifications/cancelled") {
                const target = message.params?.requestId;
                if (typeof target === "string" || typeof target === "number") {
                    this.inflight.get(target)?.abort();
                }
            }
            return;
        }
        try {
            switch (message.method) {
                case "initialize": {
                    const requested = typeof message.params?.protocolVersion === "string" ? message.params.protocolVersion : "";
                    const protocolVersion = SUPPORTED_VERSIONS.includes(requested)
                        ? requested
                        : SUPPORTED_VERSIONS[0];
                    await this.send({
                        jsonrpc: "2.0",
                        id,
                        result: {
                            protocolVersion,
                            capabilities: { tools: { listChanged: true } },
                            serverInfo: this.info,
                            ...(this.options.instructions === undefined ? {} : { instructions: this.options.instructions }),
                        },
                    });
                    return;
                }
                case "ping": {
                    await this.send({ jsonrpc: "2.0", id, result: {} });
                    return;
                }
                case "tools/list": {
                    const tools = [...this.tools.values()].map((tool) => {
                        const properties = {};
                        const required = [];
                        for (const [key, field] of Object.entries(tool.fields)) {
                            properties[key] = field.jsonSchema;
                            if (!field.optional)
                                required.push(key);
                        }
                        return {
                            name: tool.name,
                            description: tool.description,
                            inputSchema: {
                                type: "object",
                                properties,
                                ...(required.length > 0 ? { required } : {}),
                                additionalProperties: false,
                            },
                            ...(tool.meta === undefined ? {} : { _meta: tool.meta }),
                        };
                    });
                    await this.send({ jsonrpc: "2.0", id, result: { tools } });
                    return;
                }
                case "tools/call": {
                    const name = typeof message.params?.name === "string" ? message.params.name : "";
                    const tool = this.tools.get(name);
                    if (!tool) {
                        await this.send({
                            jsonrpc: "2.0",
                            id,
                            error: { code: -32602, message: `Unknown tool: ${name}` },
                        });
                        return;
                    }
                    const rawArgs = message.params?.arguments;
                    const args = isPlainObject(rawArgs) ? rawArgs : rawArgs === undefined ? {} : undefined;
                    if (args === undefined) {
                        await this.send({
                            jsonrpc: "2.0",
                            id,
                            result: { isError: true, content: [{ type: "text", text: "Invalid tool arguments: expected an object" }] },
                        });
                        return;
                    }
                    const parsed = {};
                    try {
                        for (const [key, field] of Object.entries(tool.fields)) {
                            const value = field.parse(args[key], key);
                            if (value !== undefined)
                                parsed[key] = value;
                        }
                    }
                    catch (err) {
                        await this.send({
                            jsonrpc: "2.0",
                            id,
                            result: {
                                isError: true,
                                content: [{ type: "text", text: `Invalid arguments for ${name}: ${err.message}` }],
                            },
                        });
                        return;
                    }
                    const controller = new AbortController();
                    this.inflight.set(id, controller);
                    const rawMeta = isPlainObject(message.params?._meta) ? message.params._meta : undefined;
                    const progressToken = typeof rawMeta?.progressToken === "string" || typeof rawMeta?.progressToken === "number"
                        ? rawMeta.progressToken
                        : undefined;
                    const extra = {
                        ...(progressToken === undefined ? {} : { _meta: { progressToken } }),
                        signal: controller.signal,
                        sendNotification: (notification) => this.send({ jsonrpc: "2.0", method: notification.method, params: notification.params }),
                        elicit: async (params) => {
                            const reqId = `elicit-${++this.clientReqSeq}`;
                            const res = await new Promise((resolve, reject) => {
                                this.pendingClientRequests.set(reqId, { resolve, reject });
                                void this.send({
                                    jsonrpc: "2.0",
                                    id: reqId,
                                    method: "elicitation/create",
                                    params: { mode: params.mode ?? "form", message: params.message, requestedSchema: params.requestedSchema },
                                }).catch((err) => {
                                    this.pendingClientRequests.delete(reqId);
                                    reject(err);
                                });
                            });
                            const action = res.action === "accept" || res.action === "decline" || res.action === "cancel" ? res.action : "cancel";
                            return {
                                action,
                                ...(isPlainObject(res.content) ? { content: res.content } : {}),
                            };
                        },
                    };
                    try {
                        const result = await tool.handler(parsed, extra);
                        await this.send({ jsonrpc: "2.0", id, result });
                    }
                    catch (err) {
                        await this.send({
                            jsonrpc: "2.0",
                            id,
                            result: {
                                isError: true,
                                content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
                            },
                        });
                    }
                    finally {
                        this.inflight.delete(id);
                    }
                    return;
                }
                default: {
                    await this.send({
                        jsonrpc: "2.0",
                        id,
                        error: { code: -32601, message: `Method not found: ${message.method}` },
                    });
                }
            }
        }
        catch (err) {
            await this.send({
                jsonrpc: "2.0",
                id,
                error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
            });
        }
    }
}
function isMessage(value) {
    return isPlainObject(value) && value.jsonrpc === "2.0";
}
//# sourceMappingURL=protocol.js.map