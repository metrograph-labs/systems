import { defineConfig } from "tsdown";

/**
 * This configuration builds the package for npm: ES modules and their declarations in `build/`.
 * The workspace uses the source. A declaration map points at `src/`, and the package does not
 * contain `src/`, thus the build makes no declaration maps.
 */
export default defineConfig({
  // the root, the availability of copies, the clock, the cron schedules, the opening hours, the replay of a trace and the run of a machine, all without zod, then the schema with zod and the structures of the time
  entry: ["src/index.ts", "src/availability.ts", "src/clock.ts", "src/cron.ts", "src/opening-hours.ts", "src/replay.ts", "src/run.ts", "src/schema.ts", "src/structure.ts"],
  outDir: "build",
  format: "esm",
  platform: "neutral",
  target: "es2022",
  dts: { sourcemap: false },
  sourcemap: true,
});
