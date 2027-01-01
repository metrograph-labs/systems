import { readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";

/** The floors of the coverage of this package (SYS-109), from coverage-floors.json at the root of the repository. */
const floors = JSON.parse(readFileSync(new URL("../../coverage-floors.json", import.meta.url), "utf8")).floors["service"];
if (floors === undefined) throw new Error("coverage-floors.json has no floors for service.");

export default defineConfig({
  test: {
    coverage: {
      thresholds: floors,
      // these two start real programs, and only the workflow process.yml does that. They are test code, not code of the package
      exclude: ["test/contract/process-suite.ts", "test/contract/compare.ts"],
    },
    include: ["src/**/*.{test,spec}.{ts,tsx}"],
    // each service that a test describes also converts to a graph and back, with no change
    setupFiles: ["test/graph-gate.ts"],
  },
});
