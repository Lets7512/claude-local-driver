/** Engine port: the OpenCode adapter, its generated config, and the binary resolver. */

export {
  DEFAULT_OPENCODE_PIN,
  OPENCODE_PIN,
  opencodeBinary,
  opencodeLaunch,
  platformPackages,
  tryOpencodeBinary,
} from "./binary.js";
export type { ResolveRequire } from "./binary.js";
export {
  FINISH_TOOL_SOURCE,
  RESEARCH_AGENT,
  RESEARCH_PROMPT,
  SECRETS_PLUGIN,
  WORKER_AGENT,
  WORKER_PROMPT,
  opencodeConfig,
  opencodeConfigHome,
  opencodeEnvironment,
  writeConfigDir,
} from "./config.js";
export type { OpencodeConfigInputs } from "./config.js";
export {
  ABORT_GRACE_MS,
  MAX_PERMISSION_ASKS,
  OpencodeSession,
  REFUSED_MESSAGE,
  createSession,
  finishReport,
  parseFinishBlock,
} from "./session.js";
export type { SessionDeps } from "./session.js";
export { OPENCODE_DB, createOpencodeEngine } from "./opencode.js";
export { PI_EXTENSION_SOURCE, createPiEngine, findPiBinary, writePiExtension, type PiEngine, type PiEngineOptions } from "./pi.js";
export { createHttpClient } from "./http-client.js";
export type {
  CreateClientImpl,
  FetchImpl,
  OpencodeEngine,
  OpencodeEngineOptions,
  SpawnImpl,
  SpawnOptions,
  SpawnedProcess,
} from "./opencode.js";
export type {
  SdkClient,
  SdkCreateSessionInput,
  SdkEvent,
  SdkEventStream,
  SdkPermissionReplyInput,
  SdkPermissionRule,
  SdkPromptInput,
  SdkQuestionReplyInput,
  SdkResult,
  SdkSessionInfo,
  SdkSubscribeOptions,
} from "./sdk-types.js";
