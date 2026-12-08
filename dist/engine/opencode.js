/**
 * The OpenCode engine: one detached `opencode serve` per engine instance, its generated
 * config written under `<root>/.claude-local-driver/opencode`, and one client shared by every
 * session of that instance.
 *
 * The SDK and the binary are optional runtime dependencies, so both are reached only
 * when an engine is created; a missing one is a typed `ENGINE_UNAVAILABLE`.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { DriverError, PROVIDER_IDS, } from "../domain.js";
import { loadConfig } from "../config/index.js";
import { baselinePermission } from "../permissions/index.js";
import { detectProvider } from "../providers/index.js";
import { fullRoute } from "../routing/index.js";
import { gitBash, killProcessGroup } from "../util/platform.js";
import { OPENCODE_PIN, opencodeLaunch } from "./binary.js";
import { opencodeConfig, opencodeEnvironment, writeConfigDir } from "./config.js";
import { createSession } from "./session.js";
import { isRecord } from "./sdk-types.js";
/** The bundled server's own session database, so a user's newer OpenCode database is never migrated. */
export const OPENCODE_DB = "claude-local-driver-opencode.db";
const BOOT_TIMEOUT_MS = 15_000;
const STOP_GRACE_MS = 3_000;
function defaultSpawn() {
    return (command, args, options) => spawn(command, args, options);
}
async function defaultCreateClient(config) {
    // Optional dependency: a static import would fail at install time on machines that never run a worker.
    const specifier = "@opencode-ai/sdk/v2";
    const module = await import(specifier).catch(() => undefined);
    const create = isRecord(module) ? module.createOpencodeClient : undefined;
    if (typeof create !== "function") {
        throw new DriverError("ENGINE_UNAVAILABLE", "the OpenCode SDK is not installed; reinstall claude-local-driver");
    }
    return create(config);
}
function authHeaders(password) {
    return password ? { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` } : undefined;
}
function providerOf(value) {
    if (!PROVIDER_IDS.includes(value))
        return undefined;
    const provider = value;
    return { provider, via: provider === "local" || provider === "ollama" ? "config" : "login" };
}
function offlineRoute(provider) {
    const model = { providerID: provider.provider, id: "" };
    return { implement: model, fallbacks: [], researchFallbacks: [] };
}
/** Boot a server and resolve the URL it listens on, or reject with ENGINE_UNAVAILABLE. */
async function spawnServer(args) {
    const bash = process.platform === "win32" ? gitBash() : undefined;
    let child;
    try {
        child = args.spawnImpl(args.launch.command, [...args.launch.args, "serve", "--hostname", "127.0.0.1", "--port", "0"], {
            detached: true,
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"],
            env: {
                ...args.env,
                OPENCODE_SERVER_PASSWORD: args.password,
                ...opencodeEnvironment(args.configDir, args.env),
                OPENCODE_DB,
                // A newer user-wide OpenCode must not migrate the shared session database under this process.
                OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER: "1",
                ...(bash ? { SHELL: bash } : {}),
                // Server-wide baseline; each session also carries the full ruleset, which can only be stricter.
                OPENCODE_PERMISSION: JSON.stringify(baselinePermission()),
            },
        });
    }
    catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new DriverError("ENGINE_UNAVAILABLE", `could not start the OpenCode server: ${message}`);
    }
    const url = await new Promise((resolve, reject) => {
        let output = "";
        let settled = false;
        const finish = (fn) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            fn();
        };
        const timer = setTimeout(() => finish(() => reject(new DriverError("ENGINE_UNAVAILABLE", `OpenCode server did not start within ${args.timeoutMs}ms`))), args.timeoutMs);
        timer.unref?.();
        child.stdout?.on("data", (chunk) => {
            if (settled)
                return;
            output += String(chunk);
            const match = output.match(/opencode server listening on (http:\/\/\S+)/);
            if (match?.[1])
                finish(() => resolve(match[1]));
        });
        child.stderr?.on("data", (chunk) => {
            if (!settled)
                output += String(chunk);
        });
        child.on("error", (err) => finish(() => reject(new DriverError("ENGINE_UNAVAILABLE", `OpenCode server failed to start: ${err.message}`))));
        child.on("exit", (code) => finish(() => reject(new DriverError("ENGINE_UNAVAILABLE", `OpenCode server exited (${code ?? "signal"}): ${output.trim().slice(-500)}`))));
    });
    return { url, child };
}
/** Check `/global/health` and refuse a version other than the pin. */
async function checkHealth(args) {
    const base = args.url.replace(/\/+$/, "");
    let response;
    try {
        response = await args.fetchImpl(`${base}/global/health`, {
            headers: authHeaders(args.password),
            signal: AbortSignal.timeout(5_000),
        });
    }
    catch (err) {
        throw new DriverError("ENGINE_UNAVAILABLE", `OpenCode health check at ${args.url} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!response.ok) {
        throw new DriverError("ENGINE_UNAVAILABLE", `OpenCode health check at ${args.url} answered ${response.status}`);
    }
    const body = await response.json().catch(() => undefined);
    const version = isRecord(body) && typeof body.version === "string" ? body.version : undefined;
    if (version !== args.pin) {
        throw new DriverError("ENGINE_UNAVAILABLE", `OpenCode version ${version ?? "unknown"}, expected ${args.pin}; reinstall claude-local-driver`);
    }
}
class OpencodeEngineImpl {
    root;
    env;
    options;
    configDir;
    fetchImpl;
    kill;
    bootTimeoutMs;
    graceMs;
    booted;
    holds = 0;
    stopped = false;
    constructor(args) {
        this.root = args.root;
        this.env = args.env;
        this.options = args.options;
        this.configDir = join(args.root, ".claude-local-driver", "opencode");
        this.fetchImpl = args.options.fetchImpl ?? ((input, init) => fetch(input, init));
        this.kill = args.options.killImpl ?? killProcessGroup;
        this.bootTimeoutMs = args.options.bootTimeoutMs ?? BOOT_TIMEOUT_MS;
        this.graceMs = args.options.graceMs;
        this.booted = args.booted;
    }
    async start(options) {
        if (this.stopped)
            throw new DriverError("ENGINE_UNAVAILABLE", "the OpenCode engine has been stopped");
        if (options.model.providerID !== this.booted.provider.provider) {
            if (this.holds > 0) {
                throw new DriverError("OPERATION_IN_PROGRESS", "the model configuration changed while jobs are running; retry once they finish");
            }
            await this.reboot(options.model.providerID);
        }
        const deps = this.graceMs === undefined ? {} : { graceMs: this.graceMs };
        return createSession(this.booted.client, options, deps);
    }
    async release(directory) {
        const dispose = this.booted.client.instance?.dispose;
        if (!dispose)
            return;
        try {
            await dispose.call(this.booted.client.instance, { directory }, { signal: AbortSignal.timeout(10_000) });
        }
        catch {
            // Best effort: a failed dispose must never fail a job.
        }
    }
    hold() {
        this.holds += 1;
        let held = true;
        return () => {
            if (!held)
                return;
            held = false;
            this.holds -= 1;
        };
    }
    /** Stop the detached server (and whatever it spawned). */
    stop() {
        this.stopped = true;
        const child = this.booted.child;
        this.booted.child = undefined;
        if (!child || child.pid === undefined)
            return;
        this.kill(child.pid, "SIGTERM");
        const timer = setTimeout(() => {
            if (child.exitCode === null)
                this.kill(child.pid, "SIGKILL");
        }, STOP_GRACE_MS);
        timer.unref?.();
    }
    /** Boot again for a different provider, refusing to do so under a live job. */
    async reboot(providerID) {
        const provider = {
            provider: providerID,
            via: providerID === "local" || providerID === "ollama" ? "config" : "login",
        };
        const route = fullRoute(provider.provider, loadConfig(this.root, this.env).models, this.env);
        const config = opencodeConfig(provider, route, { env: this.env });
        writeConfigDir(this.configDir, config);
        const old = this.booted;
        await this.stopChild(old.child);
        const booted = await boot({
            root: this.root,
            env: this.env,
            options: this.options,
            provider,
            route,
            config,
            fetchImpl: this.fetchImpl,
            bootTimeoutMs: this.bootTimeoutMs,
        });
        this.booted = booted;
    }
    async stopChild(child) {
        if (!child || child.pid === undefined || child.exitCode !== null)
            return;
        this.kill(child.pid, "SIGTERM");
        await new Promise((resolve) => {
            const timer = setTimeout(() => {
                if (child.exitCode === null)
                    this.kill(child.pid, "SIGKILL");
                resolve();
            }, STOP_GRACE_MS);
            timer.unref?.();
            child.on("exit", () => {
                clearTimeout(timer);
                resolve();
            });
        });
    }
}
async function boot(args) {
    const configDir = join(args.root, ".claude-local-driver", "opencode");
    writeConfigDir(configDir, args.config);
    const external = args.env.CLD_OPENCODE_URL;
    const password = args.options.password ?? args.env.CLD_OPENCODE_PASSWORD ?? randomBytes(24).toString("base64url");
    let url;
    let child;
    if (external) {
        url = external;
    }
    else {
        const launch = args.options.binary ? { command: args.options.binary, args: [] } : opencodeLaunch();
        const spawned = await spawnServer({
            spawnImpl: args.options.spawnImpl ?? defaultSpawn(),
            launch,
            configDir,
            password,
            env: args.env,
            timeoutMs: args.bootTimeoutMs,
        });
        url = spawned.url;
        child = spawned.child;
    }
    await checkHealth({ fetchImpl: args.fetchImpl, url, password, pin: OPENCODE_PIN });
    const client = await (args.options.createClientImpl ?? defaultCreateClient)({
        baseUrl: url,
        headers: authHeaders(password),
    });
    return { client, provider: args.provider, child };
}
/**
 * Create (and boot) the engine for `root`. A missing binary, SDK, or a server that does
 * not answer with the pinned version rejects with `ENGINE_UNAVAILABLE`.
 */
export async function createOpencodeEngine(options) {
    const env = options.env ?? process.env;
    const provider = options.provider ??
        (options.route ? providerOf(options.route.implement.providerID) : undefined) ??
        detectProvider(env) ??
        { provider: "opencode", via: "login" };
    let route;
    if (options.route) {
        route = options.route;
    }
    else {
        try {
            route = fullRoute(provider.provider, loadConfig(options.root, env).models, env);
        }
        catch {
            route = offlineRoute(provider);
        }
    }
    const config = opencodeConfig(provider, route, { env });
    const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    const bootTimeoutMs = options.bootTimeoutMs ?? BOOT_TIMEOUT_MS;
    const booted = await boot({
        root: options.root,
        env,
        options,
        provider,
        route,
        config,
        fetchImpl,
        bootTimeoutMs,
    });
    return new OpencodeEngineImpl({ root: options.root, env, options, booted });
}
//# sourceMappingURL=opencode.js.map