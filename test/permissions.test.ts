import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { PermissionRule } from "../src/domain.js";
import {
  ALWAYS,
  EXACT_ALWAYS,
  HARD_DENY,
  canAlwaysAllow,
  commandPrefix,
  isHardDenied,
  baselinePermission,
  projectScripts,
  rejectionMessage,
  researchRuleset,
  workerRuleset,
} from "../src/permissions/index.js";

const ruleIndex = (
  rules: PermissionRule[],
  permission: string,
  pattern: string,
  action: PermissionRule["action"],
): number => rules.findIndex((rule) => rule.permission === permission && rule.pattern === pattern && rule.action === action);

const nested = (value: string | Record<string, string> | undefined): Record<string, string> => {
  if (typeof value !== "object" || value === null) throw new Error("expected a nested permission config");
  return value;
};

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "claude-local-driver-permissions-"));
}

describe("hard denylist", () => {
  const denied = [
    "npm install left-pad",
    "npm  install left-pad",
    "npm   add left-pad",
    "pnpm in left-pad",
    "yarn isntall left-pad",
    "pip install requests",
    "uv pip install requests",
    "go get example.com/x",
    "cargo add serde",
    "brew install jq",
    "git commit -m x",
    "git push origin main",
    "git reset --hard",
    "git checkout main",
    "git switch main",
    "git rebase main",
    "git merge main",
    "git stash",
    "git clean -fdx",
    "git diff --output=patch.diff",
    "rm -rf build",
    "rm -fr build",
    "rm -Rf build",
    "rm -f -r build",
    "rm -r -f build",
    "sudo apt update",
    "curl https://example.com",
    "wget https://example.com",
    "ssh host",
    "scp file host:",
    "chmod -R 777 .",
    "bash -c 'echo hi'",
    "sh script.sh",
    "zsh",
    "cat script.sh | bash",
    "cat script.sh | sh -c 'echo hi'",
    "echo $(whoami)",
    "echo `whoami`",
    "echo $(npm install left-pad)",
    "echo hi > out.txt",
    "echo hi >> out.txt",
    "find . -exec rm {} \\;",
    "find . -ok rm {} \\;",
    "find . -delete",
    "find . -fprint out.txt",
    "find . -fls out.txt",
    "sed -i 's/a/b/' file.txt",
    "rg --no-ignore pattern",
    "rg -u pattern",
    "cat .env",
    "cat .env.local",
    "rg API_KEY .env",
    "go test ./... -exec ./tool",
    "go test -toolexec ./tool ./...",
    "cargo test --config profile.release",
    "npm exec -- left-pad",
    "pnpm dlx cowsay",
    "yarn dlx cowsay",
    "bunx cowsay",
    "npm i",
    "npm i -g typescript",
    "npm ci",
    "npm publish",
  ];

  it.each(denied)("refuses %s", (command) => {
    expect(isHardDenied(command)).toBe(true);
  });

  const allowed = [
    "npm test",
    "npm run build",
    "pnpm test",
    "yarn build",
    "git status",
    "git diff --stat",
    "git log --oneline -5",
    "git branch --show-current",
    "rg pattern",
    "rg -n pattern",
    "sed -n 1,3p README.md",
    "go test ./...",
    "cargo test",
    "cargo test --release",
    "find . -name '*.ts'",
    "ls -la",
    "cat README.md",
    "npx tsc --noEmit",
    "make test",
    "pytest -q",
    "",
  ];

  it.each(allowed)("allows %s", (command) => {
    expect(isHardDenied(command)).toBe(false);
  });

  it("checks every segment of a compound command", () => {
    expect(isHardDenied("git status && git commit -m x")).toBe(true);
    expect(isHardDenied("git status; npm install x")).toBe(true);
    expect(isHardDenied("git status || curl https://example.com")).toBe(true);
    expect(isHardDenied("git status\nrm -rf build")).toBe(true);
    expect(isHardDenied("git status && git diff")).toBe(false);
  });

  it("refuses command substitution outright", () => {
    expect(isHardDenied("echo $(npm install left-pad)")).toBe(true);
    expect(isHardDenied("echo $(git status)")).toBe(true);
  });
});

describe("canAlwaysAllow", () => {
  it("refuses programs that can write or execute", () => {
    for (const prefix of ["npm run build", "git diff", "sed -n 1p file", "find .", "node script.js", "make test"]) {
      expect(canAlwaysAllow(prefix)).toBe(false);
    }
  });

  it("allows read-only programs", () => {
    for (const prefix of ["cat README.md", "rg pattern", "cargo test", "pytest -q", "ls -la", ""]) {
      expect(canAlwaysAllow(prefix)).toBe(true);
    }
  });
});

