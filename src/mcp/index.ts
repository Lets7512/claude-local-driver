/** The MCP transport's public surface: the server, its instructions, and stdio startup. */

export { serve, buildServer, type McpDeps, type ResearchContext, type ResearchFn, type ResearchInput } from "./server.js";
export { hostInstructions, instructions, type Host } from "./instructions.js";
export { McpServer, StdioServerTransport, schema, type Transport, type TransportMessage } from "./protocol.js";
