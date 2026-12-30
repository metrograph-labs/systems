// The test files of the mutation lane: the tests of the host faults as data, of their acts, of the radio and of their topologies. The lab tests need Docker, thus the lane does not have them.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/host-{acts,faults,radio,topologies}.test.ts"],
    // The clock of the lane (`timeoutMS` and `dryRunTimeoutMinutes`) stops a mutant. The added code of Stryker makes each test slower.
    testTimeout: 120_000,
  },
});
