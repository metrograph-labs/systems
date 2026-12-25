import { describe, expect, it } from "vitest";
import { mapOrdered, turns } from "./channel.ts";
import type { PoolJob } from "./runner-metrics.ts";
import { fakeClock } from "./testing.ts";

/** This function makes a work that a test ends by hand. */
const gate = <T>() => Promise.withResolvers<T>();
const flush = async (): Promise<void> => {
  for (let turn = 0; turn < 100; turn += 1) await Promise.resolve();
};
type Job = PoolJob & { readonly pool: string };
/** This function makes metrics that keep each job. */
const recorder = () => {
  const jobs: Job[] = [];
  return { jobs, metrics: { job: (pool: string, job: PoolJob) => void jobs.push({ pool, ...job }) } };
};

describe("mapOrdered", () => {
  it("gives the results in the order of the items, with at most `workers` calls at a time", async () => {
    const gates = [0, 1, 2, 3, 4].map(() => gate<void>());
    let active = 0;
    let most = 0;
    const all = mapOrdered(gates, 2, async (item, index) => {
      active += 1;
      most = Math.max(most, active);
      await item.promise;
      active -= 1;
      return index * 10;
    });
    await flush();
    expect(active).toBe(2);
    for (const item of gates.toReversed()) item.resolve();
    expect(await all).toEqual([0, 10, 20, 30, 40]);
    expect(most).toBe(2);
  });

  it("stops at the first fault, waits for the calls that operate, and throws that fault", async () => {
    const slow = gate<void>();
    const started: number[] = [];
    let settled = false;
    const all = mapOrdered([0, 1, 2, 3], 2, async (item) => {
      started.push(item);
      if (item === 0) throw new TypeError("first");
      await slow.promise;
      throw new Error("second");
    });
    const seen = all.catch((error: unknown) => error).finally(() => (settled = true));
    await flush();
    expect(settled).toBe(false);
    slow.resolve();
    expect(await seen).toEqual(new TypeError("first"));
    expect(started).toEqual([0, 1]);
  });

  it("gives an undefined fault to its caller too", async () => {
    await expect(mapOrdered([1], 1, () => Promise.reject(undefined))).rejects.toBeUndefined();
  });

  it("takes an empty list, and refuses a count of workers that starts no work", async () => {
    expect(await mapOrdered([], 4, async () => 1)).toEqual([]);
    for (const workers of [0, -1, Number.NaN]) await expect(mapOrdered([1], workers, async () => 1)).rejects.toThrow("one worker or more");
  });

  it("gives each call to the metrics of the pool", async () => {
    const { jobs, metrics } = recorder();
    await mapOrdered([1, 2], 1, async (item) => item, { metrics, clock: fakeClock() });
    expect(jobs.map(({ pool, outcome }) => [pool, outcome])).toEqual([["mapOrdered", "done"], ["mapOrdered", "done"]]);
  });
});

describe("turns", () => {
  it("does one work at a time, in the order of the calls", async () => {
    const line = turns();
    const first = gate<string>();
    const order: string[] = [];
    const one = line.run(async () => {
      order.push("one");
      return first.promise;
    });
    const two = line.run(() => {
      order.push("two");
      return "b";
    });
    await flush();
    expect(order).toEqual(["one"]);
    expect(line.pending).toBe(2);
    first.resolve("a");
    expect(await Promise.all([one, two])).toEqual(["a", "b"]);
    expect(order).toEqual(["one", "two"]);
    expect(line.pending).toBe(0);
  });

  it("gives a failure to its caller, and starts the next work", async () => {
    const line = turns();
    const bad = line.run(() => {
      throw new RangeError("bad");
    });
    const good = line.run(() => 7);
    await expect(bad).rejects.toThrow("bad");
    expect(await good).toBe(7);
  });

  it("gives the wait, the time and the error of each work to the metrics", async () => {
    const clock = fakeClock();
    const { jobs, metrics } = recorder();
    const line = turns({ clock, metrics, name: "store" });
    const held = gate<void>();
    const one = line.run(() => held.promise);
    const two = line.run(() => Promise.reject(new RangeError("bad")));
    await flush();
    await clock.advance(5);
    held.resolve();
    await one;
    await expect(two).rejects.toThrow("bad");
    expect(jobs).toEqual([
      { pool: "store", waited: 0, took: 5, outcome: "done" },
      { pool: "store", waited: 5, took: 0, outcome: "failed", errorType: "RangeError" },
    ]);
  });
});
