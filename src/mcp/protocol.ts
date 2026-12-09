/**
 * Minimal, zero-dependency MCP JSON-RPC 2.0 server and stdio transport.
 *
 * Implements the server lifecycle (`initialize`, `notifications/initialized`, `ping`,
 * `tools/list`, `tools/call`, and `notifications/progress`) against the same `connect(transport)`
 * contract used by `@modelcontextprotocol/sdk`, so tests can still verify protocol compliance with
 * the official SDK `Client`, `InMemoryTransport`, and `StdioClientTransport`.
 */

import { isPlainObject } from "../config/index.js";

export type TransportMessage = {
  jsonrpc: "2.0";
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

export interface Transport {
  onmessage?: (message: TransportMessage) => void;
  onerror?: (error: Error) => void;
  onclose?: () => void;
  start(): Promise<void>;
  send(message: TransportMessage): Promise<void>;
  close(): Promise<void>;
}

export class StdioServerTransport implements Transport {
  onmessage?: (message: TransportMessage) => void;
  onerror?: (error: Error) => void;
  onclose?: () => void;

  private started = false;
  private buffer: Buffer = Buffer.alloc(0);

  constructor(
    private readonly stdin: NodeJS.ReadableStream = process.stdin,
    private readonly stdout: NodeJS.WritableStream = process.stdout,
  ) {}

  private readonly onData = (chunk: Buffer | string): void => {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    this.buffer = this.buffer.length === 0 ? bytes : Buffer.concat([this.buffer, bytes]);
    for (;;) {
      const nl = this.buffer.indexOf(0x0a);
      if (nl === -1) break;
      const line = this.buffer.subarray(0, nl).toString("utf8").replace(/\r$/, "");
      this.buffer = this.buffer.subarray(nl + 1);
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as unknown;
        if (isMessage(parsed)) this.onmessage?.(parsed);
        else this.onerror?.(new Error("invalid JSON-RPC message"));
      } catch (err) {
        this.onerror?.(err instanceof Error ? err : new Error(String(err)));
      }
    }
  };

  private readonly onError = (err: Error): void => {
    this.onerror?.(err);
  };

  private readonly onEnd = (): void => {
    void this.close();
  };

  async start(): Promise<void> {
    if (this.started) throw new Error("StdioServerTransport already started");
    this.started = true;
    this.stdin.on("data", this.onData);
    this.stdin.on("error", this.onError);
    this.stdin.on("end", this.onEnd);
  }

  async send(message: TransportMessage): Promise<void> {
    const line = `${JSON.stringify(message)}\n`;
    await new Promise<void>((resolve, reject) => {
      const ok = this.stdout.write(line, (err) => {
        if (err) reject(err);
        else resolve();
      });
      if (ok) resolve();
    });
  }

  async close(): Promise<void> {
    this.stdin.off("data", this.onData);
    this.stdin.off("error", this.onError);
    this.stdin.off("end", this.onEnd);
    this.buffer = Buffer.alloc(0);
    this.onclose?.();
  }
}

// ---------------------------------------------------------------- lightweight schema descriptors

export type FieldCheck<T> = {
  readonly jsonSchema: Record<string, unknown>;
  readonly optional: boolean;
  parse(value: unknown, key: string): T;
  optionalField(): FieldCheck<T | undefined>;
  describe(text: string): FieldCheck<T>;
};

function makeField<T>(
  baseSchema: Record<string, unknown>,
  validate: (value: unknown, key: string) => T,
  optional = false,
): FieldCheck<T> {
  return {
    jsonSchema: baseSchema,
    optional,
    parse(value, key) {
      if (value === undefined) {
        if (optional) return undefined as T;
        throw new Error(`missing required field "${key}"`);
      }
      return validate(value, key);
    },
    optionalField() {
      return makeField<T | undefined>(baseSchema, validate, true);
    },
    describe(text) {
      return makeField({ ...baseSchema, description: text }, validate, optional);
    },
  };
}

export const schema = {
  string(opts: { min?: number; max?: number } = {}): FieldCheck<string> {
    const json: Record<string, unknown> = { type: "string" };
    if (opts.min !== undefined) json.minLength = opts.min;
    if (opts.max !== undefined) json.maxLength = opts.max;
    return makeField<string>(json, (value, key) => {
      if (typeof value !== "string") throw new Error(`${key} must be a string`);
      if (opts.min !== undefined && value.length < opts.min) {
        throw new Error(`${key} must be at least ${opts.min} character(s)`);
      }
      if (opts.max !== undefined && value.length > opts.max) {
        throw new Error(`${key} must be at most ${opts.max} character(s)`);
      }
      return value;
    });
  },
  integer(opts: { min?: number; max?: number; positive?: boolean } = {}): FieldCheck<number> {
    const json: Record<string, unknown> = { type: "integer" };
    const min = opts.positive ? 1 : opts.min;
    if (min !== undefined) json.minimum = min;
    if (opts.max !== undefined) json.maximum = opts.max;
    return makeField<number>(json, (value, key) => {
      if (typeof value !== "number" || !Number.isInteger(value)) throw new Error(`${key} must be an integer`);
      if (min !== undefined && value < min) throw new Error(`${key} must be >= ${min}`);
      if (opts.max !== undefined && value > opts.max) throw new Error(`${key} must be <= ${opts.max}`);
      return value;
    });
  },
  boolean(): FieldCheck<boolean> {
    return makeField<boolean>({ type: "boolean" }, (value, key) => {
      if (typeof value !== "boolean") throw new Error(`${key} must be a boolean`);
      return value;
    });
  },
  enum<const Values extends readonly string[]>(values: Values): FieldCheck<Values[number]> {
    return makeField<Values[number]>({ type: "string", enum: [...values] }, (value, key) => {
      if (typeof value !== "string" || !values.includes(value)) {
        throw new Error(`${key} must be one of ${values.join(", ")}`);
      }
      return value as Values[number];
    });
  },
};

