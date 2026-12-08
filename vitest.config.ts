import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: process.platform === "win32" ? 60_000 : 30_000,
    hookTimeout: process.platform === "win32" ? 60_000 : 30_000,
    pool: "forks",
  },
});