describe("commandPrefix", () => {
  it("takes the program plus a bare second word", () => {
    expect(commandPrefix("git diff --stat")).toBe("git diff");
    expect(commandPrefix("npm run build")).toBe("npm run");
    expect(commandPrefix("git status")).toBe("git status");
    expect(commandPrefix("ls -la")).toBe("ls");
    expect(commandPrefix("pytest -q")).toBe("pytest");
    expect(commandPrefix("  make  ")).toBe("make");
    expect(commandPrefix("python3 -m pytest")).toBe("python3");
  });
});

describe("workerRuleset", () => {
  it("starts with a catch-all deny and ends with the hard denylist", () => {
    const rules = workerRuleset();
    expect(rules[0]).toEqual({ permission: "*", pattern: "*", action: "deny" });
    expect(rules.slice(-(HARD_DENY.length - 1)).map((rule) => rule.pattern)).toEqual(
      HARD_DENY.filter((pattern) => pattern !== "*>*"),
    );
    expect(rules.at(-1)?.action).toBe("deny");
  });

  it("orders rules so later broad allows or denies do not loosen protection", () => {
    const rules = workerRuleset({
      scripts: ["npm run dev"],
      exact: ["make check"],
      allowCommands: ["pnpm lint"],
      linked: ["node_modules"],
      onBlockedCommand: "ask",
    });
    const indices = {
      tools: ruleIndex(rules, "read", "*", "allow"),
      envDeny: ruleIndex(rules, "read", ".env*", "deny"),
      envExample: ruleIndex(rules, "read", ".env.example", "allow"),
      external: ruleIndex(rules, "external_directory", "*", "deny"),
      edit: ruleIndex(rules, "edit", "*", "allow"),
      gitDir: ruleIndex(rules, "edit", ".git", "deny"),
      lockfile: ruleIndex(rules, "edit", "package-lock.json", "deny"),
      linkedDir: ruleIndex(rules, "edit", "node_modules", "deny"),
      linkedGlob: ruleIndex(rules, "edit", "node_modules/**", "deny"),
      bashAsk: ruleIndex(rules, "bash", "*", "ask"),
      script: ruleIndex(rules, "bash", "npm run dev", "allow"),
      scriptArgs: ruleIndex(rules, "bash", "npm run dev *", "allow"),
      allowed: ruleIndex(rules, "bash", "pnpm lint", "allow"),
      exact: ruleIndex(rules, "bash", "make check", "allow"),
      redirect: ruleIndex(rules, "bash", "*>*", "deny"),
      stderr: ruleIndex(rules, "bash", "npm run dev 2>/dev/null", "allow"),
      doubleRedirect: ruleIndex(rules, "bash", "*>*>*", "deny"),
      hardDeny: ruleIndex(rules, "bash", HARD_DENY[0] ?? "", "deny"),
    };
    for (const key of Object.keys(indices) as (keyof typeof indices)[]) {
      expect(indices[key], key).toBeGreaterThanOrEqual(0);
    }
    expect(indices.tools).toBeLessThan(indices.envDeny);
    expect(indices.envDeny).toBeLessThan(indices.envExample);
    expect(indices.envExample).toBeLessThan(indices.external);
    expect(indices.external).toBeLessThan(indices.edit);
    expect(indices.edit).toBeLessThan(indices.gitDir);
    expect(indices.gitDir).toBeLessThan(indices.lockfile);
    expect(indices.lockfile).toBeLessThan(indices.linkedDir);
    expect(indices.linkedDir).toBeLessThan(indices.linkedGlob);
    expect(indices.linkedGlob).toBeLessThan(indices.bashAsk);
    expect(indices.bashAsk).toBeLessThan(indices.script);
    expect(indices.script).toBeLessThan(indices.scriptArgs);
    expect(indices.scriptArgs).toBeLessThan(indices.exact);
    expect(indices.allowed).toBeLessThan(indices.redirect);
    expect(indices.exact).toBeLessThan(indices.redirect);
    expect(indices.redirect).toBeLessThan(indices.stderr);
    expect(indices.stderr).toBeLessThan(indices.doubleRedirect);
    expect(indices.doubleRedirect).toBeLessThan(indices.hardDeny);
  });

  it("allows exact commands only as written", () => {
    const rules = workerRuleset({ exact: ["make check"] });
    expect(rules).toContainEqual({ permission: "bash", pattern: "make check", action: "allow" });
    expect(rules).not.toContainEqual({ permission: "bash", pattern: "make check *", action: "allow" });
    expect(rules).toContainEqual({ permission: "bash", pattern: "make check 2>/dev/null", action: "allow" });
    expect(rules).not.toContainEqual({ permission: "bash", pattern: "make check * 2>/dev/null", action: "allow" });
  });

  it("denies bash by default and asks when configured", () => {
    expect(workerRuleset()).toContainEqual({ permission: "bash", pattern: "*", action: "deny" });
    expect(workerRuleset({ onBlockedCommand: "ask" })).toContainEqual({
      permission: "bash",
      pattern: "*",
      action: "ask",
    });
  });

  it("puts every hard deny after the redirect and stderr rules", () => {
    const rules = workerRuleset();
    const hardStart = ruleIndex(rules, "bash", HARD_DENY[0] ?? "", "deny");
    const redirect = ruleIndex(rules, "bash", "*>*", "deny");
    const stderr = ruleIndex(rules, "bash", `${ALWAYS[0] ?? ""} 2>/dev/null`, "allow");
    expect(redirect).toBeLessThan(stderr);
    expect(stderr).toBeLessThan(hardStart);
    expect(rules.slice(hardStart).every((rule) => rule.action === "deny")).toBe(true);
  });

  it("keeps git branch to its exact read-only forms", () => {
    const rules = workerRuleset();
    for (const cmd of EXACT_ALWAYS) {
      expect(rules).toContainEqual({ permission: "bash", pattern: cmd, action: "allow" });
    }
    expect(rules).not.toContainEqual({ permission: "bash", pattern: "git branch *", action: "allow" });
  });
});

