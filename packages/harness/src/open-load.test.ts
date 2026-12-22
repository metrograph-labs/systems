import { describe, expect, it } from "vitest";
import type { Calibration } from "../image/mongo/open-load.mts";
import { calibrate, openLoad } from "../image/mongo/open-load.mts";

/** This function gives a clock that moves only when a program sleeps, and the sleeps of several programs end in the order of their times. */
const virtual = () => {
  let time = 0;
  const waiting: { readonly at: number; readonly wake: () => void }[] = [];
  const now = () => time;
  const sleep = (ms: number) => new Promise<void>((wake) => waiting.push({ at: time + ms, wake }));
  /** This function operates a program to its end. It moves the clock when each program sleeps. */
  const operate = async <T>(program: Promise<T>): Promise<T> => {
    let open = true;
    const end = program.finally(() => (open = false));
    end.catch(() => undefined);
    while (open) {
      await new Promise((resolve) => setImmediate(resolve));
      waiting.sort((a, b) => a.at - b.at);
      const first = waiting.shift();
      if (first === undefined) continue;
      time = first.at;
      first.wake();
    }
    return end;
  };
  return { now, sleep, operate };
};

/** This function operates a load on a virtual clock, and gives its lines. `replies` tells if try n (from 0) of all tries gets a reply. */
const loaded = async (times: readonly number[], attempts: number, takes: number, replies: (n: number) => boolean) => {
  const clock = virtual();
  const lines: { readonly ev: string; readonly at: number; readonly [field: string]: unknown }[] = [];
  let tries = 0;
  await clock.operate(
    openLoad(times, attempts, {
      now: clock.now,
      sleep: clock.sleep,
      emit: (ev, fields) => lines.push({ ev, at: clock.now(), ...fields }),
      attempt: async () => {
        const n = tries;
        tries += 1;
        await clock.sleep(takes);
        return replies(n);
      },
    }),
  );
  return { lines, tries };
};

describe("the open-loop load with tries", () => {
  it("sends each arrival at its planned time, also when no reply comes", async () => {
    const { lines } = await loaded([0, 100, 200, 1_000], 5, 3_000, () => false);
    expect(lines.filter((line) => line.ev === "sent").map(({ i, at }) => [i, at])).toEqual([[0, 0], [1, 100], [2, 200], [3, 1_000]]);
  });

  it("ends a request with no reply after its last try, with the status 504", async () => {
    const { lines, tries } = await loaded([0], 5, 3_000, () => false);
    expect(tries).toBe(5);
    expect(lines.at(-1)).toEqual({ ev: "replied", at: 15_000, i: 0, status: 504, tries: 5 });
  });

  it("stops its tries at the first reply", async () => {
    const { lines, tries } = await loaded([0], 5, 10, (n) => n === 2);
    expect(tries).toBe(3);
    expect(lines.at(-1)).toEqual({ ev: "replied", at: 30, i: 0, status: 200, tries: 3 });
  });
});

describe("the calibration of the capacity", () => {
  const settings: Calibration = { capacity: 5, first: 20_000, most: 500_000, workers: 4, ms: 8_000, rounds: 5, tolerance: 0.1 };

  /** This function calibrates against a server that reads `rate` documents each second, divided between the workers. */
  const against = (rate: number) => {
    const clock = virtual();
    return clock.operate(calibrate(settings, (size) => clock.sleep((size * settings.workers * 1000) / rate), clock.now));
  };

  it("finds the size that gives the capacity on a slow machine and on a fast one", async () => {
    for (const rate of [200_000, 1_000_000, 2_000_000]) {
      const found = await against(rate);
      expect(found.capacity).toBeGreaterThan(4.5);
      expect(found.capacity).toBeLessThan(5.5);
      expect(found.size).toBeGreaterThan((rate / 5) * 0.85);
      expect(found.size).toBeLessThan((rate / 5) * 1.15);
    }
  });

  it("refuses a machine that needs more documents than the data has", async () => {
    await expect(against(10_000_000)).rejects.toThrow("the data has 500000 documents, and this machine needs 2000000");
  });

  it("refuses a capacity that does not settle", async () => {
    const clock = virtual();
    // the time of a scan does not depend on its size
    const program = calibrate({ ...settings, most: Number.MAX_SAFE_INTEGER }, () => clock.sleep(10_000), clock.now);
    await expect(clock.operate(program)).rejects.toThrow(/the capacity is 0\.40 each second after 5 rounds, wanted 5/);
  });
});
