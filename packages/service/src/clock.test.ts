import { describe, expect, it } from "vitest";
import { platformClock, realClock, unrefClock } from "./clock.ts";

// The entry `/clock` on the timers of the place that operates it. The laws of the clock are in the algebra package.
// This file is also in the browser gate (test/browser/files.ts), where a timer is a number and has no `unref`.

/** This function waits for one timer of a clock and gives the time that passed. */
const passed = (clock: typeof realClock, ms: number): Promise<number> =>
  new Promise((resolve) => {
    const start = clock.now();
    clock.after(ms, () => resolve(clock.now() - start));
  });

describe("the clock entry on real timers", () => {
  it.each([
    ["realClock", realClock],
    ["platformClock()", platformClock()],
  ])("starts a timer of %s after its time, on a clock that does not go back", async (_name, clock) => {
    // a timer of the platform can start up to one millisecond before its time, because it rounds the time
    expect(await passed(clock, 20)).toBeGreaterThanOrEqual(19);
  });

  it("starts no timer after its cancel, and a second cancel does nothing", async () => {
    let runs = 0;
    const cancel = realClock.after(5, () => (runs += 1));
    cancel();
    cancel();
    await passed(realClock, 20);
    expect(runs).toBe(0);
  });

  it("gives the same timers through unrefClock, also where a timer has no unref", async () => {
    // the second timer keeps the test alive: a timer with no reference does not keep a Node process alive
    const [quiet] = await Promise.all([passed(unrefClock(realClock), 10), passed(realClock, 40)]);
    expect(quiet).toBeGreaterThanOrEqual(9);
  });
});
