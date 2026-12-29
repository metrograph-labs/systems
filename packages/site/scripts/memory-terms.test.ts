/**
 * The terms of the memory copy agree with the law of the cells. A run that follows the law with a fixed late
 * wake has each term inside its band, and that lateness as the slack that it used.
 */
import { quantity, valueIn } from "@mark1russell7/quantity";
import { memcgThrottle } from "@mark1russell7/algebra";
import { describe, expect, it } from "vitest";
import { HZ } from "../../cells/src/catalog.ts";
import { MEMORY_SPECS, type MemorySpec } from "../../cells/src/memory.ts";
import { stepBand, type MemoryReading, type MemoryThrottlePrediction } from "../../harness/src/index.ts";
import { memoryTermsOf } from "./memory-terms.ts";
import { workflowsOf } from "./terms.ts";

const s = (value: number) => quantity(value, "s");
const EMPTY: MemoryReading = { limits: { high: "max", max: "max", swap: "0" }, start: 832, steps: [], tasks: [], events: {}, stall: null };

/** This function gives the reading of a growth that sleeps as the law says, and wakes `late` seconds after it. */
const growth = (law: MemoryThrottlePrediction, late: number): MemoryReading => {
  const steps = [];
  for (let usage = 832; usage <= law.until; usage += law.batch) {
    const step = memcgThrottle([{ usage: usage - law.batch, high: law.limits.high! }], 1, HZ, law.batch);
    steps.push({ usage, time: s(step.jiffies / HZ + late), high: step.high, read: true });
  }
  return { ...EMPTY, steps, stall: s(steps.reduce((sum, step) => sum + valueIn(stepBand(law, step.usage).band.low, "s"), 0)) };
};

const throttle = (spec: MemorySpec): MemoryThrottlePrediction => {
  if (spec.law.kind !== "throttle") throw new Error("no throttle");
  return spec.law;
};
const FIRST = MEMORY_SPECS[0]!;

describe("the terms of the memory cells", () => {
  it.each(MEMORY_SPECS.slice(0, 2).map((spec) => [spec.plan, spec] as const))("%s: a growth of the law is inside each band", (_, spec) => {
    const law = throttle(spec);
    const terms = memoryTermsOf(law, [growth(law, 0.001), growth(law, 0.002)]);
    expect(terms.filter((term) => term.inside !== true)).toEqual([]);
    expect(terms[1]!.values).toEqual([0.001, 0.002]);
    expect(terms[2]!.values).toEqual([2.001, 2.002]);
  });

  it("gives the slack that the latest step used, and counts a step after its band", () => {
    const law = throttle(FIRST);
    const late = 0.05;
    const reading = growth(law, 0);
    const steps = reading.steps.map((step, index) => (index === 3 ? { ...step, time: s(late) } : step));
    const [outside, quiet, , slack] = memoryTermsOf(law, [{ ...reading, steps }]);
    expect([outside!.median, outside!.inside]).toEqual([1, false]);
    expect([quiet!.median, quiet!.inside]).toEqual([late, false]);
    expect([slack!.median, slack!.inside]).toEqual([late, false]);
    expect(slack!.high).toBe(valueIn(stepBand(law, steps[3]!.usage).band.high, "s"));
  });

  it("does not read a step that the judge did not read", () => {
    const law = throttle(FIRST);
    const reading = growth(law, 0);
    const steps = reading.steps.map((step, index) => (index === 3 ? { ...step, time: s(9), read: false } : step));
    expect(memoryTermsOf(law, [{ ...reading, steps }]).every((term) => term.inside)).toBe(true);
    expect(memoryTermsOf(law, [EMPTY]).slice(1).map((term) => term.median)).toEqual([null, null, null, null]);
  });

  it("gives the part of the sleeps that memory.pressure does not count", () => {
    const law = throttle(FIRST);
    const reading = growth(law, 0);
    const sleeps = reading.steps.reduce((sum, step) => sum + valueIn(stepBand(law, step.usage).band.low, "s"), 0);
    const uncounted = (stall: number) => memoryTermsOf(law, [{ ...reading, stall: s(stall) }]).at(-1)!;
    expect(uncounted(sleeps + 1)).toMatchObject({ term: "the sleep that memory.pressure does not count", median: 0, inside: true });
    expect(uncounted(sleeps - 1)).toMatchObject({ median: 1, inside: false });
  });

  it("counts the kills of each task of an OOM cell", () => {
    const { law } = MEMORY_SPECS[2]!;
    const run = (killed: string): MemoryReading => ({ ...EMPTY, events: { oom_kill: 1 }, tasks: ["a", "b", "c"].map((name) => ({ name, outcome: name === killed ? "killed" : "held", signal: name === killed ? 9 : null })) });
    expect(memoryTermsOf(law, [run("b")]).map((term) => [term.term, term.median, term.inside])).toEqual([
      ["the kills of the OOM killer", 1, true],
      ["the kills of the task a", 0, true],
      ["the kills of the task b", 1, true],
      ["the kills of the task c", 0, true],
    ]);
    expect(memoryTermsOf(law, [run("a")]).filter((term) => term.inside === false).map((term) => term.term)).toEqual(["the kills of the task a", "the kills of the task b"]);
  });

  it("reads the id of each workflow run from its folder one time", () => {
    expect(workflowsOf(["/tmp/x/000-123/cells-1", "/tmp/x/000-123/cells-2", "/tmp/x/001-77/cells-1", "/tmp/other/cells-1"])).toEqual([123, 77]);
  });
});
