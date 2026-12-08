/**
 * `claude-local-driver model`: choose the worker's main and fallback model, each with
 * an effort, and save them as the user config's `models` block. Every other key in
 * that file is preserved.
 */

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DriverError, type ModelsConfig, type ProviderId } from "../domain.js";
import { invalidConfig, isPlainObject, loadConfig, userConfigPath } from "../config/index.js";
import { detectProvider, LOGIN_COMMAND, providerLabel } from "../providers/index.js";
import {
  PRESETS,
  ROLES,
  effectiveModels,
  fullRoute,
  modelName,
  routeModels,
} from "../routing/index.js";
import { readJsonFile, writeJsonAtomic } from "../util/atomic.js";
import { redact } from "../util/text.js";
import type { CliContext } from "./index.js";
import { select, type PromptIo } from "./prompt.js";

const USAGE =
  "usage: claude-local-driver model [--list | --main <provider/model> [--effort <e>] [--fallback <provider/model|none> [--fallback-effort <e>]]]";
const EFFORTS = ["low", "medium", "high"] as const;

/** The user config as written; `{}` when absent, a hard error when damaged. */
export function readUserConfig(env: NodeJS.ProcessEnv): Record<string, unknown> {
  const file = userConfigPath(env);
  const value = readJsonFile<unknown>(file);
  if (value === undefined) return {};
  if (!isPlainObject(value)) throw invalidConfig(file, "must hold a JSON object");
  return value;
}

/** Write the user config whole, creating its directory. */
export function writeUserConfig(env: NodeJS.ProcessEnv, value: Record<string, unknown>): void {
  const file = userConfigPath(env);
  mkdirSync(dirname(file), { recursive: true });
  writeJsonAtomic(file, value);
}

/** Set one top-level user-config key, keeping every other key. */
export function setUserConfigKey(env: NodeJS.ProcessEnv, key: string, value: unknown): void {
  writeUserConfig(env, { ...readUserConfig(env), [key]: value });
}

type Flags =
  | { kind: "show" }
  | { kind: "save"; main: string; effort?: string; fallback?: string; fallbackEffort?: string };

function parseModelArgs(args: string[]): Flags | string {
  const flags: { list: boolean; main?: string; effort?: string; fallback?: string; fallbackEffort?: string } = {
    list: false,
  };
  const keys: Record<string, "main" | "effort" | "fallback" | "fallbackEffort"> = {
    "--main": "main",
    "--effort": "effort",
    "--fallback": "fallback",
    "--fallback-effort": "fallbackEffort",
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--list") {
      flags.list = true;
      continue;
    }
    const key = keys[arg];
    const value = args[index + 1];
    if (key === undefined || value === undefined) return `unknown or incomplete argument ${arg}`;
    flags[key] = value;
    index += 1;
  }
  if (flags.main === undefined) {
    if (flags.effort !== undefined || flags.fallback !== undefined || flags.fallbackEffort !== undefined) {
      return "--effort, --fallback and --fallback-effort need --main";
    }
    return { kind: "show" };
  }
  if (flags.fallback === undefined && flags.fallbackEffort !== undefined) {
    return "--fallback-effort needs --fallback <id>";
  }
  return {
    kind: "save",
    main: flags.main,
    ...(flags.effort === undefined ? {} : { effort: flags.effort }),
    ...(flags.fallback === undefined ? {} : { fallback: flags.fallback }),
    ...(flags.fallbackEffort === undefined ? {} : { fallbackEffort: flags.fallbackEffort }),
  };
}

/** Candidate model names for this provider, in a stable display order. */
function modelCandidates(provider: ProviderId, root: string): string[] {
  const config = loadConfig(root);
  const route = fullRoute(provider, effectiveModels(provider, { preset: config.preset, models: config.models }));
  const names = new Set<string>(routeModels(route).map(modelName));
  if (provider !== "local") {
    const roles = ROLES[provider];
    for (const id of [...roles.implement, ...roles.research, ...(roles.escalation ? [roles.escalation] : [])]) {
      names.add(`${provider}/${id}`);
    }
    for (const preset of Object.values(PRESETS[provider])) {
      for (const name of Object.values(preset)) {
        if (typeof name === "string") names.add(name);
      }
    }
  }
  return [...names].filter((name) => name.startsWith(`${provider}/`));
}

function fullName(provider: ProviderId, name: string): string {
  return name.startsWith(`${provider}/`) ? name : `${provider}/${name}`;
}

/** The models block after a pick, preserving roles the picker does not own. */
export function withModelPick(models: ModelsConfig, pick: {
  main: string;
  effort?: string;
  fallback?: string;
  fallbackEffort?: string;
}): ModelsConfig {
  const next: ModelsConfig = { ...models, implement: pick.main };
  if (pick.fallback === undefined || pick.fallback === "none") {
    delete next.fallback;
  } else {
    next.fallback = [pick.fallback];
  }
  const variants: Record<string, string> = { ...(models.variants ?? {}) };
  if (pick.effort !== undefined && pick.effort !== "default") variants[pick.main] = pick.effort;
  else delete variants[pick.main];
  const fallback = next.fallback?.[0];
  if (fallback !== undefined) {
    if (pick.fallbackEffort !== undefined && pick.fallbackEffort !== "default") {
      variants[fallback] = pick.fallbackEffort;
    } else {
      delete variants[fallback];
    }
  }
  if (Object.keys(variants).length > 0) next.variants = variants;
  else delete next.variants;
  return next;
}

