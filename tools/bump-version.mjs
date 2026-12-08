#!/usr/bin/env node
// Bump the plugin version everywhere it is declared, in one command. Marketplace users
// only receive an update when the version changes.
//
//   node tools/bump-version.mjs patch    0.1.0 -> 0.1.1
//   node tools/bump-version.mjs minor    0.1.0 -> 0.2.0
//   node tools/bump-version.mjs major    0.1.0 -> 1.0.0
//   node tools/bump-version.mjs 0.4.2    explicit
//
// Updates: package.json, plugin.json, .claude-plugin/plugin.json, .codex-plugin/plugin.json,
// README version badge, CHANGELOG heading, then CHECKSUMS.txt.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(REPO, p), "utf8");
const write = (p, s) => writeFileSync(join(REPO, p), s);

const current = JSON.parse(read("package.json")).version;
const arg = process.argv[2] ?? "patch";

function nextVersion(from, spec) {
  if (/^\d+\.\d+\.\d+$/.test(spec)) return spec;
  const [major = 0, minor = 0, patch = 0] = from.split(".").map((n) => Number.parseInt(n, 10));
  if (spec === "patch") return `${major}.${minor}.${patch + 1}`;
  if (spec === "minor") return `${major}.${minor + 1}.0`;
  if (spec === "major") return `${major + 1}.0.0`;
  throw new Error(`unknown bump "${spec}"; use patch | minor | major | X.Y.Z`);
}

const version = nextVersion(current, arg);
if (version === current) throw new Error(`version is already ${version}`);

const files = ["package.json", "plugin.json", ".claude-plugin/plugin.json", ".codex-plugin/plugin.json"];
for (const file of files) {
  const text = read(file);
  const next = text.replace(/("version":\s*)"\d+\.\d+\.\d+"/, `$1"${version}"`);
  if (next === text) throw new Error(`no version field updated in ${file}`);
  write(file, next);
}

const badge = read("README.md").replace(/badge\/version-\d+\.\d+\.\d+-/, `badge/version-${version}-`);
write("README.md", badge);

const today = new Date().toISOString().slice(0, 10);
const changelog = read("CHANGELOG.md");
const released = changelog.includes("## Unreleased")
  ? changelog.replace("## Unreleased", `## ${version} (${today})`)
  : changelog.replace(/^# Changelog\n/, `# Changelog\n\n## ${version} (${today})\n`);
write("CHANGELOG.md", released);

execFileSync(process.execPath, [join(REPO, "tools/checksums.mjs")], { stdio: "inherit" });
console.log(`\nclaude-local-driver ${version}: manifests, README badge, CHANGELOG and CHECKSUMS.txt updated.`);
console.log(`Next: git add -A && git commit -m "claude-local-driver ${version}: <headline>" && git tag v${version} && git push --follow-tags`);
