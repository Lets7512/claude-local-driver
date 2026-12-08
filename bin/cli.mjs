#!/usr/bin/env node
// CLI launcher: make sure the compiled entry and its dependencies exist, then run it.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureDeps } from "./ensure.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = join(ROOT, "dist", "cli", "main.js");
if (!existsSync(ENTRY)) {
  process.stderr.write("claude-local-driver: dist/cli/main.js is missing; reinstall the plugin\n");
  process.exit(1);
}
try {
  await ensureDeps();
} catch (err) {
  process.stderr.write(`claude-local-driver: ${err.message}\n`);
  process.exit(1);
}
await import(ENTRY);
