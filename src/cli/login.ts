/**
 * `claude-local-driver login`: the only setup. Pick a provider, type the key into a
 * hidden prompt (it is written to OpenCode's credential store, never to this
 * plugin's config), choose worker models, live-check the key with one tiny prompt
 * when the engine is available, then offer to register the MCP server.
 *
 * Flags make the useful parts non-interactive: `--preset <name|custom>`, `--local`
 * and `--ollama`. A piped stdin can only set worker models for an already logged-in
 * provider; the key must be typed in a terminal.
 */

import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { DriverError, type LocalServer, type ModelsConfig, type OllamaConfig, type ProviderId } from "../domain.js";
import {
  OLLAMA_CLOUD_URL,
  OLLAMA_KEY_ENV,
  OLLAMA_LOCAL_URL,
  isPlainObject,
  loadConfig,
  localServer,
  ollamaConfig,
  privateHost,
  userConfigPath,
} from "../config/index.js";
import { LOGIN_COMMAND, PROVIDERS, authFile, detectProvider, providerLabel, savedProviders } from "../providers/index.js";
import { PRESETS, PRESET_NAMES, effectiveModels, fullRoute, presetOf } from "../routing/index.js";
import { readJsonFile, writeJsonAtomic } from "../util/atomic.js";
import { redact } from "../util/text.js";
import type { CliContext } from "./index.js";
import { ask, askHidden, select, type PromptIo } from "./prompt.js";
import { readUserConfig, setUserConfigKey, writeUserConfig } from "./model.js";
import { install } from "./install.js";

const CHOICES = [...PRESET_NAMES, "custom"] as const;
type Choice = (typeof CHOICES)[number];

const LOCAL_URL = "http://127.0.0.1:8080/v1";
const USAGE = `usage: claude-local-driver login [--preset ${CHOICES.join("|")}] [--local | --ollama] [--custom]`;

const isChoice = (value: string | undefined): value is Choice =>
  value !== undefined && (CHOICES as readonly string[]).includes(value);

type LoginFlags = { preset?: Choice; local: boolean; ollama: boolean };

function parseLoginArgs(args: string[]): LoginFlags | string {
  const flags: LoginFlags = { local: false, ollama: false };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--local") flags.local = true;
    else if (arg === "--ollama") flags.ollama = true;
    else if (arg === "--custom") flags.preset = "custom";
    else if (arg === "--preset") {
      const value = args[index + 1];
      if (value === undefined || !isChoice(value)) return `"${value ?? ""}" is not a preset; use one of ${CHOICES.join(", ")}`;
      flags.preset = value;
      index += 1;
    } else return `unknown argument ${arg}`;
  }
  if (flags.local && flags.ollama) return "--local and --ollama are alternatives";
  return flags;
}

/** The preset the user config holds, else what its models match; undefined outside a readable config. */
function currentChoice(env: NodeJS.ProcessEnv, provider: ProviderId): Choice | undefined {
  try {
    const { preset, models } = readUserConfig(env);
    if (preset === "cheapest" || preset === "balanced" || preset === "strongest" || preset === "custom") {
      return preset;
    }
    if (isPlainObject(models) && provider !== "local") {
      return presetOf(provider, models as ModelsConfig, env);
    }
  } catch {
    // A damaged file is reported by the command that writes it.
  }
  return undefined;
}

/** Write one provider's key into OpenCode's `auth.json`, keeping every other entry. */
function writeAuth(env: NodeJS.ProcessEnv, provider: ProviderId, key: string): void {
  const file = authFile(env);
  const existing = readJsonFile<unknown>(file);
  const entries = isPlainObject(existing) ? existing : {};
  mkdirSync(dirname(file), { recursive: true });
  writeJsonAtomic(file, { ...entries, [provider]: { type: "api", key } });
  chmodSync(file, 0o600);
}

/** Save the worker-model preset, dropping any `models` the preset fully replaces. */
function savePreset(env: NodeJS.ProcessEnv, choice: Choice): string {
  const user = readUserConfig(env);
  if (choice === "custom") delete user.preset;
  else user.preset = choice;
  writeUserConfig(env, user);
  return userConfigHint(env);
}

function userConfigHint(env: NodeJS.ProcessEnv): string {
  return userConfigPath(env);
}

