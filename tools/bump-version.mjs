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

function parseSemver(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v);
  if (!m) throw new Error(`invalid version "${v}"`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemver(a, b) {
  const [a0, a1, a2] = parseSemver(a);
  const [b0, b1, b2] = parseSemver(b);
  return a0 - b0 || a1 - b1 || a2 - b2;
}

function highestExistingVersion() {
  const candidates = [current];
  try {
    const tags = execFileSync("git", ["tag", "--list", "v*.*.*"], { cwd: REPO, encoding: "utf8" });
    for (const line of tags.split(/\r?\n/)) {
      const tag = line.trim().replace(/^v/, "");
      if (/^\d+\.\d+\.\d+$/.test(tag)) candidates.push(tag);
    }
  } catch {
    // outside git: use manifests alone
  }
  for (const file of ["plugin.json", ".claude-plugin/plugin.json", ".codex-plugin/plugin.json", "package-lock.json"]) {
    try {
      const v = JSON.parse(read(file)).version;
      if (typeof v === "string" && /^\d+\.\d+\.\d+$/.test(v)) candidates.push(v);
    } catch {}
  }
  return candidates.sort(compareSemver).at(-1);
}

function nextVersion(from, spec) {
  if (/^\d+\.\d+\.\d+$/.test(spec)) {
    if (compareSemver(spec, from) <= 0) {
      throw new Error(`refusing to regress or stay at ${from} (requested ${spec})`);
    }
    return spec;
  }
  const [major, minor, patch] = parseSemver(from);
  if (spec === "patch") return `${major}.${minor}.${patch + 1}`;
  if (spec === "minor") return `${major}.${minor + 1}.0`;
  if (spec === "major") return `${major + 1}.0.0`;
  throw new Error(`unknown bump "${spec}"; use patch | minor | major | X.Y.Z`);
}

const floor = highestExistingVersion();
const version = nextVersion(floor, arg);

const files = ["package.json", "plugin.json", ".claude-plugin/plugin.json", ".codex-plugin/plugin.json"];
for (const file of files) {
  const text = read(file);
  const next = text.replace(/("version":\s*)"\d+\.\d+\.\d+"/, `$1"${version}"`);
  if (next === text) throw new Error(`no version field updated in ${file}`);
  write(file, next);
}

// Keep package-lock.json's root version in sync without network calls.
const lock = JSON.parse(read("package-lock.json"));
lock.version = version;
if (lock.packages?.[""]) lock.packages[""].version = version;
write("package-lock.json", JSON.stringify(lock, null, 2) + "\n");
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
