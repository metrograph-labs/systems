import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";
import { browserFiles } from "./test/browser/files.ts";

// The browser gate (SYS-135, part 1): the tests of the entries that a browser can load, in a real Chromium.
// `pnpm test:browser` starts it. `pnpm test` does not: it operates the same files in Node. The query of
// test/browser/files.ts gives the files, and src/browser-gate.test.ts holds its floor.
export default defineConfig({
  // rules.test.ts mocks this package of the container tests. Its native parts have no bundle for a browser.
  optimizeDeps: { exclude: ["testcontainers"] },
  test: {
    name: "browser",
    include: browserFiles(),
    setupFiles: ["test/browser/setup.ts"],
    // the laws make thousands of runs, and the runners of CI are slower than a computer of a developer
    testTimeout: 30_000,
    browser: {
      enabled: true,
      headless: true,
      screenshotFailures: false,
      provider: playwright({ launchOptions: { args: ["--disable-gpu"] } }),
      instances: [{ browser: "chromium" }],
    },
  },
});
