/**
 * The job runner: one `runGroup` call is one job's explicit lifecycle, from the
 * start gate and worktree to verification, reproduction, landing, redo and the
 * atomic record. `delegate` resolves consent and the plan before any job exists.
 */
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { DriverError, } from "../domain.js";
import { addAllowCommand, loadConfig } from "../config/index.js";
import { consentGate } from "../consent/index.js";
import { parsePlan, inlinePlanSource, selectGroups } from "../plan/index.js";
import { NO_SUMMARY, failBlock, renderConsent, renderJob } from "../report/index.js";
import { chain, escalationSkip, modelName, recordSpend, routeModels, runRouted, tierModel, usedBalance, } from "../routing/index.js";
import { envFailure, errorTail, runVerify, verifyCommands } from "../verify/index.js";
import { canAlwaysAllow, commandPrefix, isHardDenied, projectScripts, workerRuleset, } from "../permissions/index.js";
import { callRoot, conflictPaths, createWorktree, gitResult, hasCommits, jobWorktree, land, leftoverMarkers, operationInProgress, removeWorktree, reapply, worktreeDiff, } from "../workspace/index.js";
import { ensureDir, readTextFile, writeTextAtomic } from "../util/atomic.js";
import { isAlive } from "../util/platform.js";
import { clip, redact } from "../util/text.js";
import { normalisePath } from "../util/platform.js";
import { SystemClock } from "../util/log.js";
import { JobBudget } from "./budget.js";
import { runAttempts } from "./attempts.js";
import { InteractionGate, notWaitingReason } from "./questions.js";
import { checkRepro } from "./repro.js";
import { finalizeRecord, isLiveJob, markLive, newJobDir, readRecord, records as readRecords, RecordWriter, timeMs, unmarkLive, } from "./record.js";
import { runBatch } from "./batch.js";
import { integrateLater } from "./integration.js";
const MAX_FIXES = 2;
const FINDINGS_MS = 30_000;
const REASON_MAX = 600;
const DIFFICULTY_SCALE = { easy: 1, medium: 2, hard: 3 };
const scaleOf = (difficulty) => DIFFICULTY_SCALE[difficulty ?? "easy"];
function fixLikeOf(run) {
    if (run.fix !== undefined)
        return true;
    return run.group.steps.some((step) => {
        const kind = step.fields["kind"];
        if (kind === "fix")
            return true;
        const text = `${step.title}\n${step.fields["do"] ?? ""}\n${step.fields["done-when"] ?? ""}`;
        return /\b(?:fix|bug|regression|error|failing|broken)\b/i.test(text);
    });
}
function difficultyOf(input, group) {
    if (input.difficulty !== undefined)
        return input.difficulty;
    for (const step of group.steps) {
        const value = step.fields["difficulty"];
        if (value === "easy" || value === "medium" || value === "hard")
            return value;
    }
    return undefined;
}
/** The model a job requests: an explicit allowed name, else the difficulty tier. */
function selectModel(route, input) {
    const wanted = input.model?.trim();
    if (wanted !== undefined && wanted.length > 0) {
        const match = routeModels(route).find((model) => modelName(model) === wanted || model.id === wanted || wanted.endsWith(`/${model.id}`));
        if (match !== undefined)
            return match;
    }
    return tierModel(route, input.difficulty);
}
function checkCommands(run, config) {
    if (run.fix !== undefined)
        return [run.fix.cmd];
    const doneWhen = run.group.steps
        .map((step) => step.fields["done-when"])
        .filter((value) => typeof value === "string" && value.length > 0);
    return verifyCommands(doneWhen, config.test_cmd);
}
function stepsLabel(group) {
    return group.steps.map((step) => step.id).join(",") || group.label;
}
function buildPrompt(shared) {
    const { group, input, plan } = shared;
    const lines = [`# ${plan.title}`];
    if (plan.context.length > 0)
        lines.push("", plan.context);
    if (input.brief !== undefined && input.brief.trim().length > 0) {
        lines.push("", "## Brief", input.brief.trim());
    }
    if (input.source !== undefined && input.source.trim().length > 0) {
        lines.push("", "## Source", input.source.trim());
    }
    lines.push("");
    for (const step of group.steps) {
        lines.push(step.text.trimEnd(), "");
    }
    const fix = shared.fix;
    if (fix !== undefined) {
        lines.push("## Integration check", `The combined tree does not pass \`${fix.cmd}\`:`, "", ...fix.error.map((line) => `- ${line}`), "");
        lines.push("Fix the combined tree so that check passes. Do not revert earlier steps.");
    }
    if (input.note !== undefined && input.note.trim().length > 0) {
        lines.push(`Note: ${input.note.trim()}`);
    }
    lines.push("Work only inside this worktree. When the step is done, call the finish tool with summary, risks, review ranges and, for a fix, the reproduction command.");
    return lines.join("\n");
}
function fixPrompt(number, attempt) {
    return [
        `Verification still fails (self-fix ${number} of ${MAX_FIXES}).`,
        ...attempt.tail.map((line) => `  ${line}`),
        "",
        "Fix the cause of this failure in the worktree, then call finish again. If the failure is environmental, say so in risks.",
    ].join("\n");
}
function escalationPrompt(attempt) {
    return [
        "The previous model could not make the checks pass. Continue in this same session and fix the remaining failure.",
        ...attempt.tail.map((line) => `  ${line}`),
        "",
        "Run the check yourself if useful, then call finish with what you changed.",
    ].join("\n");
}
function findingsPrompt() {
    return [
        "The job is out of budget. Do not use any tools.",
        "In at most 600 characters, say where the bug is, your hypothesis, and what you ruled out.",
    ].join("\n");
}
/** Repo-relative changed paths, from porcelain status. */
function dirtyPaths(worktree) {
    const result = gitResult(worktree.path, ["status", "--porcelain", "--untracked-files=all"]);
    if (!result.ok)
        return [];
    const paths = [];
    for (const line of result.stdout.split("\n")) {
        const entry = line.slice(3).trim();
        if (entry.length === 0)
            continue;
        const renamed = entry.split(" -> ");
        paths.push((renamed.at(-1) ?? entry).replace(/^"|"$/g, ""));
    }
    return paths;
}
function deferred() {
    let resolve;
    const promise = new Promise((done) => {
        resolve = done;
    });
    return { promise, resolve };
}
/** A small settlement primitive: a waiter resolves at the next fire, never loses one. */
function settlement() {
    let waiters = [];
    return {
        next: () => new Promise((done) => waiters.push(done)),
        fire: () => {
            const pending = waiters;
            waiters = [];
            for (const done of pending)
                done();
        },
    };
}
class JobRun {
    job;
    dir;
    shared;
    writer;
    budget;
    gate;
    record_;
    settle = settlement();
    outcome = deferred();
    done = deferred();
    started;
    phase = { name: "queued" };
    selection;
    chain;
    worktree;
    session;
    commands = [];
    capTurns = 0;
    seenTurns = new Set();
    lastSummarised = "";
    failedStop;
    permissionAsks = 0;
    refused = new Set();
    interrupt;
    verifyAbort;
    abortListener;
    finishReport;
    verifyRuns = [];
    failedRun;
    envReason;
    lastTail = [];
    initialPrompt = "";
    dirtySeen = new Set();
    dirtyAtTurn = 0;
    finished = false;
    blockedNow = false;
    doneNow = false;
    constructor(shared) {
        this.shared = shared;
        const { job, dir } = newJobDir(shared.root, shared.ids);
        this.job = job;
        markLive(job);
        this.dir = dir;
        this.started = shared.clock.now();
        this.writer = new RecordWriter(dir, shared.clock);
        const difficulty = difficultyOf(shared.input, shared.group);
        const requested = selectModel(shared.route, { ...shared.input, difficulty });
        const scale = scaleOf(difficulty);
        const turnCap = Math.max(1, shared.config.limits.max_turns * scale);
        const groupRun = shared;
        this.selection = {
            requested,
            requestedName: modelName(requested),
            fallbacks: shared.route.fallbacks.map(modelName),
            turnCap,
            scale,
            fixLike: fixLikeOf(groupRun),
        };
        this.record_ = {
            format: "claude-local-driver/1",
            job,
            batch: shared.batch,
            kind: this.selection.fixLike ? "fix" : "implement",
            status: "RUNNING",
            landed: false,
            plan: shared.input.plan,
            steps: stepsLabel(shared.group),
            provider: shared.provider.provider,
            pid: process.pid,
            models: {
                requested: this.selection.requestedName,
                final: modelName(requested),
                escalated: false,
                fallbacks: [...this.selection.fallbacks],
            },
            ...(difficulty === undefined ? {} : { difficulty }),
            baseline: { head: null, stash: null, tree: null },
            worktree: null,
            sessionID: null,
            tried: [],
            summary: NO_SUMMARY,
            changed: [],
            risks: [],
            review: [],
            missing: [],
            verify: [],
            selfFix: 0,
            redo: 0,
            autoRejected: [],
            usage: { turns: 0, costUsd: 0 },
            timing: { startedAt: new Date(this.started), endedAt: null, ms: 0 },
        };
        this.budget = new JobBudget({
            maxTurns: Number.MAX_SAFE_INTEGER,
            maxMinutes: shared.config.limits.max_minutes,
            maxCostUsd: shared.config.limits.max_cost_usd,
        }, shared.clock, (stop) => {
            this.failedStop = stop;
            if (stop.cap !== "turns")
                this.interrupt?.abort();
        });
        this.gate = new InteractionGate({
            job,
            root: shared.root,
            clock: shared.clock,
            blockedMs: shared.config.limits.max_blocked_minutes * 60_000,
            record: () => this.record_,
            update: (patch) => {
                Object.assign(this.record_, patch);
                this.write();
            },
            onPause: () => {
                this.phase = { name: "blocked", since: new Date(this.shared.clock.now()) };
                this.budget.pause();
            },
            onResume: () => {
                this.phase = { name: "working", attempt: "initial" };
                this.blockedNow = false;
                this.budget.resume();
            },
            onBlock: () => {
                this.phase = { name: "blocked", since: new Date(this.shared.clock.now()) };
                this.blockedNow = true;
                this.write();
                this.settle.fire();
                this.outcome.resolve(renderJob(this.record_));
            },
            onAlways: (prefix) => {
                try {
                    addAllowCommand(this.shared.root, prefix);
                }
                catch (err) {
                    this.log("warn", "could not save allow_commands", { error: err.message });
                }
            },
        });
        this.write();
        this.writer.request({
            job,
            batch: shared.batch,
            plan: shared.input.plan,
            steps: this.record_.steps,
            group: shared.group.label,
            requestedModel: this.selection.requestedName,
            fix: shared.fix ?? null,
            note: shared.input.note ?? null,
        });
        liveHandles.set(job, { root: shared.root, run: this });
    }
    handle() {
        return {
            job: this.job,
            outcome: this.outcome.promise,
            done: this.done.promise,
            record: () => this.record_,
            settles: () => (this.blockedNow || this.doneNow ? Promise.resolve() : this.settle.next()),
        };
    }
    async start() {
        try {
            await this.lifecycle();
        }
        catch (err) {
            this.failJob(err);
        }
    }
    cancel(reason = "job cancelled") {
        if (this.finished)
            return;
        this.budget.cancel(reason);
        this.interrupt?.abort();
        this.verifyAbort?.abort();
        this.gate.expire(undefined, reason);
    }
    async lifecycle() {
        try {
            if (this.shared.start !== undefined) {
                this.phase = { name: "queued" };
                const reason = await this.shared.start;
                if (reason !== undefined) {
                    this.failBeforeStart(reason);
                    return;
                }
            }
            this.phase = { name: "preparing" };
            await this.prepare();
            await this.work();
        }
        catch (err) {
            this.failJob(err);
            return;
        }
        finally {
            this.finalize();
        }
    }
    async prepare() {
        const shared = this.shared;
        let worktree;
        try {
            worktree = createWorktree(shared.root, this.job, shared.config.link_dirs);
        }
        catch (err) {
            throw new DriverError("NOT_A_REPOSITORY", `cannot create the worktree: ${err.message}`);
        }
        this.worktree = worktree;
        this.record_.baseline = { head: worktree.head, stash: worktree.stash || null, tree: worktree.base };
        this.record_.worktree = relative(shared.root, worktree.path).replace(/\\/g, "/");
        this.commands = checkCommands(shared, shared.config);
        this.initialPrompt = buildPrompt(shared);
        this.chain = chain(this.selection.requested, shared.route.fallbacks);
        this.write();
        const scripts = projectScripts(worktree.path);
        const rules = workerRuleset({
            scripts: scripts.scripts,
            exact: [...scripts.exact, ...this.commands],
            allowCommands: shared.config.allow_commands,
            linked: worktree.linked,
            onBlockedCommand: shared.config.on_blocked_command,
        });
        const session = await shared.engine.start({
            directory: worktree.path,
            model: this.selection.requested,
            agent: "worker",
            rules,
            step: { label: shared.group.label, title: shared.plan.title },
            onEvent: (event) => this.onEvent(event),
            askQuestions: (questions) => this.askQuestions(questions),
            askPermission: (request) => this.askPermission(request),
            signal: shared.signal,
        });
        this.session = session;
        this.record_.sessionID = session.id;
        this.phase = { name: "working", attempt: "initial" };
        this.budget.startClock();
        this.abortListener = () => this.cancel("the host session ended");
        shared.signal?.addEventListener("abort", this.abortListener, { once: true });
        if (shared.signal?.aborted === true)
            this.cancel("the host session ended");
        this.write();
    }
    async work() {
        if (this.session === undefined || this.worktree === undefined) {
            throw new DriverError("ENGINE_UNAVAILABLE", "the worker session did not start");
        }
        this.dirtySeen = new Set(dirtyPaths(this.worktree));
        this.dirtyAtTurn = this.budget.turnsUsed();
        const escalation = this.shared.route.escalation;
        const attempt = await runAttempts({
            budget: this.budget,
            turnCap: this.selection.turnCap,
            escalationCap: Math.min(this.shared.config.limits.max_turns, 15),
            initialPrompt: this.initialPrompt,
            runPrompt: (kind, prompt, cap, model) => this.prompt(kind, prompt, cap, model),
            verify: () => this.verify(),
            fixPrompt,
            escalationPrompt,
            escalationSkip: () => {
                const spent = this.session?.totals().spend ?? {};
                return escalationSkip(escalation, this.chain, this.shared.config.escalation_skip_at, spent);
            },
            hasDiff: () => {
                if (this.worktree === undefined)
                    return false;
                return dirtyPaths(this.worktree).length > 0;
            },
            tried: this.record_.tried,
        });
        this.finishReport = attempt.finish ?? this.finishReport;
        this.verifyRuns = attempt.runs;
        this.failedRun = attempt.failed;
        this.envReason = attempt.env;
        this.lastTail = attempt.tail;
        const stop = attempt.stop ?? this.failedStop;
        if (stop !== undefined)
            this.failedStop = stop;
        if (attempt.escalationRan) {
            this.record_.models.escalated = true;
            this.record_.models.final = modelName(this.chain.current);
        }
        if (stop !== undefined &&
            (stop.cap === "turns" || stop.cap === "minutes" || stop.cap === "cost") &&
            this.finishReport === undefined &&
            this.session !== undefined) {
            const found = await this.findings();
            if (found !== undefined)
                this.record_.found = found;
        }
        if (this.worktree === undefined)
            return;
        const diff = worktreeDiff(this.worktree);
        this.record_.changed = diff.changed;
        this.writer.diff(diff.patch);
        this.write();
        let status = this.decideStatus(attempt);
        if (status === "OK" && diff.changed.length === 0) {
            status = "FAIL";
            this.record_.reason = this.record_.reason ?? "the worker made no changes";
        }
        if (status === "OK") {
            await this.reproCheck(diff.changed);
            status = this.decideStatus(attempt);
            if (status === "OK") {
                const landed = await this.parkAndLand(diff.patch, diff.changed);
                if (!landed)
                    status = this.record_.status === "CONFLICT" ? "CONFLICT" : "FAIL";
            }
        }
        this.record_.status = status;
        if (status !== "RUNNING" && this.record_.timing.endedAt === null) {
            this.record_.timing = {
                ...this.record_.timing,
                endedAt: new Date(this.shared.clock.now()),
                ms: Math.max(0, this.shared.clock.now() - this.started),
            };
        }
        this.phase = { name: "done", status };
        this.write();
    }
    decideStatus(attempt) {
        const stop = this.failedStop;
        const hasDiff = this.record_.changed.length > 0;
        if (stop !== undefined) {
            switch (stop.cap) {
                case "turns":
                    return hasDiff && this.failedRun === undefined && this.envReason === undefined ? "PARTIAL" : "FAIL";
                case "minutes":
                    return "TIMEOUT";
                case "cost":
                case "provider":
                    return "BUDGET";
                case "cancel":
                    return "CANCELLED";
                case "down":
                    return "PROVIDER";
                default:
                    return "FAIL";
            }
        }
        if (this.envReason !== undefined) {
            this.record_.check = "env";
            this.record_.error = [this.envReason];
            return "FAIL";
        }
        if (this.failedRun !== undefined) {
            this.record_.error = this.lastTail.length > 0 ? this.lastTail : [`\`${this.failedRun.cmd}\` failed`];
            return "FAIL";
        }
        if (!attempt.passed) {
            this.record_.error = this.record_.error ?? ["verification failed"];
            return "FAIL";
        }
        if (attempt.errors.length > 0 && this.finishReport === undefined) {
            this.record_.error = attempt.errors;
            return "FAIL";
        }
        return "OK";
    }
    async reproCheck(changed) {
        if (this.worktree === undefined || this.record_.kind !== "fix")
            return;
        const claim = this.finishReport?.repro;
        if (claim === undefined || claim.trim().length === 0) {
            this.record_.repro = "none";
            this.record_.risks.push("repro: none, the worker reported no reproduction command");
            return;
        }
        this.phase = { name: "verifying" };
        const result = await checkRepro(this.worktree, claim, this.commands, this.verifyRuns, changed, this.verifyAbort?.signal);
        if (result.repro !== undefined)
            this.record_.repro = result.repro;
        if (result.risk !== undefined)
            this.record_.risks.push(result.risk);
        this.write();
    }
    // ------------------------------------------------------------ prompts
    async prompt(kind, text, capTurns, model) {
        const session = this.session;
        if (session === undefined) {
            throw new DriverError("ENGINE_UNAVAILABLE", "the worker session is gone");
        }
        this.capTurns = capTurns;
        this.seenTurns = new Set();
        this.interrupt = new AbortController();
        const interrupt = this.interrupt;
        const onHostAbort = () => interrupt.abort();
        if (this.shared.signal?.aborted === true)
            interrupt.abort();
        else
            this.shared.signal?.addEventListener("abort", onHostAbort, { once: true });
        const phaseAttempt = kind === "redo" ? "redo" : kind === "initial" ? "initial" : kind === "self-fix" ? "self-fix" : "escalation";
        this.phase = { name: "working", attempt: phaseAttempt };
        this.write();
        let result;
        try {
            if (kind === "escalation") {
                const escalation = model ?? this.shared.route.escalation;
                if (escalation !== undefined)
                    this.record_.models.final = modelName(escalation);
                result = await runRouted(session, text, this.chain, this.shared.provider.provider, escalation, interrupt.signal);
            }
            else {
                result = await runRouted(session, text, this.chain, this.shared.provider.provider, undefined, interrupt.signal);
            }
        }
        finally {
            this.shared.signal?.removeEventListener("abort", onHostAbort);
        }
        this.syncUsage();
        const errors = [];
        if (result.error !== undefined)
            errors.push(result.error);
        if (result.finish !== undefined) {
            this.finishReport = result.finish;
            this.writer.finish(result.finish);
        }
        let stop = this.failedStop;
        if (result.budget !== undefined)
            stop = { cap: "provider", reason: result.budget };
        if (result.provider !== undefined)
            stop = { cap: "down", reason: result.provider };
        if (this.gate.expired) {
            stop = { cap: "cancel", reason: this.gate.expiredBecause ?? "the reply wait expired" };
        }
        if (stop === undefined && result.finish === undefined && this.budget.turnsUsed() >= capTurns) {
            stop = { cap: "turns", reason: `turn cap reached (${capTurns} turns)` };
        }
        if (stop !== undefined) {
            this.failedStop = stop;
            this.budget.stop(stop);
        }
        this.failFast();
        this.write();
        return { result, ...(stop === undefined ? {} : { stop }), ...(result.finish === undefined ? {} : { finish: result.finish }), errors };
    }
    onEvent(event) {
        this.writer.event(this.redactedEvent(event));
        if (event.type === "tool") {
            if (event.status === "running") {
                if (!this.seenTurns.has(event.turn)) {
                    this.seenTurns.add(event.turn);
                    this.budget.chargeTurn();
                    if (this.budget.turnsUsed() > this.capTurns) {
                        this.failedStop = {
                            cap: "turns",
                            reason: `turn cap reached (${this.capTurns} turns)`,
                        };
                        this.interrupt?.abort();
                    }
                }
                const target = toolTarget(event);
                const seconds = Math.round((this.shared.clock.now() - this.started) / 1000);
                this.progress(`turn ${event.turn} tool ${event.tool}${target === undefined ? "" : ` ${target}`} ${seconds}s`);
            }
        }
        else if (event.type === "usage") {
            this.syncUsage(event.usage.costUsd, event.turns);
        }
        else if (event.type === "error") {
            this.log("warn", "worker error", { error: event.message });
        }
    }
    redactedEvent(event) {
        try {
            return JSON.parse(redact(JSON.stringify(event)));
        }
        catch {
            return event;
        }
    }
    syncUsage(costOverride, turnsOverride) {
        const totals = this.session?.totals();
        if (totals !== undefined) {
            this.record_.usage.turns = turnsOverride ?? Math.max(this.record_.usage.turns, totals.turns);
            this.record_.usage.calls = totals.calls;
            const previous = this.record_.usage.costUsd;
            this.record_.usage.costUsd = totals.usage.costUsd;
            if (totals.usage.costUsd > previous)
                this.budget.chargeCost(totals.usage.costUsd - previous);
        }
        else if (costOverride !== undefined) {
            const previous = this.record_.usage.costUsd;
            this.record_.usage.costUsd = Math.max(this.record_.usage.costUsd, costOverride);
            if (this.record_.usage.costUsd > previous)
                this.budget.chargeCost(this.record_.usage.costUsd - previous);
        }
        this.write();
    }
    /** Fail fast on a fix that keeps editing nothing new; turn cap follows. */
    failFast() {
        if (this.worktree === undefined || !this.selection.fixLike)
            return;
        const paths = dirtyPaths(this.worktree);
        const fresh = paths.filter((path) => !this.dirtySeen.has(path));
        if (fresh.length > 0) {
            this.dirtySeen = new Set(paths);
            this.dirtyAtTurn = this.budget.turnsUsed();
            return;
        }
        const allowance = Math.max(1, this.shared.config.limits.repro_by_turns * this.selection.scale);
        if (this.budget.turnsUsed() - this.dirtyAtTurn >= allowance && this.failedStop === undefined) {
            this.failedStop = {
                cap: "turns",
                reason: `no edits for ${allowance} turns; the fix did not make progress`,
            };
            this.budget.stop(this.failedStop);
            this.interrupt?.abort();
        }
    }
    async findings() {
        const session = this.session;
        if (session === undefined)
            return undefined;
        const controller = new AbortController();
        const timer = this.shared.clock.setTimeout(() => controller.abort(), FINDINGS_MS);
        try {
            const result = await session.prompt(findingsPrompt(), { interrupt: controller.signal });
            const text = result.text.trim();
            return text.length === 0 ? undefined : clip(redact(text), REASON_MAX);
        }
        catch {
            return undefined;
        }
        finally {
            timer.cancel();
        }
    }
    // ------------------------------------------------------------ verification
    async verify() {
        if (this.worktree === undefined)
            return { runs: [], tail: [] };
        this.phase = { name: "verifying" };
        this.verifyAbort = new AbortController();
        if (this.shared.signal?.aborted === true)
            this.verifyAbort.abort();
        const runs = await runVerify(this.worktree.path, this.commands, (cmd) => this.progress(`verify ${cmd}`), this.verifyAbort.signal);
        this.verifyRuns = runs;
        this.writer.verify(runs);
        this.record_.verify = runs.map((run) => ({ cmd: run.cmd, ok: run.ok, ms: run.ms }));
        const failed = runs.find((run) => !run.ok);
        const env = failed === undefined ? undefined : envFailure(failed);
        const tail = failed === undefined || env !== undefined ? [] : errorTail(failed, this.shared.root);
        if (env !== undefined) {
            this.record_.check = "env";
            this.record_.error = [env];
        }
        else if (failed !== undefined) {
            this.record_.error = tail;
        }
        else {
            this.record_.check = undefined;
            this.record_.error = undefined;
        }
        this.record_.tests = runs.length === 0 ? "none" : runs.some((run) => !run.ok) ? "fail" : "pass";
        this.failedRun = failed;
        this.envReason = env;
        this.lastTail = tail;
        this.phase = { name: "working", attempt: "initial" };
        this.write();
        return { runs, failed, env, tail };
    }
    // ------------------------------------------------------------ interaction
    askQuestions(questions) {
        return this.gate.ask(questions).then((result) => {
            if (result.expired) {
                this.failedStop = { cap: "cancel", reason: this.gate.expiredBecause ?? "the reply wait expired" };
            }
            return result.answers;
        });
    }
    async askPermission(request) {
        const key = `${request.permission}:${request.command}`;
        if (isHardDenied(request.command)) {
            this.record_.autoRejected.push({ kind: "denied", permission: request.permission, what: request.command });
            return "reject";
        }
        if (this.refused.has(key) || this.permissionAsks >= 3) {
            this.record_.autoRejected.push({ kind: "asked", permission: request.permission, what: request.command });
            this.write();
            return "reject";
        }
        this.permissionAsks += 1;
        const prefix = request.prefix || commandPrefix(request.command);
        const result = await this.gate.ask([], { ...request, prefix }, request.canAlwaysAllow && canAlwaysAllow(prefix));
        if (result.permission === "reject")
            this.refused.add(key);
        return result.permission ?? "reject";
    }
    // ------------------------------------------------------------ landing
    async parkAndLand(patch, changed) {
        if (this.worktree === undefined)
            return false;
        this.phase = { name: "parked" };
        this.budget.pause();
        try {
            await this.shared.beforeLand?.();
        }
        catch (err) {
            this.record_.reason = err.message;
            return false;
        }
        this.phase = { name: "landing" };
        const conflict = await land(this.shared.root, this.job, patch, changed.map((change) => change.path));
        if (conflict === undefined) {
            this.record_.landed = true;
            this.removeWorktreeAfterLand();
            return true;
        }
        if (this.record_.redo > 0) {
            this.record_.conflict = conflictPaths(conflict);
            if (this.record_.conflict.length === 0) {
                this.record_.conflict = conflict.split("\n").filter((line) => line.trim().length > 0).slice(0, 8);
            }
            this.record_.status = "CONFLICT";
            return false;
        }
        return this.redo(patch, conflict);
    }
    async redo(patch, conflict) {
        if (this.worktree === undefined || this.session === undefined)
            return false;
        this.record_.redo = 1;
        this.record_.status = "RUNNING";
        try {
            await this.shared.beforeRedo?.();
            removeWorktree(this.shared.root, this.worktree);
            const rebuilt = createWorktree(this.shared.root, this.job, this.shared.config.link_dirs);
            this.worktree = rebuilt;
            this.record_.baseline = { head: rebuilt.head, stash: rebuilt.stash || null, tree: rebuilt.base };
            const conflicts = reapply(rebuilt, patch);
            const markers = leftoverMarkers(rebuilt);
            this.record_.conflict = conflicts.length > 0 ? conflicts : markers;
            this.write();
            const files = this.record_.conflict.length > 0 ? this.record_.conflict.join(", ") : conflictPaths(conflict).join(", ");
            await this.prompt("redo", [
                `Landing the change clashed on ${files || "unknown files"}. The worktree has been rebuilt from the current HEAD and the original patch reapplied.`,
                "Resolve the conflict by editing the files so the intended change fits the current tree, then call finish.",
                "Original patch (may be long):",
                clip(patch, 12_000),
            ].join("\n"), this.budget.turnsUsed() + Math.min(this.shared.config.limits.max_turns, 15));
            const verify = await this.verify();
            if (verify.failed !== undefined || verify.env !== undefined)
                return false;
            const diff = worktreeDiff(rebuilt);
            this.record_.changed = diff.changed;
            this.writer.diff(diff.patch);
            const again = await land(this.shared.root, this.job, diff.patch, diff.changed.map((change) => change.path));
            if (again !== undefined) {
                this.record_.conflict = conflictPaths(again);
                if (this.record_.conflict.length === 0) {
                    this.record_.conflict = again.split("\n").filter((line) => line.trim().length > 0).slice(0, 8);
                }
                this.record_.status = "CONFLICT";
                return false;
            }
            this.record_.landed = true;
            this.removeWorktreeAfterLand();
            return true;
        }
        catch (err) {
            this.record_.conflict = conflictPaths(conflict);
            this.record_.reason = err.message;
            this.record_.status = "CONFLICT";
            return false;
        }
    }
    removeWorktreeAfterLand() {
        if (this.worktree === undefined)
            return;
        const worktree = this.worktree;
        try {
            void this.shared.engine.release(worktree.path);
        }
        catch {
            // Releasing engine state is best effort.
        }
        try {
            removeWorktree(this.shared.root, worktree);
            this.worktree = undefined;
            this.record_.worktree = null;
        }
        catch (err) {
            this.record_.cleanupError = err.message;
        }
    }
    // ------------------------------------------------------------ finishing
    async failBeforeStart(reason) {
        this.record_.status = "FAIL";
        this.record_.reason = reason;
        this.phase = { name: "done", status: "FAIL" };
        this.write();
    }
    failJob(err) {
        const message = err instanceof Error ? err.message : String(err);
        this.record_.status = "FAIL";
        this.record_.reason = this.record_.reason ?? message;
        this.record_.error = this.record_.error ?? [message];
        this.phase = { name: "done", status: "FAIL" };
        this.log("error", "job failed", { job: this.job, error: message });
    }
    finalize() {
        if (this.finished)
            return;
        this.finished = true;
        this.budget.pause();
        this.interrupt?.abort();
        if (this.shared.signal !== undefined && this.abortListener !== undefined) {
            this.shared.signal.removeEventListener("abort", this.abortListener);
        }
        if (this.record_.status === "RUNNING")
            this.record_.status = "OK";
        const report = this.finishReport;
        if (report !== undefined) {
            this.record_.summary = report.summary || NO_SUMMARY;
            this.record_.risks = [...report.risks, ...this.record_.risks];
            this.record_.review = [
                ...report.review.map(parseRange).filter((range) => range !== undefined),
                ...this.record_.review,
            ];
            this.record_.missing = [...report.missing];
        }
        const totals = this.session?.totals();
        if (totals !== undefined) {
            this.record_.usage.turns = Math.max(this.record_.usage.turns, totals.turns);
            this.record_.usage.calls = totals.calls;
            this.record_.usage.costUsd = totals.usage.costUsd;
            try {
                recordSpend(totals.spend);
            }
            catch {
                // The ledger is advisory.
            }
            if (usedBalance(totals.spend))
                this.record_.billing = "zen";
        }
        this.record_.selfFix = this.record_.tried.filter((line) => line.startsWith("fix ")).length;
        this.record_.models.final = this.record_.models.escalated
            ? this.record_.models.final
            : modelName(this.chain.current);
        if (this.record_.timing.endedAt === null) {
            const now = this.shared.clock.now();
            this.record_.timing = {
                ...this.record_.timing,
                endedAt: new Date(now),
                ms: Math.max(0, now - this.started),
            };
        }
        const final = finalizeRecord(this.record_, {
            root: this.shared.root,
            worktree: this.worktree?.path ?? null,
            clock: this.shared.clock,
        });
        Object.assign(this.record_, final);
        this.phase = { name: "done", status: this.record_.status };
        this.write();
        if (this.record_.status === "OK")
            this.writer.gzipEvents();
        this.writer.finish(this.finishReport);
        const block = renderJob(this.record_);
        this.doneNow = true;
        this.outcome.resolve(block);
        this.done.resolve(block);
        this.settle.fire();
        unmarkLive(this.job);
        liveHandles.delete(this.job);
        InteractionGate.forget(this.job);
        this.log("info", "job finished", { job: this.job, status: this.record_.status, landed: this.record_.landed });
    }
    write() {
        try {
            this.writer.write(this.record_);
        }
        catch (err) {
            this.log("warn", "could not write the job record", { job: this.job, error: err.message });
        }
    }
    progress(message) {
        const text = `step ${this.record_.steps} ${message}`;
        this.writer.progress(this.budget.turnsUsed(), text);
        try {
            this.shared.progress(this.budget.turnsUsed(), text);
        }
        catch {
            // A broken progress sink never fails the job.
        }
        this.write();
        const summary = `${this.record_.status} ${this.job} ${text}`;
        if (summary !== this.lastSummarised) {
            this.lastSummarised = summary;
            this.log("debug", "progress", { job: this.job, message: text });
        }
    }
    log(level, message, fields) {
        try {
            this.shared.logger[level](message, fields);
        }
        catch {
            // Logging never fails a job.
        }
    }
}
function parseRange(value) {
    const match = /^(.+?):(\d+)(?:-(\d+))?$/.exec(value.trim());
    if (match === null)
        return undefined;
    const path = match[1];
    const start = Number(match[2]);
    const end = match[3] === undefined ? start : Number(match[3]);
    if (path === undefined || !Number.isInteger(start) || !Number.isInteger(end))
        return undefined;
    return { path, start, end };
}
function toolTarget(event) {
    const input = event.input;
    for (const key of ["filePath", "file_path", "path", "command", "pattern", "query", "url"]) {
        const value = input[key];
        if (typeof value === "string" && value.length > 0)
            return clip(value.replace(/\s+/g, " ").trim(), 80);
    }
    return undefined;
}
const liveHandles = new Map();
/** Run one group's job; the returned handle settles at BLOCKED and at the final block. */
export function runGroup(shared, _deps) {
    const run = new JobRun(shared);
    void run.start();
    return run.handle();
}
// ---------------------------------------------------------------- delegate
function readTextInside(root, path) {
    const abs = isAbsolute(path) ? resolve(path) : resolve(root, path);
    const rel = relative(root, abs);
    if (rel.startsWith("..") || isAbsolute(rel))
        return undefined;
    return readTextFile(abs);
}
function looksLikeJobId(value) {
    return /^j[0-9a-z]{4}$/.test(value.trim());
}
function resolveBrief(root, brief) {
    if (brief === undefined || brief.trim().length === 0)
        return {};
    const text = brief.trim();
    if (looksLikeJobId(text)) {
        const file = join(root, ".claude-local-driver", "jobs", text, "result.txt");
        const value = readTextFile(file);
        return value === undefined ? { error: `brief ${text} has no result.txt` } : { value };
    }
    const fromFile = readTextInside(root, text);
    if (fromFile !== undefined)
        return { value: fromFile };
    if (isAbsolute(text))
        return { error: `brief file ${text} is outside the repository or missing` };
    return { value: brief };
}
function resolveSource(root, source) {
    if (source === undefined || source.trim().length === 0)
        return {};
    const fromFile = readTextInside(root, source.trim());
    if (fromFile !== undefined)
        return { value: fromFile };
    if (isAbsolute(source.trim()))
        return { error: `source file ${source} is outside the repository or missing` };
    return { value: source };
}
function modelAllowed(route, name) {
    return routeModels(route).some((model) => modelName(model) === name || model.id === name || name.endsWith(`/${model.id}`));
}
/**
 * `delegate`: consent, brief/source and plan resolution, pre-flight checks, then
 * one job (or the batch scheduler) on a held engine.
 */
