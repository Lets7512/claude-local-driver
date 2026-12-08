/**
 * `claude-local-driver locallm`: point the worker at any OpenAI-compatible endpoint (llama.cpp,
 * LM Studio, vLLM, LiteLLM, a gateway, a vendor API) with a base URL, a model id and an optional
 * key, and switch the user config to it.
 *
 * The key is never printed. A key typed here is written to `local-key` beside the user config
 * (mode 0600) and referenced as `{file:…}` by the generated engine config; a key already in a file
 * or an environment variable can be referenced instead.
 */
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { DriverError } from "../domain.js";
import { localServer, privateHost, userConfigPath } from "../config/index.js";
import { detectProvider, providerLabel } from "../providers/index.js";
import { fullRoute, modelName } from "../routing/index.js";
import { ask, askHidden } from "./prompt.js";
import { readUserConfig, writeUserConfig } from "./model.js";
import { redact } from "../util/text.js";
const USAGE = `usage: claude-local-driver locallm [--url <http(s)://host/v1>] [--model <id>]
                          [--key <key> | --key-file <abs path> | --key-env <VAR> | --no-key]
                          [--context <tokens>] [--output <tokens>]
                          [--input-price <usd per Mtok>] [--output-price <usd per Mtok>]
                          [--no-verify]`;
