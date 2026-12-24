import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { bfdDetector, bgpHold, flowOutage, ospfDead, routeConvergence, silenceDetection } from "./route-convergence.ts";

const HOLD = bgpHold(2, 6);
const BFD = bfdDetector(0.24, 3);

describe("the detection of a silence", () => {
  it("comes between the length of the timer minus one interval and its length", () => {
    expect(silenceDetection(HOLD)).toEqual({ low: 4, high: 6 });
    const found = silenceDetection(BFD)!;
    expect(found.low).toBeCloseTo(0.48);
    expect(found.high).toBeCloseTo(0.72);
    expect(silenceDetection(ospfDead(10, 40))).toEqual({ low: 30, high: 40 });
  });
  it("does not come from a detector with the length 0", () => {
    expect(silenceDetection(bgpHold(0, 0))).toBeNull();
  });
  it("refuses a timer that expires with no failure", () => {
    expect(() => silenceDetection(bgpHold(6, 2))).toThrow(/shorter than its interval/);
    expect(() => bfdDetector(0.1, 0)).toThrow(/multiplier/);
  });
});

describe("the convergence of the routes", () => {
  it("has the first detector, and adds each term after it", () => {
    expect(routeConvergence("silence", [HOLD], { install: 0.1 })).toEqual({ by: "bgp", low: 4, high: 6.1 });
    const both = routeConvergence("silence", [HOLD, BFD], { install: 0.08 })!;
    expect(both.by).toBe("bfd");
    expect(both.low).toBeCloseTo(0.48);
    expect(both.high).toBeCloseTo(0.8);
  });
  it("needs no detector for a link that goes down", () => {
    expect(routeConvergence("link-down", [HOLD], { message: 0.1, routers: 2, compute: 0.05, install: 0.1 })).toEqual({ by: "link", low: 0, high: 0.1 * 2 + 0.05 + 0.1 });
  });
  it("does not come for a silence with no detector", () => {
    expect(routeConvergence("silence", [])).toBeNull();
    expect(routeConvergence("silence", [bgpHold(0, 0)])).toBeNull();
  });
  it("never gets longer when a detector is added", () => {
    const detector = fc.tuple(fc.double({ min: 0.01, max: 60, noNaN: true }), fc.integer({ min: 1, max: 10 })).map(([interval, multiplier]) => bfdDetector(interval, multiplier));
    fc.assert(
      fc.property(fc.array(detector, { minLength: 1, maxLength: 5 }), detector, (detectors, more) => {
        const before = routeConvergence("silence", detectors)!;
        const after = routeConvergence("silence", [...detectors, more])!;
        expect(after.high).toBeLessThanOrEqual(before.high);
        expect(after.low).toBeLessThanOrEqual(before.low);
        expect(after.low).toBeLessThanOrEqual(after.high);
      }),
    );
  });
});

describe("the outage of a flow", () => {
  it("ends at the first retransmission after the move", () => {
    // the ladder from 0.2 s: 0.2, 0.6, 1.4, 3, 6.2
    const outage = flowOutage({ low: 0.5, high: 2 }, 0.2);
    expect(outage.low).toBeCloseTo(0.6);
    expect(outage.high).toBeCloseTo(3);
  });
  it("comes after the move, and before two times the move and one timer", () => {
    fc.assert(
      fc.property(fc.double({ min: 0, max: 100, noNaN: true }), fc.double({ min: 0.05, max: 3, noNaN: true }), (move, rto) => {
        const { high } = flowOutage({ low: move, high: move }, rto);
        expect(high).toBeGreaterThan(move);
        expect(high).toBeLessThanOrEqual(2 * move + rto + 1e-9);
      }),
    );
  });
  it("refuses a timer of 0", () => {
    expect(() => flowOutage({ low: 0, high: 1 }, 0)).toThrow(/retransmission timer/);
  });
});
