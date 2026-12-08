#!/usr/bin/env node
// tsc already emitted the plugin's JS. Drop declaration files and source maps from `dist` so a
// marketplace checkout stays small; keep the JS, which is what bin/*.mjs imports.
import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

let removed = 0;
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path);
    else if (name.endsWith(".d.ts") || name.endsWith(".d.ts.map") || name.endsWith(".js.map")) {
      rmSync(path);
      removed++;
    }
  }
}
walk("dist");
console.log(`dist ready (${removed} declaration/map files removed)`);
