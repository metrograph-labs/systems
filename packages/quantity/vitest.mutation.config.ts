// The test files of the mutation lane: each test of the package, but not the tests that examine only the speed cases or the source files. This config reads no coverage floors, because a run of a mutant starts only some tests.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    // Two tests read source files from the disk, where Stryker writes its own code. They measure the size of a bundle, and search for copies.
    exclude: ["src/speed-cases.test.ts", "src/time-size.test.ts", "src/copies.test.ts"],
    // The clock of the lane (`timeoutMS` and `dryRunTimeoutMinutes`) stops a mutant. The added code of Stryker makes each test slower.
    testTimeout: 120_000,
  },
});
