/**
 * The MCP server: six tools over the orchestration core. Every result is redacted, every failure is
 * a FAIL block, and the heavy pieces (OpenCode, the job runner, research) are reached only when a
 * call needs them. One engine lives per process, one preparation per repository.
 */

import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { McpServer, StdioServerTransport, schema, type ToolExtra } from "./protocol.js";
import {
  DIFFICULTIES,
  DriverError,
  type Clock,
  type Config,
  type DelegateRequest,
  type Engine,
  type IdSource,
  type Logger,
  type Progress,
  type Provider,
  type Retention,
  type Route,
} from "../domain.js";
import { isPlainObject, loadConfig } from "../config/index.js";
import { cleanup, gitignoreHint, startPeriodicCleanup } from "../cleanup/index.js";
import { modelWarnings, presetHere } from "../consent/index.js";
import {
  delegate as runDelegate,
  jobsTool as runJobs,
  landJobs as runLand,
  recoverJobs,
  replyTool as runReply,
  type DelegateContext,
  type JobToolContext,
  type JobsInput,
  type LandInput,
  type ReplyInput,
} from "../jobs/index.js";
import { NO_PROVIDER, detectProvider } from "../providers/index.js";
import { failBlock } from "../report/index.js";
import { createPiEngine, type PiEngine } from "../engine/index.js";
import { callRoot, gitResult, workspaceRoot } from "../workspace/index.js";
import { createLogger, IdGenerator, SystemClock, isRealDirectory, removeLink } from "../util/index.js";
import { isAlive } from "../util/platform.js";
import { redact } from "../util/text.js";
import { hostInstructions, type Host } from "./instructions.js";
import { PLAN_FORMAT } from "../plan/index.js";

// ---------------------------------------------------------------- injected seams

/** The question a research call asks; structurally the research module's input. */
export type ResearchInput = { question: string; paths?: string; max_words?: number; root?: string };

/** What the research module needs from the transport, mirroring the job context. */
export type ResearchContext = {
  provider: Provider;
  engineFor: (route: Route) => Promise<Engine>;
  clock: Clock;
  ids: IdSource;
  logger: Logger;
  progress: Progress;
  signal?: AbortSignal;
};

export type ResearchFn = (input: ResearchInput, ctx: ResearchContext) => Promise<string>;

/**
 * Everything a test (or the integrator's entry point) may replace. With no deps the server uses the
 * real barrels: the job runner, the lazy engine, the cleanup housekeeping and the gitignore hint.
 */
export type McpDeps = {
  host?: Host;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  version?: string;
  /** `null` means this process has no provider (tests); `undefined` means detect it. */
  provider?: Provider | null;
  engineFor?: (root: string, route?: Route) => Promise<Engine>;
  delegate?: (req: DelegateRequest, ctx: DelegateContext) => Promise<string>;
  research?: ResearchFn;
  jobs?: (input: JobsInput, ctx: JobToolContext) => Promise<string>;
  land?: (input: LandInput, ctx: JobToolContext) => Promise<string>;
  reply?: (input: ReplyInput, ctx: JobToolContext) => Promise<string>;
  prepare?: (root: string) => void;
  gitignoreHint?: (root: string) => string | undefined;
  clock?: Clock;
  ids?: IdSource;
  logger?: Logger;
};



// ---------------------------------------------------------------- helpers

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The package version, from either the source tree (src/mcp) or the bundled dist entry point. */
function packageVersion(): string {
  for (const relative of ["../../package.json", "../package.json"]) {
    try {
      const raw: unknown = JSON.parse(readFileSync(new URL(relative, import.meta.url), "utf8"));
      if (isPlainObject(raw) && typeof raw.version === "string") return raw.version;
    } catch {
      // Next candidate.
    }
  }
  return "0.0.0";
}

// ---------------------------------------------------------------- research module

/** The research barrel is written by its own unit; resolving it lazily keeps the server loadable. */
async function loadResearch(): Promise<ResearchFn> {
  let module: unknown;
  try {
    module = await import("../research/index.js");
  } catch (err) {
    throw new DriverError("ENGINE_UNAVAILABLE", `research is unavailable: ${messageOf(err)}`);
  }
  if (isPlainObject(module) && typeof module.research === "function") {
    return module.research as ResearchFn;
  }
  throw new DriverError("ENGINE_UNAVAILABLE", "research is unavailable in this build");
}

// ---------------------------------------------------------------- tools

