import * as fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeClock } from "./testing.ts";
import { throttle, type ThrottleOutcome } from "./throttle.ts";

type Lane = "error" | "routine";

/** This function gives a throttle with a log of its starts and of its outcomes, on a fake clock. */
const rig = (gapMs = 100) => {
  const clock = fakeClock();
  const starts: [number, string][] = [];
  const ends: string[] = [];
  const gate = throttle<string, Lane>((value) => void starts.push([clock.now(), value]), {
    gapMs,
    lanes: ["error", "routine"],
    clock,
    onOutcome: (outcome, value, lane) => void ends.push(`${outcome} ${value} ${lane}`),
  });
  return { clock, starts, ends, gate };
};

describe("throttle", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("gives the first value at once, and the newest value of the gap at its end", () => {
    const { clock, starts, ends, gate } = rig();
    gate.give("a");
    gate.give("b");
    clock.tick(40);
    gate.give("c");
    expect(gate.waiting).toBe(1);
    clock.tick(200);
    expect(starts).toEqual([[0, "a"], [100, "c"]]);
    expect(ends).toEqual(["first a routine", "replaced b routine", "waited c routine"]);
    expect([gate.waiting, clock.pending]).toEqual([0, 0]);
  });

  it("opens a gap after a value that waited, and gives a value at once when the gap ended", () => {
    const { clock, starts, gate } = rig();
    gate.give("a");
    gate.give("b");
    clock.tick(150);
    gate.give("c");
    clock.tick(150);
    gate.give("d");
    expect(starts).toEqual([[0, "a"], [100, "b"], [200, "c"], [300, "d"]]);
  });

  it("gives the turn to the most urgent lane, and the other lane waits for one more gap", () => {
    const { clock, starts, gate } = rig();
    gate.give("a");
    gate.give("b");
    gate.give("fault", "error");
    expect(gate.waiting).toBe(2);
    clock.tick(300);
    expect(starts).toEqual([[0, "a"], [100, "fault"], [200, "b"]]);
  });

  it("has one lane by default, and gives its name with each value", () => {
    const clock = fakeClock();
    const run = vi.fn<(value: number, lane: string) => void>();
    const gate = throttle(run, { gapMs: 10, clock });
    gate.give(1);
    gate.give(2);
    gate.give(3);
    clock.tick(10);
    expect(run.mock.calls).toEqual([[1, "default"], [3, "default"]]);
  });

  it("keeps a value of undefined", () => {
    const clock = fakeClock();
    const run = vi.fn<(value: undefined) => void>();
    const gate = throttle(run, { gapMs: 10, clock });
    gate.give(undefined);
    gate.give(undefined);
    clock.tick(10);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("drops the values that wait at a stop, and stays stopped", () => {
    const { clock, starts, ends, gate } = rig();
    gate.give("a");
    gate.give("b");
    gate.give("c", "error");
    gate.stop();
    expect(clock.pending).toBe(0);
    gate.stop();
    gate.give("d");
    clock.tick(500);
    expect(starts).toEqual([[0, "a"]]);
    expect(ends).toEqual(["first a routine", "dropped b routine", "dropped c error"]);
    expect(gate.waiting).toBe(0);
  });

  it("lets the function give a value and stop the throttle", () => {
    const clock = fakeClock();
    const seen: number[] = [];
    const gate = throttle<number>(
      (value) => {
        seen.push(value);
        if (value === 3) gate.stop();
        gate.give(value + 1);
      },
      { gapMs: 10, clock },
    );
    gate.give(1);
    expect(seen).toEqual([1]);
    clock.tick(100);
    expect(seen).toEqual([1, 2, 3]);
    expect(clock.pending).toBe(0);
  });

  it("keeps the gap and the other values after an error of the function", () => {
    const clock = fakeClock();
    const seen: string[] = [];
    const gate = throttle<string, Lane>(
      (value) => {
        seen.push(`${clock.now()} ${value}`);
        if (value.startsWith("bad")) throw new Error(value);
      },
      { gapMs: 10, lanes: ["error", "routine"], clock },
    );
    expect(() => gate.give("bad 1")).toThrow("bad 1");
    gate.give("bad 2", "error");
    gate.give("good");
    expect(seen).toEqual(["0 bad 1"]);
    expect(() => clock.tick(10)).toThrow("bad 2");
    clock.tick(10);
    expect(seen).toEqual(["0 bad 1", "10 bad 2", "20 good"]);
  });

  it("keeps the gap whole when a timer comes before its time", () => {
    const clock = fakeClock();
    const starts: number[] = [];
    // This clock starts each timer 0.4 ms too soon, as the timer of a browser can do.
    const soon = { now: () => clock.now(), after: (ms: number, run: () => void) => clock.after(ms - 0.4, run) };
    const gate = throttle<string>(() => void starts.push(clock.now()), { gapMs: 10, clock: soon });
    gate.give("a");
    gate.give("b");
    clock.tick(50);
    expect(starts).toHaveLength(2);
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(10);
    expect(starts[1]! - starts[0]!).toBeLessThan(11);
  });

  it("uses the real clock by default", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const seen: string[] = [];
    const gate = throttle<string>((value) => void seen.push(value), { gapMs: 1000 });
    gate.give("a");
    gate.give("b");
    vi.advanceTimersByTime(999);
    expect(seen).toEqual(["a"]);
    vi.advanceTimersByTime(1);
    expect(seen).toEqual(["a", "b"]);
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])("refuses the gap %s", (gapMs) => {
    expect(() => throttle(() => undefined, { gapMs })).toThrow(RangeError);
  });

  it("refuses two lanes with one name, and a value for a lane that it does not have", () => {
    expect(() => throttle(() => undefined, { gapMs: 1, lanes: ["a", "a"] })).toThrow("Two lanes have one name: a, a.");
    const gate = throttle<number>(() => undefined, { gapMs: 1, lanes: ["a", "b"] });
    expect(() => gate.give(1, "c")).toThrow("The throttle has no lane c. Its lanes are a, b.");
  });

  it("holds its laws for each sequence of values, waits and a stop", () => {
    const step = fc.oneof(
      { weight: 5, arbitrary: fc.record({ give: fc.constantFrom<Lane>("error", "routine") }) },
      { weight: 4, arbitrary: fc.record({ wait: fc.integer({ min: 0, max: 250 }) }) },
      { weight: 1, arbitrary: fc.record({ block: fc.integer({ min: 0, max: 250 }) }) },
    );
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 120 }), fc.array(step, { maxLength: 60 }), fc.boolean(), (gapMs, steps, stops) => {
        const clock = fakeClock();
        const starts: { at: number; id: number; lane: Lane }[] = [];
        const ends = new Map<number, ThrottleOutcome>();
        const given: { at: number; lane: Lane }[] = [];
        const gate = throttle<number, Lane>((id, lane) => void starts.push({ at: clock.now(), id, lane }), {
          gapMs,
          lanes: ["error", "routine"],
          clock,
          onOutcome(outcome, id) {
            expect(ends.has(id)).toBe(false);
            ends.set(id, outcome);
          },
        });
        for (const s of steps) {
          if ("give" in s) {
            given.push({ at: clock.now(), lane: s.give });
            gate.give(given.length - 1, s.give);
          } else if ("wait" in s) clock.tick(s.wait);
          else clock.block(s.block);
        }
        if (stops) gate.stop();
        clock.tick(10_000);
        // Each value has one end, and nothing stays.
        expect(ends.size).toBe(given.length);
        expect([gate.waiting, clock.pending]).toEqual([0, 0]);
        expect(starts.map(({ id }) => id).toSorted((a, b) => a - b)).toEqual([...ends].filter(([, end]) => end === "first" || end === "waited").map(([id]) => id).toSorted((a, b) => a - b));
        if (!stops) expect([...ends.values()]).not.toContain("dropped");
        // Two starts have the gap between them.
        for (let i = 1; i < starts.length; i += 1) expect(starts[i]!.at - starts[i - 1]!.at).toBeGreaterThanOrEqual(gapMs);
        for (const lane of ["error", "routine"] as const) {
          // Each lane keeps its sequence, and with no stop its newest value gets a turn.
          const ids = starts.filter((s) => s.lane === lane).map(({ id }) => id);
          expect(ids).toEqual(ids.toSorted((a, b) => a - b));
          const newest = given.findLastIndex((g) => g.lane === lane);
          if (!stops && newest >= 0) expect(ids.at(-1)).toBe(newest);
        }
      }),
      { numRuns: 500 },
    );
  });
});
