/**
 * Where the OpenCode server binary comes from.
 *
 * The platform package (`opencode-<os>-<arch>[-baseline|-musl|-baseline-musl]`) is an
 * optional dependency of `opencode-ai`; this module resolves it directly instead of the
 * `opencode-ai` shim, whose postinstall (which fills the shim in) does not run under
 * every package manager.
 */

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { DriverError } from "../domain.js";

/** The version the adapter is verified against; overridden by an installed `opencode-ai`. */
export const DEFAULT_OPENCODE_PIN = "1.19.0";

function pin(): string {
  try {
    const required = createRequire(import.meta.url)("opencode-ai/package.json") as { version?: unknown };
    return typeof required.version === "string" && required.version ? required.version : DEFAULT_OPENCODE_PIN;
  } catch {
    // The optional dependency is absent: the adapter still imports, and boot reports ENGINE_UNAVAILABLE.
    return DEFAULT_OPENCODE_PIN;
  }
}

export const OPENCODE_PIN: string = pin();

/** The part of `require` the resolver needs: `resolve` maps a package path to a file. */
export type ResolveRequire = { resolve(id: string): string };

/** Candidate platform packages, most preferred first, for the running OS and architecture. */
export function platformPackages(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string[] {
  const os = platform === "win32" ? "windows" : platform;
  const base = `opencode-${os}-${arch}`;
  const names = [base];
  if (arch === "x64") names.push(`${base}-baseline`);
  names.push(`${base}-musl`);
  if (arch === "x64") names.push(`${base}-baseline-musl`);
  return names;
}

/**
 * The absolute path to the OpenCode executable, or undefined when the optional
 * platform package is absent.
 */
export function tryOpencodeBinary(requireImpl: ResolveRequire = createRequire(import.meta.url)): string | undefined {
  const binary = process.platform === "win32" ? "opencode.exe" : "opencode";
  for (const name of platformPackages()) {
    try {
      const packageJson = requireImpl.resolve(`${name}/package.json`);
      const path = join(dirname(packageJson), "bin", binary);
      if (existsSync(path)) return path;
    } catch {
      // Not installed for this platform: try the next variant.
    }
  }
  return undefined;
}

/**
 * How to launch the server: the installed binary when there is one, else `npx` on the pinned
 * version (the first job on a fresh plugin install fetches it once).
 */
export function opencodeLaunch(requireImpl: ResolveRequire = createRequire(import.meta.url)): {
  command: string;
  args: string[];
  viaNpx: boolean;
} {
  const binary = tryOpencodeBinary(requireImpl);
  return binary
    ? { command: binary, args: [], viaNpx: false }
    : { command: process.platform === "win32" ? "npx.cmd" : "npx", args: ["-y", `opencode-ai@${OPENCODE_PIN}`], viaNpx: true };
}
/**
 * The absolute path to the OpenCode executable, or a typed `ENGINE_UNAVAILABLE` naming
 * the package that should provide it.
 */
export function opencodeBinary(requireImpl: ResolveRequire = createRequire(import.meta.url)): string {
  const found = tryOpencodeBinary(requireImpl);
  if (found) return found;
  const names = platformPackages();
  const base = names[0] ?? "opencode";
  throw new DriverError("ENGINE_UNAVAILABLE", `no OpenCode binary installed for ${base}`, {
    expected: base,
    packages: names,
    hint: "install opencode-ai, or let the engine fetch it with npx on first use",
  });
}