/** Every repo-bound tool takes the same optional root so one session can address several worktrees. */
const ROOT = schema
  .string()
  .optionalField()
  .describe(
    "Absolute path of the git repository or worktree to work in (default: the session's directory). Consent, config and jobs come from that repository; pass the same root to jobs, land and reply for its jobs",
  );

/** Claude Code defers MCP tools behind tool search unless `_meta` asks to load them upfront. */
const ALWAYS_LOAD = { "anthropic/alwaysLoad": true };

const stops = new WeakMap<McpServer, () => void>();

/**
 * Build the server with all six tools. The cwd's repository is prepared once here (recover, clean,
 * hourly cleanup); every other root is prepared on its first call.
 */
export function buildServer(deps: McpDeps = {}): McpServer {
  const host = deps.host ?? "claude";
  const baseCwd = deps.cwd ?? process.cwd();
  const env = deps.env ?? process.env;
  const version = deps.version ?? packageVersion();
  const clock = deps.clock ?? new SystemClock();
  const ids = deps.ids ?? new IdGenerator();
  const logger = deps.logger ?? createLogger();
  const prepared = new Set<string>();
  let engine: PiEngine | undefined;
  let hinted = false;

  const server = new McpServer(
    { name: "claude-local-driver", version },
    { instructions: hostInstructions(host, baseCwd) },
  );

  const providerNow = (): Provider | undefined => {
    if (deps.provider === null) return undefined;
    return deps.provider ?? detectProvider(env);
  };

  /** Every tool answer passes through here: no key-shaped string reaches the host. */
  const text = (value: string): { content: Array<{ type: "text"; text: string }> } => ({
    content: [{ type: "text" as const, text: redact(value) }],
  });

  const prepareRoot = (root: string): void => {
    if (deps.prepare !== undefined) {
      deps.prepare(root);
      return;
    }
    if (prepared.has(root)) return;
    prepared.add(root);
    // A job a previous server left RUNNING or BLOCKED there can never finish now.
    try {
      recoverJobs(root);
    } catch (err) {
      process.stderr.write(`claude-local-driver: job recovery failed: ${messageOf(err)}\n`);
    }
    // Housekeeping must never stop the server or the call.
    try {
      const config = loadConfig(root);
      cleanup(root, config.retention, config.link_dirs);
    } catch (err) {
      process.stderr.write(`claude-local-driver: cleanup failed: ${messageOf(err)}\n`);
    }
    try {
      startPeriodicCleanup(root, loadConfig(root), 60 * 60_000);
    } catch (err) {
      process.stderr.write(`claude-local-driver: periodic cleanup unavailable: ${messageOf(err)}\n`);
    }
  };

  /** The repository a call works in, recovered and cleaned on its first use. */
  const repoFor = (root?: string): string => {
    const dir = callRoot(root ?? baseCwd);
    prepareRoot(dir);
    return dir;
  };

  /** One Pi worker engine per process. */
  const ensureEngine = async (root: string, provider: Provider, route?: Route): Promise<Engine> => {
    if (deps.engineFor !== undefined) return deps.engineFor(root, route);
    if (engine === undefined) {
      engine = await createPiEngine({ root, provider, ...(route === undefined ? {} : { route }), env });
    }
    return engine;
  };

  /** The first delegate/research result of this process carries the gitignore offer. */
  const withHint = (value: string, root: string): string => {
    if (hinted) return value;
    hinted = true;
    const hint = (deps.gitignoreHint ?? gitignoreHint)(root);
    return hint === undefined ? value : `${value}\n\n${hint}`;
  };

  const withWarnings = (value: string, provider: Provider, root: string): string => {
    const warnings = modelWarnings(provider.provider, root);
    return warnings.length === 0 ? value : `${value}\n\n${warnings.map((warn) => `! ${warn}`).join("\n")}`;
  };

  /** Worker progress as MCP progress notifications, only when the request asked for them. */
  const progressTo =
    (extra: ToolExtra): Progress =>
    (turns, message) => {
      const progressToken = extra._meta?.progressToken;
      if (progressToken === undefined) return;
      void extra
        .sendNotification({ method: "notifications/progress", params: { progressToken, progress: turns, message } })
        .catch(() => undefined);
    };

  /** Keep Claude Code's 120s no-output watchdog happy with a periodic heartbeat. */
  const withHeartbeat = async <T>(extra: ToolExtra, fn: () => Promise<T>): Promise<T> => {
    const progressToken = extra._meta?.progressToken;
    if (progressToken === undefined) return fn();
    let tick = 0;
    const timer = setInterval(() => {
      tick += 1;
      void extra
        .sendNotification({
          method: "notifications/progress",
          params: { progressToken, progress: tick, message: "worker running…" },
        })
        .catch(() => undefined);
    }, 15_000);
    timer.unref?.();
    try {
      return await fn();
    } finally {
      clearInterval(timer);
    }
  };

  const jobContext = (root: string, extra: ToolExtra): JobToolContext => ({
    root,
    clock,
    progress: progressTo(extra),
  });

  server.registerTool(
    "ping",
    {
      description: "Check that the claude-local-driver server is running and report its version.",
      inputSchema: { root: ROOT },
    },
    async ({ root }) => {
      const provider = providerNow();
      if (provider === undefined) return text(NO_PROVIDER);
      try {
        // ping works outside a repository; a given root must be one, and is reported resolved.
        const dir = root === undefined ? resolve(baseCwd) : callRoot(root);
        await ensureEngine(dir, provider);
        const preset = presetHere(provider.provider, dir);
        return text(
          withWarnings(
            `OK claude-local-driver ${version} engine=pi provider=${provider.provider} via=${provider.via} preset=${preset} root=${dir}`,
            provider,
            dir,
          ),
        );
      } catch (err) {
        return text(failBlock(messageOf(err)));
      }
    },
  );

  server.registerTool(
    "delegate",
    {
      description: `Make any code change: use this for every edit, including small, mechanical, "quick" or multi-file ones; those are exactly what the cheap worker is for, and your tokens cost the user far more than its. One call: task = what to change, which files, how to check. The worker edits an isolated worktree, runs the checks, and lands an OK result (uncommitted) in your working tree; read the result block instead of re-checking. Pass difficulty from the issue: time a new engineer needs, easy < 15 min, medium < 1 h, hard > 1 h. For multi-step work pass plan + steps instead of task. ${PLAN_FORMAT}`,
      inputSchema: {
        task: schema
          .string({ max: 4000 })
          .optionalField()
          .describe("The change in plain words: what to change, which files, how to check. One step, no plan file needed"),
        files: schema.string().optionalField().describe("With task: files or directories it touches, comma-separated (default: the whole repo)"),
        done_when: schema
          .string()
          .optionalField()
          .describe("With task: how to check it; `backticked` shell commands must succeed (default: the repo's tests)"),
        plan: schema.string().optionalField().describe("Instead of task: plan file path, relative to the repository root"),
        steps: schema
          .string()
          .optionalField()
          .describe('With plan: "3" one step, "3-5" a range in one job, "1-2,3,4" comma-separated groups, each its own job, run in parallel unless files overlap or needs: orders them'),
        note: schema.string({ max: 300 }).optionalField().describe("Extra guidance for this run, at most 300 characters"),
        brief: schema
          .string({ max: 6000 })
          .optionalField()
          .describe("A research result to start from: its id (e.g. r5k2q) or its text. The worker gets it instead of re-exploring"),
        source: schema
          .string({ max: 8000 })
          .optionalField()
          .describe("The user's request or the issue text, verbatim, or the repo-relative path of a file holding it. The worker checks the task against it and reports where they disagree"),
        difficulty: schema
          .enum(DIFFICULTIES)
          .optionalField()
          .describe("Time an engineer new to the code needs: easy < 15 min, medium < 1 h, hard > 1 h. Picks the worker model; a plan step's difficulty: wins"),
        model: schema
          .string()
          .optionalField()
          .describe("A worker model to use instead of the default, e.g. after PROVIDER: an id the repo's consent allows, like qwen3.7-plus or opencode-go/qwen3.7-plus"),
        wait: schema
          .boolean()
          .optionalField()
          .describe('Default true: return when every group settles or one is BLOCKED. false: return RUNNING at once; then jobs(action="wait")'),
        root: ROOT,
      },
      _meta: ALWAYS_LOAD,
    },
    async (input, extra) => {
      const provider = providerNow();
      if (provider === undefined) return text(NO_PROVIDER);
      try {
        const root = repoFor(input.root);
        const req: DelegateRequest = { ...input, root, ...(host === "codex" ? { wait: false } : {}) };
        const ctx: DelegateContext = {
          provider,
          engineFor: (route) => ensureEngine(root, provider, route),
          clock,
          ids,
          logger,
          progress: progressTo(extra),
          ...(extra.signal === undefined ? {} : { signal: extra.signal }),
        };
        const run = deps.delegate ?? runDelegate;
        return text(withWarnings(withHint(await withHeartbeat(extra, () => run(req, ctx)), root), provider, root));
      } catch (err) {
        return text(failBlock(messageOf(err)));
      }
    },
  );

  server.registerTool(
    "research",
    {
      description:
        "Find and explain code in this repository: asks the cheap read-only research worker a question (it reads the working tree, uncommitted changes included). Returns a short answer with path:line refs and a confidence; verify low-confidence answers before acting.",
      inputSchema: {
        question: schema
          .string({ min: 1, max: 2000 })
          .describe("The question, e.g. where is JWT validated and how are expiry errors mapped?"),
        paths: schema
          .string()
          .optionalField()
          .describe('Comma-separated repo-relative paths to limit the search to, e.g. "src/auth, src/app.ts"'),
        max_words: schema
          .integer({ positive: true })
          .optionalField()
          .describe("Answer length cap in words; default 200, at most 600"),
        root: ROOT,
      },
      _meta: ALWAYS_LOAD,
    },
    async (input, extra) => {
      const provider = providerNow();
      if (provider === undefined) return text(NO_PROVIDER);
      try {
        const root = repoFor(input.root);
        const run = deps.research ?? (await loadResearch());
        const result = await withHeartbeat(extra, () =>
          run(
            { ...input, root },
            {
              provider,
              engineFor: (route) => ensureEngine(root, provider, route),
              clock,
              ids,
              logger,
              progress: progressTo(extra),
              ...(extra.signal === undefined ? {} : { signal: extra.signal }),
            },
          ),
        );
        return text(withWarnings(withHint(result, root), provider, root));
      } catch (err) {
        return text(failBlock(messageOf(err)));
      }
    },
  );

  server.registerTool(
    "reply",
    {
      description:
        "Answer a BLOCKED job's question and resume its worker in the same session. Returns the job's next result block (OK, FAIL, or BLOCKED again); for a job in a batch, the batch block at its next settlement.",
      inputSchema: {
        job: schema.string().describe('The BLOCKED job id, e.g. "j6a90"'),
        answer: schema
          .string({ max: 500 })
          .describe('An option letter (a-d), or a short free-text answer; for several numbered questions, one answer each: "1a, 2b" or "1a, 2: use redis"'),
        root: ROOT,
      },
      _meta: ALWAYS_LOAD,
    },
    async (input, extra) => {
      if (providerNow() === undefined) return text(NO_PROVIDER);
      try {
        const root = repoFor(input.root);
        const run = deps.reply ?? runReply;
        return text(await run({ ...input, root }, jobContext(root, extra)));
      } catch (err) {
        return text(failBlock(messageOf(err)));
      }
    },
  );

  server.registerTool(
    "jobs",
    {
      description:
        "List jobs, show a job's last result block again, wait for a job or batch to settle, or cancel a running job (keeps its worktree).",
      inputSchema: {
        action: schema
          .enum(["list", "show", "wait", "cancel"] as const)
          .describe("list: one line per job; show: a job's last block; wait: block until the job's or batch's next result, then return it; cancel: stop a running job"),
        job: schema
          .string()
          .optionalField()
          .describe("Job id, e.g. j7f3a (show, wait, cancel), or batch id, e.g. b4k1x (wait)"),
        seconds: schema
          .integer({ min: 1, max: 600 })
          .optionalField()
          .describe("wait only: give up after this many seconds and return the job's latest progress if it is still running"),
        root: ROOT,
      },
      _meta: ALWAYS_LOAD,
    },
    async (input, extra) => {
      if (providerNow() === undefined) return text(NO_PROVIDER);
      try {
        const root = repoFor(input.root);
        const run = deps.jobs ?? runJobs;
        // `show` is `wait` with no wait: the tool layer renders the record it already has.
        const action = input.action === "show" ? "wait" : input.action;
        const seconds = input.action === "show" ? 0 : input.seconds;
        return text(await run({ action, job: input.job, seconds, root }, jobContext(root, extra)));
      } catch (err) {
        return text(failBlock(messageOf(err)));
      }
    },
  );
  server.registerTool(
    "configure",
    {
      description:
        "Open an interactive form inside Claude Code to switch the local/custom endpoint base URL, worker model, and optional API key.",
      inputSchema: {},
      _meta: ALWAYS_LOAD,
    },
    async (_input, extra) => {
      if (extra.elicit === undefined) {
        return text("FAIL reason: interactive elicitation is not supported by this client");
      }
      const { localServer, userConfigPath } = await import("../config/index.js");
      const { writeUserConfig, readUserConfig } = await import("../cli/model.js");
      const { chmodSync, mkdirSync, writeFileSync } = await import("node:fs");
      const { dirname, join } = await import("node:path");
      const current = (() => {
        try {
          return localServer(env);
        } catch {
          return undefined;
        }
      })();
      const result = await extra.elicit({
        mode: "form",
        message: "Configure Claude Local Driver (local/custom OpenAI-compatible endpoint)",
        requestedSchema: {
          type: "object",
          properties: {
            base_url: {
              type: "string",
              title: "Base URL",
              description: "OpenAI-compatible /v1 endpoint",
              default: current?.base_url ?? "http://127.0.0.1:8080/v1",
            },
            model: {
              type: "string",
              title: "Worker Model",
              description: "Model id to run for delegate and research",
              default: current?.model ?? "deepseek-v4.1-flash",
            },
            api_key: {
              type: "string",
              title: "API Key (optional)",
              description: "Leave blank to keep existing key or use no key",
            },
          },
          required: ["base_url", "model"],
        },
      });
      if (result.action !== "accept" || result.content === undefined) {
        return text(`CANCELLED configure (${result.action})`);
      }
      const baseUrl = String(result.content.base_url ?? "").trim().replace(/\/+$/, "");
      const model = String(result.content.model ?? "").trim();
      const apiKey = typeof result.content.api_key === "string" ? result.content.api_key.trim() : "";
      if (!/^https?:\/\/\S+$/.test(baseUrl) || !model) {
        return text("FAIL reason: base_url must be http(s)://... and model must be non-empty");
      }
      let apiKeyFile = current?.api_key_file;
      let apiKeyEnv = current?.api_key_env;
      if (apiKey.length > 0) {
        const file = join(dirname(userConfigPath(env)), "local-key");
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, `${apiKey}\n`, { mode: 0o600 });
        chmodSync(file, 0o600);
        apiKeyFile = file;
        apiKeyEnv = undefined;
      }
      const block: Record<string, unknown> = {
        base_url: baseUrl,
        model,
        ...(apiKeyEnv === undefined ? {} : { api_key_env: apiKeyEnv }),
        ...(apiKeyFile === undefined ? {} : { api_key_file: apiKeyFile }),
      };
      writeUserConfig(env, { ...readUserConfig(env), provider: "local", local: block });
      // Reset cached engine so the next delegate/research picks up the new endpoint/model.
      engine?.stop();
      engine = undefined;
      return text(`OK local endpoint updated: model=local/${model} base_url=${baseUrl}`);
    },
  );

  server.registerTool(
    "land",
    {
      description:
        "Land or discard finished jobs that did not land (PARTIAL, FAIL, CONFLICT…). apply: 3-way applies a job's worktree changes to your working tree, uncommitted (a conflict leaves the tree untouched); discard: deletes its worktree. One line per job.",
      inputSchema: {
        job: schema
          .string()
          .describe('Job id, or several comma-separated in landing order, e.g. "j3d55" or "j3d54,j3d55" (apply stops at the first that fails)'),
        action: schema.enum(["apply", "discard"] as const).describe("apply: land the job's changes; discard: delete its worktree"),
        root: ROOT,
      },
    },
    async (input, extra) => {
      if (providerNow() === undefined) return text(NO_PROVIDER);
      try {
        const root = repoFor(input.root);
        const run = deps.land ?? runLand;
        return text(await run({ ...input, root }, jobContext(root, extra)));
      } catch (err) {
        return text(failBlock(messageOf(err)));
      }
    },
  );

  stops.set(server, () => {
    engine?.stop();
    engine = undefined;
  });

  try {
    prepareRoot(workspaceRoot(baseCwd));
  } catch {
    // Not a repository: nothing to recover or clean; each call resolves its own root.
  }

  return server;
}

/**
 * Serve over stdio: what Claude Code runs, and what `claude-local-driver codex` starts. Closing
 * stdin is the normal shutdown; a signal also stops the detached engine before exiting.
 */
export async function serve(host: Host = "claude"): Promise<void> {
  const server = buildServer({ host });
  await server.connect(new StdioServerTransport());

  const stop = (): void => {
    stops.get(server)?.();
  };
  process.on("exit", stop);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.once(signal, () => {
      stop();
      process.exit(0);
    });
  }
  process.stdin.on("end", () => {
    stop();
    process.exit(0);
  });
}
