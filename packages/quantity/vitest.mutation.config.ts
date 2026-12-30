// The test files of the mutation lane: each test of the package. This config reads no coverage floors, because a run of a mutant starts only some tests.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    // The clock of the lane (`timeoutMS` and `dryRunTimeoutMinutes`) stops a mutant. The added code of Stryker makes each test slower.
    testTimeout: 120_000,
  },
});