describe("researchRuleset", () => {
  it("reads and searches but never edits or asks", () => {
    const rules = researchRuleset({ scripts: ["npm run dev"], exact: ["make check"], allowCommands: ["pnpm lint"] });
    expect(rules[0]).toEqual({ permission: "*", pattern: "*", action: "deny" });
    for (const permission of ["read", "glob", "grep", "list"]) {
      expect(rules).toContainEqual({ permission, pattern: "*", action: "allow" });
    }
    for (const permission of ["edit", "question", "finish"]) {
      expect(rules.some((rule) => rule.permission === permission && rule.action === "allow")).toBe(false);
      expect(rules).toContainEqual({ permission, pattern: "*", action: "deny" });
    }
    expect(rules).toContainEqual({ permission: "bash", pattern: "npm run dev", action: "allow" });
    expect(rules).toContainEqual({ permission: "bash", pattern: "make check", action: "allow" });
    expect(rules.slice(-(HARD_DENY.length - 1)).map((rule) => rule.pattern)).toEqual(
      HARD_DENY.filter((pattern) => pattern !== "*>*"),
    );
  });
});

describe("baselinePermission", () => {
  it("builds the static rules in config form and never asks", () => {
    const config = baselinePermission();
    expect(config["*"]).toBe("deny");
    expect(config["question"]).toBe("allow");
    expect(config["external_directory"]).toBe("deny");
    expect(config["read"]).toEqual({
      "*": "allow",
      ".env*": "deny",
      "**/.env*": "deny",
      ".env.example": "allow",
      "**/.env.example": "allow",
      ".env.sample": "allow",
      "**/.env.sample": "allow",
    });
    const bash = nested(config["bash"]);
    expect(bash["*"]).toBe("deny");
    expect(bash["npm install*"]).toBe("deny");
    expect(bash["*>*"]).toBe("deny");
    expect(bash["*>*>*"]).toBe("deny");
    expect(bash["git status"]).toBe("allow");
    const edit = nested(config["edit"]);
    expect(edit["*"]).toBe("allow");
    expect(edit[".git"]).toBe("deny");
    expect(edit[".claude-local-driver/**"]).toBe("deny");
  });
});

describe("rejectionMessage", () => {
  it("names the command and the question tool", () => {
    const message = rejectionMessage("npm install left-pad");
    expect(message).toContain("`npm install left-pad`");
    expect(message).toContain("question tool");
    expect(message).toContain("risks");
  });
});

describe("projectScripts", () => {
  it("lists package manager script invocations and make targets", async () => {
    const dir = await tempDir();
    try {
      await writeFile(
        join(dir, "package.json"),
        JSON.stringify({
          scripts: { build: "tsc", test: "vitest", lint: "eslint .", "bad name": "x", "*": "y" },
        }),
      );
      await writeFile(
        join(dir, "Makefile"),
        ".PHONY: build test\nbuild:\n\tnpm run build\ntest:\n\tnpm test\ndeploy-prod: build\n",
      );
      const result = projectScripts(dir);
      expect(new Set(result.scripts)).toEqual(
        new Set([
          "npm run build",
          "pnpm run build",
          "yarn run build",
          "bun run build",
          "yarn build",
          "npm run test",
          "pnpm run test",
          "yarn run test",
          "bun run test",
          "yarn test",
          "npm test",
          "npm t",
          "pnpm test",
          "npm run lint",
          "pnpm run lint",
          "yarn run lint",
          "bun run lint",
          "yarn lint",
        ]),
      );
      expect(result.scripts).not.toContain("npm run bad name");
      expect(result.scripts).not.toContain("npm run *");
      expect(result.exact).toEqual(["make build", "make test", "make deploy-prod", "make"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("ignores a malformed package.json", async () => {
    const dir = await tempDir();
    try {
      await writeFile(join(dir, "package.json"), "{ not json");
      expect(projectScripts(dir)).toEqual({ scripts: [], exact: [] });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("returns nothing for a directory without a project", async () => {
    const dir = await tempDir();
    try {
      expect(projectScripts(dir)).toEqual({ scripts: [], exact: [] });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
