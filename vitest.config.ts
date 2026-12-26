import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    testTimeout: 60_000,
    coverage: {
      // @vitest/coverage-v8 is intentionally not installed in devDependencies.
      // Thresholds are only evaluated under `--coverage` when the orchestrator supplies the provider.
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text", "json-summary"],
      thresholds: {
        statements: 80,
      },
    },
  },
});
