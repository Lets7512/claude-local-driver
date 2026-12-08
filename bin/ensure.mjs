#!/usr/bin/env node
// Install the two runtime dependencies once, then run the compiled CLI.
// A marketplace checkout has no node_modules; npm runs here, in the plugin folder, not in the
// user's project. Concurrent hooks share one lock so the install happens once.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const LOCK = join(ROOT, ".deps.lock");

function ready() {
  return existsSync(join(ROOT, "node_modules/zod/package.json")) &&
    existsSync(join(ROOT, "node_modules/@modelcontextprotocol/sdk/package.json")) &&
    existsSync(join(ROOT, "node_modules/@opencode-ai/sdk/package.json"));
}

export async function ensureDeps() {
  if (ready()) return;
  const deadline = Date.now() + 180_000;
  for (;;) {
    try {
      mkdirSync(LOCK);
      break;
    } catch {
      if (Date.now() > deadline) throw new Error("timed out waiting for the dependency install");
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  try {
    if (ready()) return;
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    const run = spawnSync(npm, ["install", "--omit=dev", "--no-audit", "--no-fund"], {
      cwd: ROOT,
      stdio: ["ignore", "ignore", "pipe"],
      encoding: "utf8",
      windowsHide: true,
    });
    if (run.status !== 0 && !ready()) {
      throw new Error(`could not install the driver's dependencies (${run.status}): ${(run.stderr || "").trim().split("\n").slice(-3).join(" ")}`);
    }
  } finally {
    rmSync(LOCK, { recursive: true, force: true });
  }
}
