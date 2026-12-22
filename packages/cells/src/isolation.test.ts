import { describe, expect, it } from "vitest";
import type { Machine, Rung } from "./isolation.ts";
import { availableOf, rungCost } from "./isolation.ts";

/** A machine with its own clock and memory. Each start takes the next time of `times`, and each instance holds `size` MiB. */
const lab = (times: readonly number[], size: number, fails: (name: string) => boolean = () => false) => {
  let clock = 0;
  let open = 0;
  const names: string[] = [];
  const machine: Machine = { now: () => clock, available: () => 10_000 - open * size, settle: () => Promise.resolve() };
  const rung = (starts: number): Rung => ({
    id: "process",
    starts,
    start: (name) => {
      if (fails(name)) return Promise.reject(new Error("no start"));
      clock += times[names.length] ?? 1;
      names.push(name);
      open += 1;
      return Promise.resolve({
        stop: () => {
          open -= 1;
          clock += 1000;
          return Promise.resolve();
        },
      });
    },
  });
  return { machine, rung, names, open: () => open };
};

describe("rungCost", () => {
  it("does not count the warm-up start or the time of a stop", async () => {
    const { machine, rung } = lab([900, 10, 20, 30], 40);
    const cost = await rungCost(rung(3), machine, { parallel: 4, rounds: 1 });
    expect(cost.startMs).toMatchObject({ n: 3, p50: 20, values: [10, 20, 30] });
  });

  it("divides the fall of the available memory by the count of the open instances, and stops each one", async () => {
    const { machine, rung, names, open } = lab([], 42.5);
    const cost = await rungCost(rung(1), machine, { parallel: 8, rounds: 3 });
    expect(cost.memoryMiB).toEqual({ parallel: 8, p50: 42.5, values: [42.5, 42.5, 42.5] });
    expect(open()).toBe(0);
    expect(new Set(names).size).toBe(names.length);
  });

  it("stops the open instances when one parallel start fails", async () => {
    const { machine, rung, open } = lab([], 40, (name) => name.endsWith("m0-2"));
    await expect(rungCost(rung(1), machine, { parallel: 4, rounds: 1 })).rejects.toThrow("a parallel start of the rung process failed");
    expect(open()).toBe(0);
  });
});

describe("availableOf", () => {
  it("reads the line MemAvailable in MiB, and refuses a text with no such line", () => {
    expect(availableOf("MemTotal:       16384000 kB\nMemAvailable:    2048 kB\n")).toBe(2);
    expect(() => availableOf("MemFree: 1 kB")).toThrow("MemAvailable");
  });
});
