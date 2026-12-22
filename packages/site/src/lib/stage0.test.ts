import { describe, expect, it } from "vitest";
import { floorOf, KEEPALIVE, LAB, LEVELS, levelsOf, RESET, stage0From, timesOf, type Stage0Cell, type Stage0Copy } from "./stage0.ts";

const cell = (name: string, elapsed: readonly (number | null)[], voided = 0): Stage0Cell => ({
  name,
  prediction: { low: 0, high: 0.001 },
  verdict: { decision: "holds", counted: elapsed.length, voided, band: { low: 0, high: 0.005 }, median: elapsed[0] ?? null },
  runs: [...elapsed.map((time) => ({ environment: 0, outcome: "ECONNRESET", elapsed: time, void: null })), ...Array.from({ length: voided }, () => ({ environment: 0, outcome: "ECONNRESET", elapsed: 9, void: "a late timer" }))],
});
const copyOf = (hz: number, worst: readonly [number, number, number]): Stage0Copy => ({
  ranAt: "2027-01-06",
  kernel: "7.0.0",
  hz,
  workflowRuns: ["1"],
  cells: [...LEVELS.map((level, at) => cell(`${RESET} ×${level}`, [0.0001, worst[at] ?? 0], 1)), ...LEVELS.map((level) => cell(`${KEEPALIVE} ×${level}`, [11]))],
});

describe("the study of stage 0", () => {
  it("takes the slowest reset at the cap or less, and not a level over the cap", () => {
    expect(floorOf(copyOf(1000, [0.0015, 0.002, 0.0186]))).toEqual({ jiffy: 0.001, worst: 0.002, delta: 0.002 });
  });

  it("has one jiffy as the minimum of δ_abs", () => {
    expect(floorOf(copyOf(250, [0.0001, 0.0002, 0.0186]))).toEqual({ jiffy: 0.004, worst: 0.0002, delta: 0.004 });
  });

  it("does not count a void run", () => {
    expect(timesOf(cell(RESET, [0.0001], 2))).toEqual([0.0001]);
  });

  it("shows the runs of the lab machine until the first copy, and then the newest copy", () => {
    expect(stage0From({})).toMatchObject({ ranAt: "2026-10-13", hz: 250, floor: { delta: 0.004 } });
    const newest = copyOf(1000, [0.0001, 0.0002, 0.0003]);
    expect(stage0From({ "../data/calibration-2027-01-06.json": copyOf(250, [0, 0, 0]), "../data/calibration-2027-02-03.json": newest })).toMatchObject({ hz: 1000, workflowRuns: ["1"], floor: { delta: 0.001 } });
  });

  it("stops the build at a copy that has no such level", () => {
    expect(() => levelsOf({ ...LAB, cells: [] }, RESET)).toThrow("no cell reset on the next send ×1");
  });
});
