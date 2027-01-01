import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { build } from "tsdown";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// A bundle for a browser takes the entry of the times because it is small. These limits hold the size of a bundle with
// the conversions of an amount, with its copy of the rational arithmetic. A change that needs more bytes changes a limit
// here, and the change then shows in its review.
//
// The bundle has 14,489 bytes, and 6,008 bytes after gzip. The exact conversion alone had 11,158 bytes before the rule
// for rare units (systems#940), and that rule added 2,640 bytes. The conversions of an amount add 680 bytes.
const MINIFIED_LIMIT = 14_800;
const GZIP_LIMIT = 6_150;

/** The conversions of an amount add less than this to a bundle that has `convertExact` already: a copy by hand saves nothing. */
const ADDED_LIMIT = 600;

const CONVERSIONS = ["convert", "factorOf", "limitIn", "valueIn"];

let folder = "";
beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "quantity-size-"));
});
afterAll(async () => {
  await rm(folder, { recursive: true, force: true });
});

/** This function gives the minified code of a program that exports some names of an entry. */
const bundleOf = async (entry: string, names: readonly string[]): Promise<string> => {
  const source = fileURLToPath(new URL(entry, import.meta.url));
  const program = join(folder, `${names.join("-")}-${entry.replaceAll(/\W/g, "")}.ts`);
  await writeFile(program, `export { ${names.join(", ")} } from ${JSON.stringify(source)};\n`);
  const { bundles } = await build({
    config: false,
    cwd: folder,
    entry: [program],
    write: false,
    dts: false,
    minify: true,
    logLevel: "silent",
    platform: "neutral",
    target: "es2022",
    deps: { alwaysBundle: [/^@mark1russell7\//] },
  });
  const chunks = bundles.flatMap((bundle) => bundle.chunks).filter((chunk) => chunk.type === "chunk");
  expect(chunks.flatMap((chunk) => chunk.imports)).toEqual([]);
  return chunks.map((chunk) => chunk.code).join("");
};

describe("the size of the entry of the times", () => {
  it("holds the conversions of an amount in their budget, and below the root entry", async () => {
    const time = await bundleOf("./time.ts", CONVERSIONS);
    const root = await bundleOf("./index.ts", CONVERSIONS);
    const sizes = { minified: time.length, gzip: gzipSync(time).length };
    const full = { minified: root.length, gzip: gzipSync(root).length };
    const text = JSON.stringify({ sizes, full });
    expect(sizes.minified, text).toBeLessThanOrEqual(MINIFIED_LIMIT);
    expect(sizes.gzip, text).toBeLessThanOrEqual(GZIP_LIMIT);
    expect(full.minified - sizes.minified, text).toBeGreaterThan(3_000);
    expect(full.gzip - sizes.gzip, text).toBeGreaterThan(1_000);
  });

  it("adds little to a bundle that has the exact conversion already", async () => {
    const exact = await bundleOf("./time.ts", ["convertExact", "rationals"]);
    const both = await bundleOf("./time.ts", ["convertExact", "rationals", ...CONVERSIONS]);
    expect(both.length - exact.length).toBeLessThanOrEqual(ADDED_LIMIT);
  });
});
