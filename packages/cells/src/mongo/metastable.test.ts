import { schedule } from "@mark1russell7/rigor-chaos";
import { valueIn } from "@mark1russell7/quantity";
import { describe, expect, it } from "vitest";
import { stable } from "../stability.ts";
import { AFTER, CAPACITY, METASTABLE_CELLS, METASTABLE_SPECS, TRIES, TRIGGER, TRY, model, profileOf, termsOf } from "./metastable.ts";

/** This function gives the share of the failed requests of the model in the last window. */
const lost = (load: number, tries: number, trigger = true, capacity = CAPACITY): number => {
  const times = schedule(profileOf(load, trigger), { arrivals: "uniform" }).times.map((time) => time / 1000);
  const last = model(times, { capacity, tries, limit: TRY }).filter((request) => request.planned >= AFTER);
  return last.filter((request) => !request.served).length / last.length;
};

describe("the law of the metastable failure (SYS-70)", () => {
  it("gives the state of each cell from Theorem 2, with the tries as the work of one arrival", () => {
    for (const { load, tries, trigger, down } of METASTABLE_SPECS) expect(down).toBe(trigger && !stable(termsOf(load, tries)));
    expect(METASTABLE_SPECS.filter((spec) => spec.down).map((spec) => spec.label)).toEqual(["loop"]);
  });

  it("gives the same state in the model of the server and its clients", () => {
    // the last requests of the loop get the server for themselves when the schedule ends, thus some of them end in time
    for (const { load, tries, trigger, down } of METASTABLE_SPECS) expect(Math.round(lost(load, tries, trigger) * 20) / 20).toBe(down ? 1 : 0);
  });

  it("puts the border of the model where the law puts it: at L · k = C", () => {
    for (const tries of [2, 3, TRIES]) {
      expect(lost((0.85 * CAPACITY) / tries, tries)).toBe(0);
      expect(lost((1.15 * CAPACITY) / tries, tries)).toBeGreaterThan(0.9);
    }
  });

  it("keeps the state of each cell when the calibration is wrong by its tolerance", () => {
    for (const error of [0.85, 1.15])
      for (const { load, tries, trigger, down } of METASTABLE_SPECS) expect(Math.round(lost(load, tries, trigger, CAPACITY * error) * 20) / 20).toBe(down ? 1 : 0);
  });
});

describe("the cells of the metastable failure", () => {
  it("changes one term of the loop in each control", () => {
    const [loop, ...controls] = METASTABLE_SPECS;
    for (const control of controls)
      expect((["load", "tries", "trigger"] as const).filter((term) => control[term] !== loop![term])).toHaveLength(1);
  });

  it("reads the last window after each request of the trigger ended", () => {
    expect(AFTER).toBeGreaterThan(TRIGGER.to + TRIES * TRY);
    for (const cell of METASTABLE_CELLS) {
      const prediction = cell.prediction;
      const windows = "load" in prediction ? prediction.load?.windows : undefined;
      expect(valueIn(windows!.at(-1)!.from, "s")).toBe(AFTER);
      expect(valueIn(windows!.at(-1)!.to, "s")).toBe(TRIGGER.end);
      expect(valueIn(prediction.detects === null ? prediction.window : { value: 0, unit: "s" }, "s")).toBeGreaterThan(TRIGGER.end + TRIES * TRY + 5 * 8);
      expect(cell.target.limits).toEqual({ cpus: 0.5 });
    }
  });
});
