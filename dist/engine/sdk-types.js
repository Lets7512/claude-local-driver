/**
 * The structural subset of `@opencode-ai/sdk/v2` this adapter uses.
 *
 * The SDK is an optional runtime dependency loaded through `await import()`, so the
 * project must compile without it. Everything below describes only the calls and
 * payload fields the engine actually reads; nothing here is imported from the SDK.
 */
/** The one object guard for raw SDK payloads; fields still narrow with `typeof`. */
export function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
//# sourceMappingURL=sdk-types.js.map