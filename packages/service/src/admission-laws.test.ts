// The laws of an admission on random scripts of requests, returns, stops, waits and changes of the size:
// 1. The used amounts equal the sum of the open leases. A new lease fits in the size.
// 2. Each request gets one answer, and the queue is not longer than its bound.
// 3. The requests that wait get their leases in the sequence of their arrival.
// 4. After the last return, no amount, no timer and no waiter stays.
//
// The last part is the gate of the entry: past the knee of a service, the 99th percentile of the admitted requests stays
// flat, and the same service with no leases fails the same limit. It operates on a fake clock, thus the load of the
// machine does not change its result.

import { quantile } from "@mark1russell7/rigor-statistics";
import { seedOf } from "@mark1russell7/rigor-generators";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Admitted, Resources, Shed } from "./admission.ts";
import { openAdmission } from "./admission.ts";
import { totalOf } from "./authority.ts";
import { fakeClock, seeded } from "./testing.ts";

/** This function lets the answers that are ready arrive. */
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
};

const amounts = fc.record({ memory: fc.integer({ min: 0, max: 6 }), loop: fc.integer({ min: 0, max: 6 }) });
const step = fc.oneof(
  { weight: 5, arbitrary: fc.record({ do: fc.constant("take" as const), cost: amounts }) },
  { weight: 4, arbitrary: fc.record({ do: fc.constant("release" as const), at: fc.nat(20) }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant("abort" as const), at: fc.nat(20) }) },
  { weight: 2, arbitrary: fc.record({ do: fc.constant("advance" as const), ms: fc.integer({ min: 1, max: 40 }) }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constant("resize" as const), size: amounts }) },
);

describe("the laws of an admission", () => {
  it("keeps the amounts, the bound of the queue and the sequence, and leaks nothing", async () => {
    await fc.assert(
      fc.asyncProperty(amounts, fc.integer({ min: 0, max: 4 }), fc.array(step, { maxLength: 60 }), async (first, length, script) => {
        const clock = fakeClock();
        const admission = openAdmission({ name: "api", size: first, queue: { length, wait: 50 }, clock });
        let size: Resources = first;
        const open: Admitted[] = [];
        const stops = new Map<number, AbortController>();
        const answers = new Map<number, number>();
        const order: number[] = [];
        let id = 0;
        const check = (): void => {
          const reading = admission.reading();
          const sum = totalOf(open.map((lease) => lease.cost));
          for (const name of ["memory", "loop"]) expect(reading.used[name]).toBe(sum[name] ?? 0);
          expect(reading.leases).toBe(open.length);
          expect(reading.waiting).toBeLessThanOrEqual(length);
          expect(reading.waiting).toBe(id - answers.size);
        };
        for (const action of script) {
          if (action.do === "take") {
            const mine = id++;
            const stop = new AbortController();
            stops.set(mine, stop);
            void admission.take(action.cost, { signal: stop.signal }).then((answer: Admitted | Shed) => {
              answers.set(mine, (answers.get(mine) ?? 0) + 1);
              stops.delete(mine);
              if (!answer.ok) return;
              order.push(mine);
              open.push(answer);
              const sum = totalOf(open.map((lease) => lease.cost));
              for (const [name, value] of Object.entries(answer.cost)) if (value > 0) expect(sum[name]).toBeLessThanOrEqual(size[name]!);
            });
          } else if (action.do === "release" && open.length > 0) {
            open.splice(action.at % open.length, 1)[0]!.release();
          } else if (action.do === "abort" && stops.size > 0) {
            [...stops.values()][action.at % stops.size]!.abort();
          } else if (action.do === "advance") {
            await clock.advance(action.ms);
          } else if (action.do === "resize") {
            size = action.size;
            admission.resize(size);
          }
          await settle();
          check();
        }
        expect(order).toEqual([...order].sort((a, b) => a - b));
        admission.close();
        await settle();
        for (const lease of open.splice(0)) lease.release();
        check();
        expect([...answers.values()].every((count) => count === 1)).toBe(true);
        expect(clock.pending).toBe(0);
      }),
      { numRuns: 200, seed: seedOf("admission-laws") },
    );
  });
});

/** The mean work of a request, in milliseconds. One event loop does 1 ms of work in each millisecond at the best. */
const WORK = 10;
const SPAN = 6_000;

/**
 * This function gives the times of the requests of a service on one event loop, at `load` times its capacity.
 * The requests share the loop, and each open request makes the loop slower by 1 %, as the garbage collection of a larger heap
 * does. Thus the service has a knee.
 */
const serve = async (load: number, leases: boolean): Promise<{ readonly p99: number; readonly rate: number; readonly shed: number; readonly longest: number }> => {
  const clock = fakeClock();
  const random = seeded(seedOf("admission-overload"));
  const admission = openAdmission({ name: "api", size: { loop: 5 * WORK }, queue: { length: 10, wait: 100 }, clock });
  const active = new Set<{ left: number; readonly from: number; readonly release: () => void }>();
  const times: number[] = [];
  let shed = 0;
  let longest = 0;
  for (let at = 0; at < SPAN; at += 1) {
    if (random() < load / WORK) {
      const from = at;
      const left = WORK * (0.5 + random());
      if (leases)
        void admission.take({ loop: Math.ceil(left) }).then((answer) => {
          if (answer.ok) active.add({ left, from, release: answer.release });
          else shed += 1;
        });
      else active.add({ left, from, release: () => {} });
    }
    await Promise.resolve();
    await Promise.resolve();
    const share = 1 / (active.size * (1 + active.size / 100));
    for (const job of active) {
      job.left -= share;
      if (job.left > 0) continue;
      active.delete(job);
      times.push(at + 1 - job.from);
      job.release();
    }
    longest = Math.max(longest, admission.reading().waiting);
    clock.tick(1);
  }
  // an admitted request that is not complete counts with its age: without it, a stuck service looks fast
  return { p99: quantile([...times, ...[...active].map((job) => SPAN - job.from)], 0.99), rate: times.length / (SPAN / WORK), shed, longest };
};

describe("a service past its knee", () => {
  it("keeps the p99 of the admitted requests flat and its work rate high, and with no leases it does not", async () => {
    // the longest wait, and then the largest request (1.5 * WORK) when it shares the loop with the smallest ones: 10 of them
    // fill the size, and the loop is then 10 % slower
    const limit = 100 + 1.5 * WORK * 10 * 1.1;
    const p99s: number[] = [];
    const knee = await serve(1, true);
    for (const load of [1.5, 2, 4]) {
      const served = await serve(load, true);
      expect(served.p99, `load ${load}`).toBeLessThanOrEqual(limit);
      p99s.push(served.p99);
      expect(served.rate, `load ${load}`).toBeGreaterThan(0.9 * knee.rate);
      expect(served.shed, `load ${load}`).toBeGreaterThan(0);
      // the signal to add an instance shows the load
      expect(served.longest, `load ${load}`).toBeGreaterThan(0);
      const open = await serve(load, false);
      expect(open.p99, `load ${load} with no leases`).toBeGreaterThan(5 * limit);
      expect(open.rate, `load ${load} with no leases`).toBeLessThan(0.6 * served.rate);
    }
    // flat: from 1.5 to 4 times the capacity, the p99 goes up by less than 10 %
    expect(Math.max(...p99s) / Math.min(...p99s)).toBeLessThan(1.1);
    // under the knee, the leases refuse nothing
    expect((await serve(0.5, true)).shed).toBe(0);
  });
});
