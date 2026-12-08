export { LOGIN_COMMAND, NO_PROVIDER, PROVIDERS, providerLabel } from "./registry.js";
export type { ProviderDefinition } from "./registry.js";
export {
  authFile,
  detectProvider,
  localConfigured,
  ollamaConfigured,
  savedProviders,
  usableProviders,
} from "./detect.js";
