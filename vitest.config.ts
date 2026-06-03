import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    // Longer global timeout to accommodate FS-watcher tests (macOS FSEvents can batch under load).
    testTimeout: 30000,
    coverage: {
      provider: "v8",
      include: ["src/**"],
    },
  },
});
