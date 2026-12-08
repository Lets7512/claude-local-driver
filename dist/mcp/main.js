/**
 * Entry point for the bundled MCP server (`dist/mcp.mjs`). The CLI's `codex` command and the two
 * hook contexts use the same functions; this file only wires stdio start and a fatal error.
 */
import { serve } from "./index.js";
serve().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`claude-local-driver: ${message}\n`);
    process.exit(1);
});
//# sourceMappingURL=main.js.map