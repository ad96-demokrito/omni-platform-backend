import path from "path";
import { defineConfig } from "vitest/config";
import { testEnv } from "./tests/support/test-env";

export default defineConfig({
  resolve: {
    // The app calls dotenv.config() on import. Tests must never load backend/.env (it holds live credentials).
    alias: { dotenv: path.resolve(__dirname, "tests/support/no-dotenv.ts") },
  },
  test: {
    include: ["tests/**/*.test.ts"],
    env: testEnv,
    globalSetup: ["tests/support/global-setup.ts"],
    setupFiles: ["tests/support/setup.ts"],
    // Every file shares one test database; rows are namespaced by a fresh tenant, so files may run in parallel.
    testTimeout: 20_000,
    hookTimeout: 30_000,
    silent: "passed-only",
  },
});
