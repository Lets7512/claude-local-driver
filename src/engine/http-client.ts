/**
 * Built-in HTTP + SSE client for OpenCode's server, implementing `SdkClient` with Node's built-in
 * `fetch` so running jobs never depends on `@opencode-ai/sdk` being installed.
 */

import { isRecord, type SdkClient, type SdkEvent, type SdkResult, type SdkSessionInfo } from "./sdk-types.js";

type RequestOpts = {
  method: "GET" | "POST" | "PATCH";
  path: string;
  query?: Record<string, string | undefined>;
  body?: unknown;
  signal?: AbortSignal;
};

async function parseError(response: Response): Promise<unknown> {
  const text = await response.text().catch(() => "");
  if (!text) return { statusCode: response.status, message: response.statusText };
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { statusCode: response.status, message: text };
  }
}

async function* readSse(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<SdkEvent> {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  const onAbort = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      if (signal?.aborted) break;
      const { done, value } = await reader.read();
      if (done) break;
      buffer += value.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      const chunks = buffer.split("\n\n");
      buffer = chunks.pop() ?? "";
      for (const chunk of chunks) {
        const dataLines: string[] = [];
        for (const line of chunk.split("\n")) {
          if (line.startsWith("data:")) dataLines.push(line.replace(/^data:\s*/, ""));
        }
        if (dataLines.length === 0) continue;
        const raw = dataLines.join("\n");
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          continue;
        }
        if (isRecord(parsed) && typeof parsed.type === "string") {
          yield parsed as SdkEvent;
        }
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}

export function createHttpClient(config: {
  baseUrl: string;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
}): SdkClient {
  const base = config.baseUrl.replace(/\/+$/, "");
  const baseHeaders = config.headers ?? {};
  const doFetch = config.fetchImpl ?? globalThis.fetch;

  const request = async <T>(opts: RequestOpts): Promise<SdkResult<T>> => {
    const url = new URL(`${base}${opts.path}`);
    if (opts.query) {
      for (const [key, value] of Object.entries(opts.query)) {
        if (value !== undefined && value !== "") url.searchParams.set(key, value);
      }
    }
    const headers: Record<string, string> = { ...baseHeaders };
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    try {
      const response = await doFetch(url.toString(), {
        method: opts.method,
        headers,
        ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
        ...(opts.signal === undefined ? {} : { signal: opts.signal }),
      });
      const contentType = response.headers.get("content-type") ?? "";
      if (contentType.includes("text/html")) {
        return { error: { message: "OpenCode server responded with HTML; unexpected server at URL" } };
      }
      if (!response.ok) return { error: await parseError(response) };
      if (response.status === 204 || response.headers.get("content-length") === "0") {
        return { data: {} as T };
      }
      const text = await response.text();
      return { data: (text ? JSON.parse(text) : {}) as T };
    } catch (err) {
      return { error: err instanceof Error ? { message: err.message } : err };
    }
  };

  return {
    session: {
      create: ({ directory, ...body }) =>
        request<SdkSessionInfo>({ method: "POST", path: "/session", query: { directory }, body }),
      promptAsync: ({ sessionID, directory, ...body }) =>
        request<unknown>({
          method: "POST",
          path: `/session/${encodeURIComponent(sessionID)}/prompt_async`,
          query: { directory },
          body,
        }),
      abort: ({ sessionID, directory }) =>
        request<unknown>({ method: "POST", path: `/session/${encodeURIComponent(sessionID)}/abort`, query: { directory } }),
      fork: ({ sessionID, directory, ...body }) =>
        request<SdkSessionInfo>({
          method: "POST",
          path: `/session/${encodeURIComponent(sessionID)}/fork`,
          query: { directory },
          body,
        }),
      update: ({ sessionID, directory, ...body }) =>
        request<SdkSessionInfo>({
          method: "PATCH",
          path: `/session/${encodeURIComponent(sessionID)}`,
          query: { directory },
          body,
        }),
    },
    event: {
      subscribe: async ({ directory }, options) => {
        const url = new URL(`${base}/event`);
        if (directory) url.searchParams.set("directory", directory);
        const response = await doFetch(url.toString(), {
          method: "GET",
          headers: { ...baseHeaders, accept: "text/event-stream" },
          ...(options?.signal === undefined ? {} : { signal: options.signal }),
        });
        if (!response.ok || !response.body) {
          throw new Error(`OpenCode event stream failed (${response.status})`);
        }
        return { stream: readSse(response.body, options?.signal) };
      },
    },
    permission: {
      reply: ({ requestID, directory, ...body }) =>
        request<unknown>({
          method: "POST",
          path: `/permission/${encodeURIComponent(requestID)}/reply`,
          query: { directory },
          body,
        }),
    },
    question: {
      reply: ({ requestID, directory, ...body }) =>
        request<unknown>({
          method: "POST",
          path: `/question/${encodeURIComponent(requestID)}/reply`,
          query: { directory },
          body,
        }),
      reject: ({ requestID, directory }) =>
        request<unknown>({
          method: "POST",
          path: `/question/${encodeURIComponent(requestID)}/reject`,
          query: { directory },
        }),
    },
    instance: {
      dispose: ({ directory }, options) =>
        request<unknown>({
          method: "POST",
          path: "/instance/dispose",
          query: { directory },
          ...(options?.signal === undefined ? {} : { signal: options.signal }),
        }),
    },
  };
}