function presetSummary(provider: Exclude<ProviderId, "local">, choice: Choice): string {
  if (choice === "custom") return "custom (set models yourself; nothing written)";
  const models = PRESETS[provider][choice];
  return `${choice} preset (implement ${models.implement ?? "provider default"})`;
}

/** Write the custom-endpoint block, keeping other keys. */
function saveLocal(env: NodeJS.ProcessEnv, block: Record<string, unknown>): void {
  writeUserConfig(env, { ...readUserConfig(env), local: block });
}

/** Write the Ollama block, keeping other keys. */
function saveOllama(env: NodeJS.ProcessEnv, block: Record<string, unknown>): void {
  writeUserConfig(env, { ...readUserConfig(env), ollama: block });
}

async function localLogin(ctx: CliContext, out: (line: string) => void, io: PromptIo): Promise<boolean> {
  let current: LocalServer | undefined;
  try {
    current = localServer(ctx.env);
  } catch {
    current = undefined;
  }
  out("e.g. llama.cpp http://127.0.0.1:8080/v1, Ollama http://127.0.0.1:11434/v1, or a gateway's https://…/v1");
  const baseAnswer = await ask(`Server URL [Enter = ${current?.base_url ?? LOCAL_URL}]: `, io);
  const base = (baseAnswer || current?.base_url || LOCAL_URL).replace(/\/+$/, "");
  if (!/^https?:\/\/\S+$/.test(base)) {
    out(`✗ "${base}" is not an http(s) URL; nothing changed`);
    return false;
  }
  if (base.startsWith("http:") && !privateHost(base)) {
    out("! plain http to a public host sends code and key unencrypted; use https in production");
  }
  let apiKeyEnv = current?.api_key_env;
  let apiKeyFile = current?.api_key_file;
  const keyAnswer = await ask(
    `API key (paste key, env var name, or file path) [Enter = ${current?.api_key_env ?? current?.api_key_file ?? "none"}]: `,
    io,
  );
  if (/^[A-Z_][A-Z0-9_]{0,63}$/.test(keyAnswer)) {
    apiKeyEnv = keyAnswer;
    apiKeyFile = undefined;
    if (!ctx.env[keyAnswer]) out(`! ${keyAnswer} is not set in this shell; set it where Claude Code starts`);
  } else if (keyAnswer === "none") {
    apiKeyFile = undefined;
    apiKeyEnv = undefined;
  } else if (keyAnswer.length > 0 && isAbsolute(keyAnswer)) {
    if (!existsSync(keyAnswer)) {
      out(`✗ no such key file: ${keyAnswer}; nothing changed`);
      return false;
    }
    apiKeyFile = keyAnswer;
    apiKeyEnv = undefined;
  } else if (keyAnswer.length > 0) {
    const file = join(dirname(userConfigPath(ctx.env)), "local-key");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${keyAnswer.trim()}\n`, { mode: 0o600 });
    chmodSync(file, 0o600);
    apiKeyFile = file;
    apiKeyEnv = undefined;
  }
  const modelAnswer = await ask(`Model id [Enter = ${current?.model ?? "required"}]: `, io);
  const model = modelAnswer || current?.model;
  if (model === undefined || model.length === 0) {
    out("✗ no model given; nothing changed");
    return false;
  }
  saveLocal(ctx.env, {
    base_url: base,
    model,
    ...(apiKeyEnv === undefined ? {} : { api_key_env: apiKeyEnv }),
    ...(apiKeyFile === undefined ? {} : { api_key_file: apiKeyFile }),
    ...(current?.context === undefined ? {} : { context: current.context }),
    ...(current?.price === undefined ? {} : { price: current.price }),
  });
  out(`✓ Custom endpoint: ${model} at ${base}, saved in ${userConfigHint(ctx.env)}`);
  return true;
}

async function ollamaLogin(
  ctx: CliContext,
  out: (line: string) => void,
  io: PromptIo,
  interactive: boolean,
): Promise<boolean> {
  let current: OllamaConfig | undefined;
  try {
    current = ollamaConfig(ctx.env);
  } catch {
    current = undefined;
  }
  const cloud = current?.endpoint === "cloud" || (current === undefined && Boolean(ctx.env[OLLAMA_KEY_ENV]));
  const endpoint = interactive
    ? (await select(
        "Ollama endpoint:",
        [
          { label: "This machine", hint: "(no key; the models you have pulled; nothing leaves this machine)" },
          { label: "Ollama Cloud", hint: `(ollama.com; the key in ${OLLAMA_KEY_ENV})` },
        ],
        cloud ? 1 : 0,
        io,
      )) === 1
      ? "cloud"
      : "local"
    : cloud
      ? "cloud"
      : "local";
  if (endpoint === "cloud") {
    if (!ctx.env[OLLAMA_KEY_ENV]) out(`! ${OLLAMA_KEY_ENV} is not set; cloud jobs will fail until it is`);
    saveOllama(ctx.env, {
      endpoint: "cloud",
      base_url: OLLAMA_CLOUD_URL,
      api_key_env: OLLAMA_KEY_ENV,
    });
    out(`✓ Ollama Cloud, key read from ${OLLAMA_KEY_ENV}, saved in ${userConfigHint(ctx.env)}`);
    return true;
  }
  const answer = interactive ? await ask(`Model already pulled [Enter = ${current?.model ?? "required"}]: `, io) : "";
  const model = answer || current?.model;
  if (model === undefined || model.length === 0) {
    out("✗ no Ollama model given; run login in a terminal, or set ollama.model in the user config");
    return false;
  }
  saveOllama(ctx.env, { endpoint: "local", base_url: OLLAMA_LOCAL_URL, model });
  out(`✓ Ollama on this machine: ${model} at ${OLLAMA_LOCAL_URL}, saved in ${userConfigHint(ctx.env)}`);
  return true;
}

/**
 * One tiny prompt to prove the key works. Skipped immediately when no local OpenCode binary
 * is installed (fetching the 300 MB OpenCode package over `npx` belongs on the first job, not
 * inside `login`), and never fatal when the engine is unavailable.
 */
async function liveCheck(provider: ProviderId, ctx: CliContext): Promise<{ ok: boolean; line: string }> {
  if (ctx.env.CLD_NO_LIVE_CHECK === "1") return { ok: true, line: "key saved; live check skipped" };
  try {
    const { createOpencodeEngine, tryOpencodeBinary } = await import("../engine/index.js");
    if (tryOpencodeBinary() === undefined && ctx.env.CLD_OPENCODE_URL === undefined) {
      return { ok: true, line: "key saved; live check skipped (opencode downloads on first job)" };
    }
    const config = loadConfig(ctx.cwd);
    const route = fullRoute(
      provider,
      effectiveModels(provider, { preset: config.preset, models: config.models }, ctx.env),
      ctx.env,
    );
    const engine = await createOpencodeEngine({
      root: ctx.cwd,
      env: ctx.env,
      provider: { provider, via: provider === "local" || provider === "ollama" ? "config" : "login" },
      route,
    });
    try {
      const session = await engine.start({
        directory: ctx.cwd,
        model: route.implement,
        agent: "worker",
        rules: [],
      });
      const turn = await session.prompt("Reply with exactly: OK", { model: route.implement });
      return turn.error === undefined
        ? { ok: true, line: `${providerLabel(provider)} answered the live check` }
        : { ok: false, line: `live check failed: ${turn.error}` };
    } finally {
      engine.stop();
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof DriverError && err.code === "ENGINE_UNAVAILABLE") {
      return { ok: true, line: `key saved; live check skipped (${message})` };
    }
    return { ok: false, line: `live check failed: ${message}` };
  }
}

async function register(ctx: CliContext, out: (line: string) => void, io: PromptIo): Promise<void> {
  if (!ctx.isTTY) return;
  const answer = await ask("Register the MCP server with Claude Code? [Y/n]: ", io);
  if (answer.length > 0 && !/^y(es)?$/i.test(answer)) return;
  install(ctx);
}

export async function login(
  args: string[],
  ctx: CliContext,
  options: { setup?: boolean } = {},
): Promise<number> {
  const out = (line: string): void => {
    ctx.stdout.write(`${redact(line)}\n`);
  };
  const flags = parseLoginArgs(args);
  if (typeof flags === "string") {
    out(`✗ ${flags}`);
    out(USAGE);
    return 1;
  }
  const io: PromptIo = { input: ctx.stdin, output: ctx.stdout as NodeJS.WriteStream };

  const saved = detectProvider(ctx.env);
  // `npx claude-local-driver` in a terminal with a login already saved is just an update.
  if (options.setup === true && saved !== undefined && flags.preset === undefined && !flags.local && !flags.ollama) {
    out(`already set up with ${providerLabel(saved.provider)} (${currentChoice(ctx.env, saved.provider) ?? "custom"})`);
    await register(ctx, out, io);
    return 0;
  }

  if (flags.local) {
    if (!ctx.isTTY) {
      out("✗ --local needs a terminal for the URL and model (or configure the `local` block directly)");
      return 1;
    }
    if (!(await localLogin(ctx, out, io))) return 1;
    setUserConfigKey(ctx.env, "provider", "local");
    return 0;
  }
  if (flags.ollama) {
    if (!(await ollamaLogin(ctx, out, io, ctx.isTTY))) return 1;
    setUserConfigKey(ctx.env, "provider", "ollama");
    return 0;
  }

  let picked: ProviderId;
  if (ctx.isTTY) {
    const current = saved?.provider;
    const index = Math.max(0, PROVIDERS.findIndex((entry) => entry.id === current));
    const pickedIndex = await select(
      "Provider:",
      PROVIDERS.map((entry) => ({
        label: entry.label,
        hint:
          entry.id === "local"
            ? "(any OpenAI-compatible URL: a local server, LiteLLM, a vendor's API)"
            : entry.id === "ollama"
              ? "(this machine's Ollama, or Ollama Cloud with OLLAMA_API_KEY)"
              : undefined,
      })),
      index,
      io,
    );
    const entry = PROVIDERS[pickedIndex];
    if (entry === undefined) {
      out("✗ no provider picked; nothing changed");
      return 1;
    }
    picked = entry.id;
  } else {
    const detected = saved?.provider ?? savedProviders(ctx.env)[0];
    if (detected === undefined) {
      out(`✗ ${LOGIN_COMMAND} needs an interactive terminal (the key is typed into a hidden prompt)`);
      return 1;
    }
    picked = detected;
  }

  if (picked === "local") {
    if (!ctx.isTTY) {
      out("✗ the custom endpoint needs a terminal for its URL and model");
      return 1;
    }
    if (!(await localLogin(ctx, out, io))) return 1;
    setUserConfigKey(ctx.env, "provider", "local");
    return 0;
  }
  if (picked === "ollama") {
    if (!(await ollamaLogin(ctx, out, io, ctx.isTTY))) return 1;
    setUserConfigKey(ctx.env, "provider", "ollama");
    return 0;
  }

  const existingKey = savedProviders(ctx.env).includes(picked);
  let choice: Choice = flags.preset ?? currentChoice(ctx.env, picked) ?? "balanced";
  if (ctx.isTTY && flags.preset === undefined) {
    const hint = (name: Choice): string | undefined =>
      name === "balanced" ? "(recommended)" : name === "custom" ? "(set models yourself in claude-local-driver.json)" : undefined;
    choice = CHOICES[await select("Worker models:", CHOICES.map((label) => ({ label, hint: hint(label) })), CHOICES.indexOf(choice), io)] ?? choice;
  }

  if (ctx.isTTY) {
    const typed = await askHidden(
      existingKey ? `${providerLabel(picked)} key already saved; new key [Enter = keep]: ` : `${providerLabel(picked)} API key: `,
      io,
    );
    if (typed.length > 0) {
      writeAuth(ctx.env, picked, typed);
      out("✓ key saved in OpenCode's credential store");
    } else if (!existingKey) {
      out("✗ no key typed; nothing changed");
      return 1;
    }
  } else if (!existingKey) {
    out(`✗ ${providerLabel(picked)} has no saved key; run ${LOGIN_COMMAND} in a terminal`);
    return 1;
  }

  const file = savePreset(ctx.env, choice);
  setUserConfigKey(ctx.env, "provider", picked);
  out(`✓ Worker models: ${presetSummary(picked, choice)}, saved in ${file}`);
  if (!ctx.isTTY) return 0;
  const check = await liveCheck(picked, ctx);
  out(`${check.ok ? "✓" : "✗"} ${check.line}`);
  await register(ctx, out, io);
  return check.ok ? 0 : 1;
}
