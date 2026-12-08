/**
 * The structural subset of `@opencode-ai/sdk/v2` this adapter uses.
 *
 * The SDK is an optional runtime dependency loaded through `await import()`, so the
 * project must compile without it. Everything below describes only the calls and
 * payload fields the engine actually reads; nothing here is imported from the SDK.
 */

export type SdkPermissionRule = {
  permission: string;
  pattern: string;
  action: "allow" | "deny" | "ask";
};

export type SdkSessionInfo = {
  id: string;
  permission?: SdkPermissionRule[];
};

/** The SDK returns `{ data }` on success and `{ error }` on failure instead of throwing. */
export type SdkResult<T> = { data?: T; error?: unknown };

export type SdkEvent = {
  type: string;
  /** 1.x event payload; newer builds use `data`. The adapter reads whichever is present. */
  properties?: unknown;
  data?: unknown;
};

export type SdkEventStream = AsyncIterable<SdkEvent>;

export type SdkSubscribeOptions = { signal?: AbortSignal };

export type SdkCreateSessionInput = {
  directory?: string;
  agent?: string;
  title?: string;
  model?: { providerID: string; id: string; variant?: string };
  permission?: SdkPermissionRule[];
};

export type SdkPromptInput = {
  sessionID: string;
  directory?: string;
  parts: Array<{ type: "text"; text: string }>;
  agent?: string;
  model?: { providerID: string; modelID: string };
  variant?: string;
};

export type SdkPermissionReplyInput = {
  requestID: string;
  directory?: string;
  reply: "once" | "always" | "reject";
  message?: string;
};

export type SdkQuestionReplyInput = {
  requestID: string;
  directory?: string;
  answers?: string[][];
};

/** The narrow client surface a session needs; a fake in tests satisfies it. */
export type SdkClient = {
  session: {
    create(input: SdkCreateSessionInput): Promise<SdkResult<SdkSessionInfo>>;
    promptAsync(input: SdkPromptInput): Promise<SdkResult<unknown>>;
    abort(input: { sessionID: string; directory?: string }): Promise<unknown>;
    fork(input: { sessionID: string; directory?: string; messageID?: string }): Promise<SdkResult<SdkSessionInfo>>;
    update(input: {
      sessionID: string;
      directory?: string;
      permission?: SdkPermissionRule[];
    }): Promise<SdkResult<SdkSessionInfo>>;
  };
  event: {
    subscribe(
      input: { directory?: string },
      options?: SdkSubscribeOptions,
    ): Promise<{ stream: SdkEventStream }>;
  };
  permission: {
    reply(input: SdkPermissionReplyInput): Promise<SdkResult<unknown>>;
  };
  question: {
    reply(input: SdkQuestionReplyInput): Promise<SdkResult<unknown>>;
    reject(input: { requestID: string; directory?: string }): Promise<SdkResult<unknown>>;
  };
  instance?: {
    dispose(input: { directory?: string }, options?: { signal?: AbortSignal }): Promise<unknown>;
  };
};

/** The one object guard for raw SDK payloads; fields still narrow with `typeof`. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
