import { defineConfig } from "vitest/config";

/** This configuration starts the runner of the cells for `drill-run.test.ts`, with the `runCell` of the setup file. */
export default defineConfig({
  test: { include: ["src/run.test.ts"], setupFiles: ["src/drill-run.setup.ts"] },
});