export type InferFields<Shape extends Record<string, FieldCheck<unknown>>> = {
  [K in keyof Shape]: Shape[K] extends FieldCheck<infer V> ? V : never;
};

// ---------------------------------------------------------------- MCP server

export type ToolNotification = {
  method: string;
  params?: Record<string, unknown>;
};

export type ElicitationResult = {
  action: "accept" | "decline" | "cancel";
  content?: Record<string, unknown>;
};

export type ToolExtra = {
  _meta?: { progressToken?: string | number };
  signal?: AbortSignal;
  sendNotification: (notification: ToolNotification) => Promise<void>;
  elicit?: (params: {
    mode?: "form";
    message: string;
    requestedSchema: Record<string, unknown>;
  }) => Promise<ElicitationResult>;
};
export type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
};

type RegisteredTool = {
  name: string;
  description: string;
  fields: Record<string, FieldCheck<unknown>>;
  meta?: Record<string, unknown>;
  handler: (input: Record<string, unknown>, extra: ToolExtra) => Promise<ToolResult>;
};

const SUPPORTED_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"] as const;

export class McpServer {
  private readonly tools = new Map<string, RegisteredTool>();
  private transport: Transport | undefined;
  private readonly inflight = new Map<string | number, AbortController>();
  private readonly pendingClientRequests = new Map<
    string | number,
    { resolve: (res: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();
  private clientReqSeq = 0;
  constructor(
    private readonly info: { name: string; version: string },
    private readonly options: { instructions?: string } = {},
  ) {}

  registerTool<Shape extends Record<string, FieldCheck<unknown>>>(
    name: string,
    config: { description: string; inputSchema: Shape; _meta?: Record<string, unknown> },
    handler: (input: InferFields<Shape>, extra: ToolExtra) => Promise<ToolResult>,
  ): void {
    this.tools.set(name, {
      name,
      description: config.description,
      fields: config.inputSchema,
      ...(config._meta === undefined ? {} : { meta: config._meta }),
      handler: (input, extra) => handler(input as InferFields<Shape>, extra),
    });
  }

  async connect(transport: Transport): Promise<void> {
    this.transport = transport;
    transport.onmessage = (message) => {
      void this.handle(message);
    };
    transport.onclose = () => {
      for (const controller of this.inflight.values()) controller.abort();
      this.inflight.clear();
    };
    await transport.start();
  }

  async close(): Promise<void> {
    for (const controller of this.inflight.values()) controller.abort();
    this.inflight.clear();
    await this.transport?.close();
  }

  private async send(message: TransportMessage): Promise<void> {
    await this.transport?.send(message);
  }

  private async handle(message: TransportMessage): Promise<void> {
    if (message.method === undefined) {
      if (message.id !== undefined) {
        const pending = this.pendingClientRequests.get(message.id);
        if (pending) {
          this.pendingClientRequests.delete(message.id);
          if (message.error) pending.reject(new Error(message.error.message));
          else pending.resolve(isPlainObject(message.result) ? message.result : {});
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
          const protocolVersion = (SUPPORTED_VERSIONS as readonly string[]).includes(requested)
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
            const properties: Record<string, unknown> = {};
            const required: string[] = [];
            for (const [key, field] of Object.entries(tool.fields)) {
              properties[key] = field.jsonSchema;
              if (!field.optional) required.push(key);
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
          const parsed: Record<string, unknown> = {};
          try {
            for (const [key, field] of Object.entries(tool.fields)) {
              const value = field.parse(args[key], key);
              if (value !== undefined) parsed[key] = value;
            }
          } catch (err) {
            await this.send({
              jsonrpc: "2.0",
              id,
              result: {
                isError: true,
                content: [{ type: "text", text: `Invalid arguments for ${name}: ${(err as Error).message}` }],
              },
            });
            return;
          }
          const controller = new AbortController();
          this.inflight.set(id, controller);
          const rawMeta = isPlainObject(message.params?._meta) ? message.params._meta : undefined;
          const progressToken =
            typeof rawMeta?.progressToken === "string" || typeof rawMeta?.progressToken === "number"
              ? rawMeta.progressToken
              : undefined;
          const extra: ToolExtra = {
            ...(progressToken === undefined ? {} : { _meta: { progressToken } }),
            signal: controller.signal,
            sendNotification: (notification) =>
              this.send({ jsonrpc: "2.0", method: notification.method, params: notification.params }),
            elicit: async (params) => {
              const reqId = `elicit-${++this.clientReqSeq}`;
              const res = await new Promise<Record<string, unknown>>((resolve, reject) => {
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
          } catch (err) {
            await this.send({
              jsonrpc: "2.0",
              id,
              result: {
                isError: true,
                content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
              },
            });
          } finally {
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
    } catch (err) {
      await this.send({
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
      });
    }
  }
}

function isMessage(value: unknown): value is TransportMessage {
  return isPlainObject(value) && value.jsonrpc === "2.0";
}
