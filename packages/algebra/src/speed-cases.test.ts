import { fileURLToPath } from "node:url";
import { canonicalJson, sha256Hex } from "@mark1russell7/rigor-generators";
import { describe, expect, it } from "vitest";
import { CASES, CONNECTION, PACKAGE_CASES } from "../bench/speed-cases.ts";
import { machineProblems } from "./machine.ts";

// The test uses only the folder of the package, because a mutation run copies only that folder.
const FOLDER = fileURLToPath(new URL("..", import.meta.url));

// This test reads no time. The speed gate reads the times in CI (`bench/speed-gate.ts`).
describe("the cases of the speed gate", () => {
  it.each(Object.keys(PACKAGE_CASES))("%s: gives one result for the same input", async (id) => {
    const [first, second] = [await PACKAGE_CASES[id]?.(FOLDER), await PACKAGE_CASES[id]?.(FOLDER)];
    expect(first?.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(second?.hash).toBe(first?.hash);
    // A second call in the same process gives the same result too.
    expect(sha256Hex(canonicalJson(first?.run()))).toBe(first?.hash);
    expect(Object.keys(CASES)).toContain(id);
  });

  it("have a machine with no problem, and each of its three timers fires in the run", async () => {
    expect(machineProblems(CONNECTION)).toEqual([]);
    const arm = await PACKAGE_CASES["run a connection with three timers through 300 events"]?.(FOLDER);
    const { taken } = arm?.run() as { taken: Record<string, number> };
    expect(taken["ping"]).toBeGreaterThan(20);
    expect(taken["timeout"]).toBeGreaterThan(5);
    expect(taken["retry"]).toBeGreaterThan(5);
  });

  it("have local times that the package can read", async () => {
    const arm = await PACKAGE_CASES["read the local time of 1000 instants in four zones"]?.(FOLDER);
    expect((arm?.run() as unknown[]).filter((time) => time === undefined)).toEqual([]);
  });
});
