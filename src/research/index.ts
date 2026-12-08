/** Research module barrel: brief parsing, citation validation, and the runner. */

export { BRIEF_FORMAT, research, unlandedJobs } from "./run.js";
export type { ResearchContext, ResearchInput } from "./run.js";
export { capWords, parseAnswer, verifyRepro } from "./parse.js";
export type { Answer, Confidence } from "./parse.js";
export { collectRefs, refTokens, resolveScope } from "./refs.js";
export type { RefToken, ScopeResolution } from "./refs.js";