const DEFAULT_URL = "http://127.0.0.1:8080/v1";
function usageError(message) {
    throw new DriverError("USAGE", `${message}\n${USAGE}`);
}
function numberFlag(name, value) {
    if (value === undefined)
        usageError(`${name} needs a value`);
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0)
        usageError(`${name} must be a non-negative number`);
    return n;
}
function parseArgs(args) {
    const flags = { noKey: false, verify: true };
    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i];
        const value = args[i + 1];
        const take = () => {
            if (value === undefined)
                usageError(`${arg} needs a value`);
            i += 1;
            return value;
        };
        switch (arg) {
            case "--url":
            case "--base-url":
                flags.url = take();
                break;
            case "--model":
            case "-m":
                flags.model = take();
                break;
            case "--key":
                flags.key = take();
                break;
            case "--key-file":
                flags.keyFile = take();
                break;
            case "--key-env":
                flags.keyEnv = take();
                break;
            case "--no-key":
                flags.noKey = true;
                break;
            case "--context":
                flags.context = numberFlag(arg, take());
                break;
            case "--output":
                flags.output = numberFlag(arg, take());
                break;
            case "--input-price":
                flags.inputPrice = numberFlag(arg, take());
                break;
            case "--output-price":
                flags.outputPrice = numberFlag(arg, take());
                break;
            case "--no-verify":
                flags.verify = false;
                break;
            case "--help":
            case "-h":
                usageError("help");
                break;
            default:
                usageError(`unknown argument ${arg}`);
        }
    }
    if (flags.keyFile !== undefined && !isAbsolute(flags.keyFile))
        usageError("--key-file must be an absolute path");
    if (flags.keyFile !== undefined && !existsSync(flags.keyFile))
        usageError(`--key-file ${flags.keyFile} does not exist`);
    if (flags.key !== undefined && flags.key.trim() === "")
        usageError("--key is empty");
    if ([flags.key, flags.keyFile, flags.keyEnv].filter((value) => value !== undefined).length > 1) {
        usageError("pass one of --key, --key-file, --key-env");
    }
    if (flags.keyEnv !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(flags.keyEnv)) {
        usageError("--key-env must be an environment variable name");
    }
    if (flags.noKey && (flags.key !== undefined || flags.keyFile !== undefined || flags.keyEnv !== undefined)) {
        usageError("--no-key cannot be combined with a key");
    }
    if ((flags.inputPrice === undefined) !== (flags.outputPrice === undefined)) {
        usageError("pass both --input-price and --output-price, or neither");
    }
    return flags;
}
/** The existing local block, tolerating an unreadable one: this command rewrites it anyway. */
function existingLocal(ctx) {
    try {
        return localServer(ctx.env);
    }
    catch {
        return undefined;
    }
}
/** `GET /models` in the usual OpenAI-compatible shape; an unreachable endpoint is a warning. */
async function listModels(base, key) {
    try {
        const response = await fetch(`${base}/models`, {
            headers: key === undefined ? {} : { authorization: `Bearer ${key}` },
            signal: AbortSignal.timeout(5_000),
        });
        if (!response.ok)
            return { error: `the endpoint answered ${response.status}` };
        const body = await response.json();
        if (typeof body !== "object" || body === null || !("data" in body) || !Array.isArray(body.data)) {
            return { error: "the endpoint did not return an OpenAI-compatible model list" };
        }
        return body.data.flatMap((entry) => {
            if (typeof entry !== "object" || entry === null || !("id" in entry) || typeof entry.id !== "string")
                return [];
            return [entry.id];
        });
    }
    catch (err) {
        return { error: err.message };
    }
}
export async function locallm(args, ctx) {
    const out = (line) => {
        ctx.stdout.write(`${redact(line)}\n`);
    };
    let flags;
    try {
        flags = parseArgs(args);
    }
    catch (err) {
        const message = err.message;
        if (message.startsWith("help\n")) {
            out(USAGE);
            return 0;
        }
        out(`✗ ${message.split("\n")[0]}`);
        out(USAGE);
        return 1;
    }
    const io = { input: ctx.stdin, output: ctx.stdout };
    const current = existingLocal(ctx);
    const interactive = ctx.isTTY;
    const baseAnswer = flags.url ?? current?.base_url ?? (interactive ? await ask(`Server URL [Enter = ${DEFAULT_URL}]: `, io) : "");
    const base = (baseAnswer || DEFAULT_URL).replace(/\/+$/, "");
    if (!/^https?:\/\/\S+$/.test(base)) {
        out(`✗ "${base}" is not an http(s) URL; nothing changed`);
        return 1;
    }
    if (base.startsWith("http:") && !privateHost(base)) {
        out("✗ plain http to a public host would send code and key unencrypted; use https; nothing changed");
        return 1;
    }
    // The key: a flag, an existing reference, or one hidden prompt. A typed key becomes a 0600 file.
    let apiKeyEnv = flags.keyEnv ?? (flags.noKey ? undefined : current?.api_key_env);
    let apiKeyFile = flags.keyFile ?? (flags.noKey ? undefined : current?.api_key_file);
    let key = flags.key;
    if (key === undefined && apiKeyEnv === undefined && apiKeyFile === undefined && !flags.noKey && interactive) {
        const typed = await askHidden("API key (Enter = none): ", io);
        key = typed === "" ? undefined : typed;
    }
    if (key !== undefined) {
        const file = join(dirname(userConfigPath(ctx.env)), "local-key");
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, `${key.trim()}\n`, { mode: 0o600 });
        chmodSync(file, 0o600);
        apiKeyFile = file;
        apiKeyEnv = undefined;
    }
    if (apiKeyEnv === undefined && apiKeyFile === undefined && !flags.noKey && !interactive) {
        out("! no key given; if the endpoint needs one, rerun with --key or --key-file");
    }
    // Model: a flag, the existing one, or the endpoint's list.
    const keyForProbe = key?.trim() ?? (apiKeyEnv === undefined ? undefined : ctx.env[apiKeyEnv]);
    const listed = flags.verify ? await listModels(base, keyForProbe) : undefined;
    const listError = listed !== undefined && !Array.isArray(listed) ? listed.error : undefined;
    if (listError !== undefined)
        out(`! could not list models: ${listError}`);
    else if (Array.isArray(listed) && listed.length > 0) {
        out(`models: ${listed.slice(0, 12).join(", ")}${listed.length > 12 ? ` (+${listed.length - 12})` : ""}`);
    }
    let model = flags.model ?? current?.model;
    if (model === undefined && interactive) {
        model = await ask(`Model id${Array.isArray(listed) && listed.length > 0 ? ` [e.g. ${listed[0]}]` : ""}: `, io);
    }
    if (model === undefined || model.trim() === "") {
        out("✗ no model id; pass --model or run in a terminal");
        return 1;
    }
    if (Array.isArray(listed) && listed.length > 0 && !listed.includes(model)) {
        out(`! ${model} is not in the endpoint's list; saved anyway (some gateways hide model ids)`);
    }
    const price = flags.inputPrice === undefined || flags.outputPrice === undefined
        ? current?.price
        : { input: flags.inputPrice, output: flags.outputPrice };
    const context = flags.context ?? current?.context;
    const output = flags.output ?? current?.output;
    const block = {
        base_url: base,
        model: model.trim(),
        ...(apiKeyEnv === undefined ? {} : { api_key_env: apiKeyEnv }),
        ...(apiKeyFile === undefined ? {} : { api_key_file: apiKeyFile }),
        ...(context === undefined ? {} : { context }),
        ...(output === undefined ? {} : { output }),
        ...(price === undefined ? {} : { price }),
    };
    writeUserConfig(ctx.env, { ...readUserConfig(ctx.env), provider: "local", local: block });
    out(`✓ local endpoint: ${block.model} at ${base}`);
    out(`  config: ${userConfigPath(ctx.env)}`);
    out(apiKeyFile === undefined ? "  key: none" : `  key: ${apiKeyFile} (mode 0600; never printed)`);
    if (apiKeyEnv !== undefined)
        out(`  key: read from $${apiKeyEnv} where Claude Code starts`);
    const provider = detectProvider(ctx.env);
    if (provider === undefined || provider.provider !== "local") {
        out("! the local endpoint is not the detected provider; check the user config");
    }
    else {
        out(`✓ provider now ${providerLabel(provider.provider)}; run /claude-local-driver:allow in each repo`);
        try {
            out(`  worker model: ${modelName(fullRoute("local").implement)}`);
        }
        catch {
            // a damaged other block is reported by the next command; the endpoint itself is saved
        }
    }
    return 0;
}
//# sourceMappingURL=locallm.js.map