export async function delegate(req, ctx) {
    let root;
    try {
        root = callRoot(req.root);
    }
    catch (err) {
        return failBlock(err.message);
    }
    let route;
    try {
        const gate = consentGate(root, ctx.provider.provider);
        if (gate.kind === "block")
            return renderConsent(gate.record);
        if (gate.kind === "fail")
            return failBlock(gate.reason);
        route = gate.route;
    }
    catch (err) {
        return failBlock(err.message);
    }
    const brief = resolveBrief(root, req.brief);
    if (brief.error !== undefined)
        return failBlock(brief.error);
    const source = resolveSource(root, req.source);
    if (source.error !== undefined)
        return failBlock(source.error);
    if (req.task !== undefined && req.plan !== undefined) {
        return failBlock("pass either task or plan, not both");
    }
    let planSource;
    let planPath = null;
    if (req.task !== undefined && req.task.trim().length > 0) {
        planSource = inlinePlanSource(req.task, req.files, req.done_when);
        const plansDir = join(root, ".claude-local-driver", "plans");
        ensureDir(plansDir);
        planPath = join(plansDir, `${new Date(ctx.clock.now()).toISOString().replace(/[:.]/g, "-")}-${ctx.ids.token(3)}.md`);
        writeTextAtomic(planPath, `${planSource}\n`);
    }
    else if (req.plan !== undefined && req.plan.trim().length > 0) {
        const raw = req.plan.trim();
        const candidate = isAbsolute(raw) ? raw : resolve(root, raw);
        const resolved = existsSync(candidate) ? candidate : undefined;
        if (resolved !== undefined) {
            const rel = relative(root, resolved);
            if (rel.startsWith("..") || isAbsolute(rel))
                return failBlock(`plan ${raw} is outside the repository`);
            planPath = resolved;
            planSource = readFileSync(resolved, "utf8");
        }
        else if (raw.includes("\n") || /^#\s/m.test(raw)) {
            planSource = raw;
        }
        else {
            return failBlock(`plan file ${raw} does not exist`);
        }
    }
    else {
        return failBlock("pass a task or a plan");
    }
    let config;
    try {
        config = loadConfig(root);
    }
    catch (err) {
        return failBlock(err.message);
    }
    if (req.model !== undefined && req.model.trim().length > 0 && !modelAllowed(route, req.model.trim())) {
        return failBlock(`model ${req.model} is not allowed by this repository's consent`);
    }
    let plan;
    try {
        plan = parsePlan(planSource);
    }
    catch (err) {
        return failBlock(`plan: ${err.message}`);
    }
    const stepsSpec = req.steps?.trim() || (plan.steps.length === 1 ? (plan.steps[0]?.id ?? "1") : plan.steps.map((step) => step.id).join(","));
    let groups;
    try {
        groups = selectGroups(plan, stepsSpec);
    }
    catch (err) {
        return failBlock(`steps: ${err.message}`);
    }
    if (!hasCommits(root))
        return failBlock("the repository has no commits; commit the current tree first");
    const operation = operationInProgress(root);
    if (operation !== undefined)
        return failBlock(`${operation} in ${root}; finish it first`);
    let engine;
    try {
        engine = await ctx.engineFor(route);
    }
    catch (err) {
        return failBlock(err.message);
    }
    const release = engine.hold();
    const input = {
        plan: planPath ? normalisePath(relative(root, planPath)) : plan.title,
        steps: stepsSpec,
        ...(req.note === undefined ? {} : { note: req.note }),
        ...(req.brief === undefined ? {} : { brief: brief.value ?? req.brief }),
        ...(req.source === undefined ? {} : { source: source.value ?? req.source }),
        ...(req.difficulty === undefined ? {} : { difficulty: req.difficulty }),
        ...(req.model === undefined ? {} : { model: req.model }),
        ...(req.wait === undefined ? {} : { wait: req.wait }),
    };
    const shared = {
        root,
        input,
        plan,
        config,
        route,
        engine,
        provider: ctx.provider,
        clock: ctx.clock,
        ids: ctx.ids,
        logger: ctx.logger,
        progress: ctx.progress,
        ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
    };
    if (groups.length === 1) {
        const group = groups[0];
        const handle = runGroup({ ...shared, group, batch: null });
        void handle.done.finally(release);
        if (req.wait === false)
            return renderJob(handle.record());
        return handle.outcome;
    }
    const batch = runBatch(groups, shared);
    void batch.all.finally(release);
    if (req.wait === false)
        return batch.render();
    return batch.look(true, ctx.progress);
}
function requireJobId(value) {
    if (value === undefined || !/^j[0-9a-z]{4}$/.test(value)) {
        throw new DriverError("USAGE", `expected a job id such as j7f3a, got ${value ?? "nothing"}`);
    }
    return value;
}
/** `jobs list|wait|cancel` over the repository's records and this process's live jobs. */
export async function jobsTool(input, ctx) {
    const root = ctx.root;
    const clock = ctx.clock ?? new SystemClock();
    const action = input.action ?? input.cmd ?? "list";
    if (action === "list") {
        const all = readRecords(root)
            .sort((a, b) => String(b.timing?.startedAt ?? "").localeCompare(String(a.timing?.startedAt ?? "")))
            .slice(0, 20);
        if (all.length === 0)
            return "no jobs";
        return all
            .map((record) => {
            const headline = renderJob(record).split("\n")[0] ?? `${record.status} ${record.job}`;
            if (record.status !== "BLOCKED")
                return headline;
            const why = notWaitingReason(root, record.job);
            if (why !== undefined)
                return `${headline} (${why})`;
            const since = timeMs(record.timing.blockedAt) || timeMs(record.timing.startedAt);
            return `${headline} waiting=${Math.max(0, Math.round((clock.now() - since) / 60_000))}m`;
        })
            .join("\n");
    }
    const job = requireJobId(input.job ?? input.id ?? input.batch);
    const record = readRecord(root, job);
    if (record === undefined)
        throw new DriverError("JOB_NOT_FOUND", `job ${job} has no record in ${root}`);
    if (action === "cancel") {
        const live = liveHandles.get(job);
        if (live === undefined)
            return renderJob(record);
        live.run.cancel();
        await Promise.race([live.run.handle().settles(), settleAfter(clock, 250)]);
        return renderJob(live.run.handle().record());
    }
    const live = liveHandles.get(job);
    if (live !== undefined && record.status === "RUNNING") {
        if (input.seconds === undefined)
            await live.run.handle().settles();
        else
            await Promise.race([live.run.handle().settles(), settleAfter(clock, Math.max(0, input.seconds) * 1000)]);
        return renderJob(live.run.handle().record());
    }
    if (record.status === "BLOCKED")
        return renderJob(record);
    if (live !== undefined)
        return renderJob(live.run.handle().record());
    return renderJob(record);
}
function settleAfter(clock, ms) {
    return new Promise((done) => {
        if (ms <= 0) {
            done();
            return;
        }
        const timer = clock.setTimeout(done, ms);
        timer.unref?.();
    });
}
function recordDir(root, job) {
    return join(root, ".claude-local-driver", "jobs", job);
}
/** Apply or discard recorded jobs in the order given, stopping at the first failure. */
export async function landJobs(input, ctx) {
    const root = ctx.root;
    const action = input.action ?? "apply";
    const list = (input.jobs ?? input.ids ?? input.order ?? input.job ?? "")
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
    if (list.length === 0)
        throw new DriverError("USAGE", "pass the job ids to land, comma-separated");
    const config = loadConfig(root);
    const lines = [];
    const touchedBatches = new Set();
    for (const job of list) {
        requireJobId(job);
        const record = readRecord(root, job);
        if (record === undefined) {
            lines.push(`FAIL ${job}: no record`);
            return lines.join("\n");
        }
        if (record.batch !== null)
            touchedBatches.add(record.batch);
        if (record.status === "RUNNING" || record.status === "BLOCKED") {
            const live = liveHandles.get(job);
            if (live !== undefined) {
                lines.push(`FAIL ${job}: still live (${record.status})`);
                return lines.join("\n");
            }
        }
        if (action === "discard") {
            const worktree = jobWorktree(root, job, record.baseline.tree ?? "", config.link_dirs);
            if (worktree !== undefined)
                removeWorktree(root, worktree);
            record.landed = false;
            record.worktree = null;
            record.reason = record.reason ?? "discarded";
            const writer = new RecordWriter(recordDir(root, job), ctx.clock);
            writer.write(record);
            lines.push(`discarded ${job}`);
            continue;
        }
        if (record.landed) {
            lines.push(`already landed ${job}`);
            continue;
        }
        if (record.baseline.tree === null || record.worktree === null) {
            lines.push(`FAIL ${job}: no recorded baseline; cannot land`);
            return lines.join("\n");
        }
        const patch = readTextFile(join(recordDir(root, job), "diff.patch"));
        if (patch === undefined) {
            lines.push(`FAIL ${job}: no diff.patch`);
            return lines.join("\n");
        }
        const worktree = jobWorktree(root, job, record.baseline.tree, config.link_dirs);
        const paths = record.changed.map((change) => change.path);
        const conflict = await land(root, job, patch, paths);
        if (conflict !== undefined) {
            lines.push(`CONFLICT ${job}: ${conflict.split("\n").find((line) => line.trim().length > 0) ?? "apply failed"}`);
            return lines.join("\n");
        }
        if (worktree !== undefined)
            removeWorktree(root, worktree);
        record.landed = true;
        record.worktree = null;
        const writer = new RecordWriter(recordDir(root, job), ctx.clock);
        writer.write(record);
        lines.push(`landed ${job}`);
    }
    // The last group of a batch landed (or was discarded) later: run its integration check now.
    for (const batch of touchedBatches) {
        const block = await integrateLater(root, config, batch, { progress: ctx.progress });
        if (block !== undefined)
            lines.push("", block);
    }
    return lines.join("\n");
}
/** Resolve a BLOCKED job and return its record's block as it resumes. */
export async function replyTool(input, ctx) {
    const job = requireJobId(input.job ?? input.id);
    if (input.answer === undefined || input.answer.trim().length === 0) {
        throw new DriverError("USAGE", "pass the answer the user gave");
    }
    const gate = InteractionGate.find(job);
    if (gate === undefined) {
        const record = readRecord(ctx.root, job);
        if (record !== undefined && record.status !== "BLOCKED")
            return renderJob(record);
        throw new DriverError("JOB_FINISHED", `job ${job} is not waiting for a reply`);
    }
    gate.reply(input.answer);
    const record = readRecord(ctx.root, job);
    return record === undefined ? `replied ${job}` : renderJob(record);
}
/** Turn RUNNING/BLOCKED records with a dead (or this process's stale) pid into CANCELLED. */
export function recoverJobs(root, clock = new SystemClock()) {
    const recovered = [];
    const now = clock.now();
    for (const record of readRecords(root)) {
        if (record.status !== "RUNNING" && record.status !== "BLOCKED")
            continue;
        const stale = !isAlive(record.pid) || (record.pid === process.pid && !isLiveJob(record.job));
        if (!stale)
            continue;
        record.status = "CANCELLED";
        record.reason = "server restart";
        record.timing = {
            ...record.timing,
            endedAt: new Date(now),
            ms: Math.max(0, now - timeMs(record.timing.startedAt)),
        };
        const dir = recordDir(root, record.job);
        new RecordWriter(dir, clock).write(record);
        recovered.push(record);
    }
    return recovered;
}
/** The block a BLOCKED record shows, or undefined when it is not blocked. */
export function blockedFor(record) {
    return record.status === "BLOCKED" ? renderJob(record) : undefined;
}
export { blockedJobs } from "./questions.js";
export { records } from "./record.js";
//# sourceMappingURL=runner.js.map