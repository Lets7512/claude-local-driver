import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createPiEngine, type PiProcess } from "../src/engine/pi.js";

const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakePiProcess(): { proc: PiProcess; sent: Record<string, unknown>[]; emitLine: (obj: Record<string, unknown>) => void } {
  const emitter = new EventEmitter();
  const sent: Record<string, unknown>[] = [];
  const stdout = new EventEmitter();
  const proc: PiProcess = {
    pid: 999999,
    exitCode: null,
    stdin: {
      write(chunk: string) {
        for (const line of chunk.split("\n")) {
          if (!line.trim()) continue;
          const parsed = JSON.parse(line) as Record<string, unknown>;
          sent.push(parsed);
          if (typeof parsed.id === "string" && typeof parsed.type === "string") {
            stdout.emit("data", `${JSON.stringify({ type: "response", id: parsed.id, command: parsed.type, success: true })}\n`);
          }
          if (parsed.type === "prompt") {
            setImmediate(() => {
              stdout.emit("data", `${JSON.stringify({ type: "turn_start" })}\n`);
              stdout.emit(
                "data",
                `${JSON.stringify({
                  type: "tool_execution_start",
                  toolCallId: "tc1",
                  toolName: "finish",
                  args: { summary: "done", risks: ["none"], review: ["a.ts:1-2"] },
                })}\n`,
              );
              stdout.emit("data", `${JSON.stringify({ type: "tool_execution_end", toolCallId: "tc1", toolName: "finish", isError: false })}\n`);
              stdout.emit(
                "data",
                `${JSON.stringify({
                  type: "message_end",
                  message: {
                    role: "assistant",
                    id: "m1",
                    content: [{ type: "text", text: "finished" }],
                    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } },
                  },
                })}\n`,
              );
              stdout.emit("data", `${JSON.stringify({ type: "agent_settled" })}\n`);
            });
          }
        }
        return true;
      },
      end() {
        proc.exitCode = 0;
        emitter.emit("exit", 0, null);
      },
    },
    stdout: stdout as unknown as PiProcess["stdout"],
    stderr: null,
    on(event, listener) {
      emitter.on(event, listener);
      return proc;
    },
  };
  return {
    proc,
    sent,
    emitLine: (obj) => stdout.emit("data", `${JSON.stringify(obj)}\n`),
  };
}

describe("PiEngine", () => {
  it("writes the worker extension, runs a prompt over RPC, and records finish + usage", async () => {
    const root = mkdtempSync(join(tmpdir(), "cld-pi-"));
    temps.push(root);
    const fake = fakePiProcess();
    let spawnedArgs: string[] = [];

    const engine = await createPiEngine({
      root,
      provider: { provider: "deepseek", via: "login" },
      binary: "/usr/local/bin/pi",
      spawn: (_cmd, args) => {
        spawnedArgs = args;
        return fake.proc;
      },
    });

    const session = await engine.start({
      directory: root,
      model: { providerID: "deepseek", id: "deepseek-chat" },
      agent: "worker",
      rules: [],
    });

    const extFile = join(root, ".claude-local-driver", "pi", "worker-ext.mjs");
    expect(existsSync(extFile)).toBe(true);
    expect(readFileSync(extFile, "utf8")).toContain('name: "finish"');
    expect(spawnedArgs).toContain("--mode");
    expect(spawnedArgs).toContain("rpc");
    expect(spawnedArgs).toContain("--no-session");

    const res = await session.prompt("do the thing");
    expect(res.text).toBe("finished");
    expect(res.finish?.summary).toBe("done");
    expect(res.finish?.risks).toEqual(["none"]);
    expect(session.totals().turns).toBe(1);
    expect(session.totals().usage.costUsd).toBeCloseTo(0.001);

    await engine.release(root);
  });
});
