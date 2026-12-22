import { defineConfig } from "tsdown";

/**
 * This configuration builds the package for npm: ES modules and their declarations in `build/`.
 * The workspace uses the source. A declaration map points at `src/`, and the package does not
 * contain `src/`, thus the build makes no declaration maps.
 */
export default defineConfig({
  // The schemas are an entry of their own: the root entry does not import zod.
  // The layers are an entry of their own: a page in a browser reads them, and they import no node: module.
  // The lab of the memory shares is an entry of its own: a broker under test imports it with no Docker client.
  entry: ["src/index.ts", "src/schema.ts", "src/layers.ts", "src/shares.ts"],
  outDir: "build",
  format: "esm",
  platform: "neutral",
  target: "es2022",
  dts: { sourcemap: false },
  sourcemap: true,
});