function savePick(
  env: NodeJS.ProcessEnv,
  provider: ProviderId,
  pick: { main: string; effort?: string; fallback?: string; fallbackEffort?: string },
): string {
  const user = readUserConfig(env);
  const current = isPlainObject(user.models) ? (user.models as ModelsConfig) : {};
  const models = withModelPick(current, pick);
  writeUserConfig(env, { ...user, models });
  return userConfigPath(env);
}

const effort = (value: string | undefined): string => `effort ${value ?? "default"}`;

function describe(provider: ProviderId, root: string): string[] {
  const config = loadConfig(root);
  const route = fullRoute(provider, effectiveModels(provider, { preset: config.preset, models: config.models }));
  const main = route.implement;
  const fallback = route.fallbacks[0];
  const fallbackText = fallback === undefined ? "none" : `${modelName(fallback)} (${effort(fallback.variant)})`;
  return [
    `Provider: ${providerLabel(provider)}`,
    `Main: ${modelName(main)} (${effort(main.variant)})`,
    `Fallback: ${fallbackText}`,
    `Models: ${modelCandidates(provider, root).join(", ")}`,
  ];
}

async function pickModels(provider: ProviderId, root: string, io: PromptIo): Promise<{
  main: string;
  effort?: string;
  fallback?: string;
  fallbackEffort?: string;
}> {
  const candidates = modelCandidates(provider, root);
  if (candidates.length === 0) throw new DriverError("USAGE", `no models to choose for ${providerLabel(provider)}`);
  const config = loadConfig(root);
  const route = fullRoute(provider, effectiveModels(provider, { preset: config.preset, models: config.models }));
  const currentMain = modelName(route.implement);
  const index = candidates.indexOf(currentMain);
  const main = candidates[await select("Main model (writes the code):", candidates.map((label) => ({ label })), Math.max(0, index), io)] ?? currentMain;

  const mainEffort = await select(
    `Effort for ${main}:`,
    [{ label: "default" }, ...EFFORTS.map((label) => ({ label }))],
    Math.max(0, EFFORTS.indexOf((route.implement.variant ?? "") as (typeof EFFORTS)[number])) + 1,
    io,
  );
  const fallbackIndex = await select(
    "Fallback model (used on a rate limit):",
    [{ label: "none" }, ...candidates.map((label) => ({ label }))],
    0,
    io,
  );
  const fallback = fallbackIndex === 0 ? undefined : candidates[fallbackIndex - 1];
  let fallbackEffort: string | undefined;
  if (fallback !== undefined) {
    const chosen = await select(
      `Effort for ${fallback}:`,
      [{ label: "default" }, ...EFFORTS.map((label) => ({ label }))],
      0,
      io,
    );
    if (chosen > 0) fallbackEffort = EFFORTS[chosen - 1];
  }
  const effortChoice = mainEffort === 0 ? undefined : EFFORTS[mainEffort - 1];
  return {
    main,
    ...(effortChoice === undefined ? {} : { effort: effortChoice }),
    ...(fallback === undefined ? {} : { fallback }),
    ...(fallbackEffort === undefined ? {} : { fallbackEffort }),
  };
}

export async function model(args: string[], ctx: CliContext): Promise<number> {
  const out = (line: string): void => {
    ctx.stdout.write(`${redact(line)}\n`);
  };
  const flags = parseModelArgs(args);
  if (typeof flags === "string") {
    out(`✗ ${flags}`);
    out(USAGE);
    return 1;
  }
  const provider = detectProvider(ctx.env)?.provider;
  if (provider === undefined) {
    out(`✗ no worker provider; run ${LOGIN_COMMAND} first`);
    return 1;
  }
  const io: PromptIo = { input: ctx.stdin, output: ctx.stdout as NodeJS.WriteStream };

  if (flags.kind === "save") {
    const main = fullName(provider, flags.main);
    if (!main.startsWith(`${provider}/`)) {
      out(`✗ ${flags.main} is not a ${providerLabel(provider)} model`);
      return 1;
    }
    if (flags.effort !== undefined && !(EFFORTS as readonly string[]).includes(flags.effort)) {
      out(`✗ effort must be one of ${EFFORTS.join(", ")}`);
      return 1;
    }
    if (flags.fallbackEffort !== undefined && !(EFFORTS as readonly string[]).includes(flags.fallbackEffort)) {
      out(`✗ effort must be one of ${EFFORTS.join(", ")}`);
      return 1;
    }
    const fallback = flags.fallback === undefined ? undefined : flags.fallback === "none" ? "none" : fullName(provider, flags.fallback);
    const file = savePick(ctx.env, provider, {
      main,
      ...(flags.effort === undefined ? {} : { effort: flags.effort }),
      ...(fallback === undefined ? {} : { fallback }),
      ...(flags.fallbackEffort === undefined ? {} : { fallbackEffort: flags.fallbackEffort }),
    });
    out(`✓ main ${main} (${effort(flags.effort)}), fallback ${fallback ?? "none"} — saved in ${file}; the next job uses it`);
    return 0;
  }

  if (!ctx.isTTY) {
    for (const line of describe(provider, ctx.cwd)) out(line);
    out(USAGE);
    return 0;
  }
  const pick = await pickModels(provider, ctx.cwd, io);
  const file = savePick(ctx.env, provider, pick);
  out(`✓ main ${pick.main} (${effort(pick.effort)}), fallback ${pick.fallback ?? "none"} — saved in ${file}; the next job uses it`);
  return 0;
}
