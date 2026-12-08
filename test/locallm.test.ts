import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { locallm } from "../src/cli/locallm.js";
import { cliContext } from "../src/cli/index.js";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "cld-locallm-"));
  const env = { ...process.env, XDG_CONFIG_HOME: join(dir, "config"), HOME: dir };
  const lines: string[] = [];
  const ctx = cliContext({ env, cwd: dir, stdout: { write: (s: string) => lines.push(s) }, stderr: { write: (s: string) => lines.push(s) }, isTTY: false });
  return { dir, env, ctx, out: () => lines.join("") };
}

const configFile = (env: NodeJS.ProcessEnv) => join(env.XDG_CONFIG_HOME as string, "claude-local-driver", "config.json");

describe("locallm", () => {
  it("saves base URL, model and a typed key as a 0600 file, without printing the key", async () => {
    const { env, ctx, out } = fixture();
    const code = await locallm(["--url", "http://127.0.0.1:8080/v1", "--model", "qwen2.5-coder", "--key", "secret-value-123", "--no-verify"], ctx);
    expect(code).toBe(0);
    const config = JSON.parse(readFileSync(configFile(env), "utf8"));
    expect(config.provider).toBe("local");
    expect(config.local.base_url).toBe("http://127.0.0.1:8080/v1");
    expect(config.local.model).toBe("qwen2.5-coder");
    const keyPath = config.local.api_key_file as string;
    expect(existsSync(keyPath)).toBe(true);
    expect(statSync(keyPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(keyPath, "utf8").trim()).toBe("secret-value-123");
    expect(out()).not.toContain("secret-value-123");
  });

  it("references a key file and an environment variable", async () => {
    const first = fixture();
    const keyFile = join(first.dir, "key.txt");
    writeFileSync(keyFile, "abc\n");
    expect(await locallm(["--url", "http://localhost:8000/v1", "--model", "m", "--key-file", keyFile, "--no-verify"], first.ctx)).toBe(0);
    expect(JSON.parse(readFileSync(configFile(first.env), "utf8")).local.api_key_file).toBe(keyFile);

    const second = fixture();
    expect(await locallm(["--url", "https://gateway.internal/v1", "--model", "m", "--key-env", "MY_KEY", "--no-verify"], second.ctx)).toBe(0);
    expect(JSON.parse(readFileSync(configFile(second.env), "utf8")).local.api_key_env).toBe("MY_KEY");
  });

  it("keeps context, output and prices", async () => {
    const { env, ctx } = fixture();
    const code = await locallm(
      ["--url", "http://127.0.0.1:1/v1", "--model", "m", "--no-key", "--no-verify", "--context", "8192", "--output", "1024", "--input-price", "0.1", "--output-price", "0.2"],
      ctx,
    );
    expect(code).toBe(0);
    const local = JSON.parse(readFileSync(configFile(env), "utf8")).local;
    expect(local).toMatchObject({ context: 8192, output: 1024, price: { input: 0.1, output: 0.2 } });
    expect(local.api_key_file).toBeUndefined();
  });

  it("warns on public plain HTTP while accepting it, and rejects bad flags and missing models", async () => {
    const { env, ctx, out } = fixture();
    expect(await locallm(["--url", "http://example.com/v1", "--model", "m", "--no-key", "--no-verify"], ctx)).toBe(0);
    expect(out()).toContain("unencrypted");
    expect(JSON.parse(readFileSync(configFile(env), "utf8")).local.base_url).toBe("http://example.com/v1");
    expect(await locallm(["--bogus"], ctx)).toBe(1);
    expect(await locallm(["--url", "http://127.0.0.1:8080/v1", "--no-key", "--no-verify"], fixture().ctx)).toBe(1);
    expect(await locallm(["--url", "http://127.0.0.1:8080/v1", "--model", "m", "--key", "a", "--key-env", "B"], ctx)).toBe(1);
  });
});
