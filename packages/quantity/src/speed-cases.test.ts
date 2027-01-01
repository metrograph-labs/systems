import { fileURLToPath } from "node:url";
import { canonicalJson, sha256Hex } from "@mark1russell7/rigor-generators";
import { describe, expect, it } from "vitest";
import { CASES, PACKAGE_CASES } from "../bench/speed-cases.ts";
import { SPEED_GATE } from "../bench/speed-options.ts";

// The test uses only the folder of the package, because a mutation run copies only that folder.
const FOLDER = fileURLToPath(new URL("..", import.meta.url));

// This test reads no time. The speed gate reads the times in CI (`bench/speed-gate.ts`).
describe("the cases of the speed gate", () => {
  it("have the four functions of the hot path", () => {
    expect(SPEED_GATE.cases.map((id) => id.split(" ")[0])).toEqual(["convert", "add", "format", "formatDuration"]);
  });

  it.each(Object.keys(PACKAGE_CASES))("%s: gives one result for the same input", async (id) => {
    const [first, second] = [await PACKAGE_CASES[id]?.(FOLDER), await PACKAGE_CASES[id]?.(FOLDER)];
    expect(first?.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(second?.hash).toBe(first?.hash);
    // A second call in the same process gives the same result too.
    expect(sha256Hex(canonicalJson(first?.run()))).toBe(first?.hash);
    expect(Object.keys(CASES)).toContain(id);
  });

  it.each([
    ["convert 4000 amounts between eight pairs of units", 4000],
    ["add 4000 times in four units", 4000],
    ["format 4000 amounts in eight units", 4000],
    ["formatDuration of 1000 times", 1000],
  ])("%s: gives %i results, and most of them are different", async (id, count) => {
    const arm = await PACKAGE_CASES[id]?.(FOLDER);
    const results = arm?.run() as unknown[];
    expect(results).toHaveLength(count);
    expect(new Set(results).size).toBeGreaterThan(count / 2);
  });
});
