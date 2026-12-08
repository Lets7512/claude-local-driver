/**
 * `claude-local-driver allow`: the developer's opt-in for this repository.
 *
 * Non-interactive, so the plugin's user-only `/claude-local-driver:allow` command
 * can wrap it. Modes: every model (no flag), zero-retention only, or an explicit
 * list. The consent names the provider logged in now; a later switch asks again.
 */

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Consent, ProviderId } from "../domain.js";
import { consentGate, writeConsent } from "../consent/index.js";
import { renderConsent } from "../report/index.js";
import { detectProvider, LOGIN_COMMAND, providerLabel, usableProviders } from "../providers/index.js";
import { modelName, routeModels } from "../routing/index.js";
import { gitResult, projectRoot } from "../workspace/index.js";
import { ensureDir } from "../util/atomic.js";
import { redact } from "../util/text.js";
import type { CliContext } from "./index.js";

const USAGE = "usage: claude-local-driver allow [--zdr-only | --models <provider/model,…>]";

type AllowMode = Pick<Consent, "mode" | "models">;

/** Parse the flags; `undefined` means a usage error. */
function parseAllowArgs(args: string[]): AllowMode | undefined {
  if (args.length === 0) return { mode: "all" };
  if (args.length === 1 && args[0] === "--zdr-only") return { mode: "zdr-only" };
  if (args.length === 2 && args[0] === "--models") {
    const models = (args[1] ?? "")
      .split(",")
      .map((name) => name.trim())
      .filter((name) => name.length > 0);
    if (models.length > 0) return { mode: "models", models };
  }
  return undefined;
}

/**
 * Keep `.claude-local-driver/` out of `git status` through the repository-local
 * `.git/info/exclude`, never the tracked `.gitignore`. Already-ignored is a no-op.
 */
export function excludeStateDir(root: string): boolean {
  const ignored = gitResult(root, ["check-ignore", "-q", ".claude-local-driver"]);
  if (ignored.ok) return false;
  const file = join(root, ".git", "info", "exclude");
  ensureDir(join(root, ".git", "info"));
  const current = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (current.split(/\r?\n/).some((line) => line.trim() === ".claude-local-driver/")) return false;
  const prefix = current.length > 0 && !current.endsWith("\n") ? "\n" : "";
  appendFileSync(file, `${prefix}.claude-local-driver/\n`);
  return true;
}

/** The models the gate resolves to, one per line for the caller. */
export function gateLines(root: string, provider: ProviderId): string[] {
  const gate = consentGate(root, provider);
  if (gate.kind === "route") {
    return [`  models: ${routeModels(gate.route).map(modelName).join(", ")}`];
  }
  if (gate.kind === "fail") return [`! ${gate.reason}`];
  return renderConsent(gate.record).split("\n");
}

export function allow(args: string[], ctx: CliContext): number {
  const out = (line: string): void => {
    ctx.stdout.write(`${redact(line)}\n`);
  };
  const mode = parseAllowArgs(args);
  if (mode === undefined) {
    out(`✗ ${USAGE}`);
    return 1;
  }
  const provider = detectProvider(ctx.env);
  if (provider === undefined) {
    out(`✗ no worker provider; run ${LOGIN_COMMAND} first`);
    return 1;
  }
  const root = projectRoot(ctx.cwd);
  const consent: Consent = {
    ...mode,
    provider: provider.provider,
    approvedAt: new Date().toISOString(),
  };
  writeConsent(root, consent);
  const shown = mode.mode === "models" ? `${mode.models?.length ?? 0} model(s)` : `${mode.mode} models`;
  out(`✓ ${root}: code may go to ${providerLabel(provider.provider)} (${shown})`);
  // The same gate delegate runs, so what this prints is what jobs will run.
  for (const line of gateLines(root, provider.provider)) out(line);
  if (excludeStateDir(root)) {
    out("✓ .claude-local-driver/ added to .git/info/exclude (local, never committed)");
  }
  if (usableProviders(ctx.env).length === 0) {
    out(`! no provider is usable any more; run ${LOGIN_COMMAND}`);
  }
  return 0;
}
