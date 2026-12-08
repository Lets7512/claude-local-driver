/**
 * `claude-local-driver status`: a read-only report of the provider, this repository's
 * consent, jobs, storage and tracked spend. Non-interactive so a skill can wrap it.
 */

import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Consent, JobRecord, ProviderId } from "../domain.js";
import { loadConfig } from "../config/index.js";
import { modelWarnings, presetHere, readConsent, routeMoved } from "../consent/index.js";
import { detectProvider, LOGIN_COMMAND, providerLabel } from "../providers/index.js";
import { records } from "../jobs/index.js";
import { renderJob } from "../report/index.js";
import { spendWindows } from "../routing/index.js";
import { isAlive } from "../util/platform.js";
import { redact } from "../util/text.js";
import { projectRoot } from "../workspace/index.js";
import type { CliContext } from "./index.js";

const RECENT = 5;
const KB = 1024;
const MB = 1024 * KB;
const GB = 1024 * MB;

/** One human sentence describing what a consent record covers. */
export function describeConsent(consent: Consent): string {
  if (consent.mode === "models") return `only ${consent.models?.join(", ") ?? "no model"}`;
  if (consent.mode === "zdr-only") return "zero-retention upstreams only";
  return "all models";
}

function humanBytes(bytes: number): string {
  if (bytes >= GB) return `${(bytes / GB).toFixed(1)} GB`;
  if (bytes >= MB) return `${(bytes / MB).toFixed(1)} MB`;
  return `${(bytes / KB).toFixed(1)} KB`;
}

function stateIds(dir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.filter((name) => {
    if (!/^[jr][0-9a-z]{4}$/.test(name)) return false;
    try {
      return lstatSync(join(dir, name)).isDirectory();
    } catch {
      return false;
    }
  });
}

/** Bytes of a tree, never following a symlink (a worktree links dependency directories). */
export function treeBytes(path: string): number {
  let info: ReturnType<typeof lstatSync>;
  try {
    info = lstatSync(path);
  } catch {
    return 0;
  }
  if (info.isSymbolicLink()) return 0;
  if (info.isFile()) return info.size;
  if (!info.isDirectory()) return 0;
  let total = 0;
  let names: string[];
  try {
    names = readdirSync(path);
  } catch {
    return 0;
  }
  for (const name of names) total += treeBytes(join(path, name));
  return total;
}

/** `storage: 12.3 MB in .claude-local-driver (4 job folders, 2 worktrees)`. */
export function storageLine(root: string): string {
  const state = join(root, ".claude-local-driver");
  const jobs = join(state, "jobs");
  const trees = join(state, "worktrees");
  const bytes = treeBytes(jobs) + treeBytes(trees);
  const hint = bytes > GB ? " · run: claude-local-driver clean" : "";
  return `storage: ${humanBytes(bytes)} in .claude-local-driver (${stateIds(jobs).length} job folders, ${stateIds(trees).length} worktrees)${hint}`;
}

/** How long a BLOCKED job has waited, as ` (blocked 3m)`. */
export function blockedWait(record: JobRecord, now = Date.now()): string {
  if (record.status !== "BLOCKED") return "";
  const since = record.timing.blockedAt?.getTime() ?? record.timing.startedAt?.getTime() ?? now;
  const minutes = Math.max(0, Math.round((now - since) / 60_000));
  return minutes > 0 ? ` (blocked ${minutes}m)` : " (blocked)";
}

const ALLOW = "run /claude-local-driver:allow";

function consentLine(root: string, provider: ProviderId | undefined, consent: Consent | undefined): string {
  if (consent === undefined) return `consent: not given; ${ALLOW}`;
  if (consent.provider !== provider) {
    return `consent: given for ${providerLabel(consent.provider)}, not the current provider; ${ALLOW}`;
  }
  if (routeMoved(root, consent)) {
    return `consent: given for other worker models (preset or models changed); ${ALLOW}`;
  }
  return `consent: ${describeConsent(consent)} (since ${consent.approvedAt.slice(0, 10)})`;
}

function presetText(provider: ProviderId, root: string): string {
  try {
    return presetHere(provider, root);
  } catch {
    return loadConfig(root).preset ?? "custom";
  }
}

function jobHeadline(record: JobRecord, now: number): string {
  const live = record.status === "RUNNING" || record.status === "BLOCKED";
  const gone = live && !isAlive(record.pid) ? " (its server is gone; cancelled at next start)" : "";
  return `  ${renderJob(record).split("\n")[0] ?? record.status}${blockedWait(record, now)}${gone}`;
}

export function status(args: string[], ctx: CliContext): number {
  const out = (line: string): void => {
    ctx.stdout.write(`${redact(line)}\n`);
  };
  if (args.length > 0) {
    out("✗ usage: claude-local-driver status");
    return 1;
  }

  const provider = detectProvider(ctx.env)?.provider;
  out(
    `claude-local-driver provider=${
      provider === undefined ? `none (run ${LOGIN_COMMAND})` : `${provider} preset=${presetText(provider, ctx.cwd)}`
    }`,
  );

  let root: string | undefined;
  try {
    root = projectRoot(ctx.cwd);
  } catch {
    out("repo: not a git repository (no jobs or consent here)");
  }

  const now = Date.now();
  if (root !== undefined) {
    out(consentLine(root, provider, readConsent(root)));
    out(storageLine(root));

    const all = records(root);
    const liveIds = new Set(
      all
        .filter(
          (record) =>
            (record.status === "RUNNING" || record.status === "BLOCKED") && record.pid > 0 && isAlive(record.pid),
        )
        .map((record) => record.job),
    );
    const live = all.filter((record) => liveIds.has(record.job));
    const rest = all.filter((record) => !liveIds.has(record.job));

    out(live.length > 0 ? "running:" : "running: none");
    for (const record of live) out(jobHeadline(record, now));
    out(rest.length > 0 ? "recent:" : "recent: none");
    for (const record of rest.slice(0, RECENT)) out(jobHeadline(record, now));
    if (rest.length > RECENT) out(`  … +${rest.length - RECENT} older (jobs list)`);
  }

  // A `models` entry naming another provider is ignored when a job routes: say what runs instead.
  if (provider !== undefined) {
    for (const warning of modelWarnings(provider, root)) out(`! ${warning}`);
  }

  const spend = spendWindows(now, ctx.env);
  out(
    spend.length > 0
      ? "spend (tracked on this machine, all repos; Go windows where capped):"
      : "spend: none tracked in the last 30 days",
  );
  for (const { model, windows } of spend) {
    const cells = windows.map((window) =>
      window.capUsd === undefined
        ? `${window.window} $${window.spent.toFixed(2)}`
        : `${window.window} $${window.spent.toFixed(2)}/$${window.capUsd.toFixed(2)} (${Math.round(
            (window.spent / window.capUsd) * 100,
          )}%)`,
    );
    out(`  ${model}  ${cells.join("  ")}`);
  }
  return 0;
}
