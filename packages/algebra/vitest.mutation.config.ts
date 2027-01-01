// The test files of the mutation lane: each test of the package, but not the tests that start a process or examine only the speed cases.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    exclude: ["src/clock-process.test.ts", "src/speed-cases.test.ts"],
    // Each property test has one fixed seed. Thus each mutant sees the same cases.
    setupFiles: ["./fast-check.config.ts"],
    // The clock of the lane (`timeoutMS` and `dryRunTimeoutMinutes`) stops a mutant. The added code of Stryker makes each test slower.
    testTimeout: 120_000,
  },
});
