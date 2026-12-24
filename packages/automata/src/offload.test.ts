import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { failoverSpans, flowTableSchedule, type FlowPacket, type FlowTableSettings, type PathSpan } from "./offload.ts";

const TABLE: FlowTableSettings = { capacity: 2, install: 10, idle: 100 };
const packets = (...list: ReadonlyArray<readonly [number, string]>): FlowPacket[] => list.map(([at, flow]) => ({ at, flow }));
const reasons = (list: readonly FlowPacket[], more: Partial<FlowTableSettings> = {}): string[] => flowTableSchedule(list, { ...TABLE, ...more }).outcomes.map((outcome) => outcome.reason);

describe("the table of flows on a card", () => {
  it("sends the first packet and each packet before the entry to the slow path", () => {
    expect(reasons(packets([0, "a"], [9, "a"], [10, "a"], [50, "a"]))).toEqual(["first", "installing", "hit", "hit"]);
    expect(flowTableSchedule(packets([0, "a"], [10, "a"]), TABLE)).toMatchObject({ outcomes: [{ path: "slow" }, { path: "card" }], most: 1, installs: 1 });
  });

  it("keeps the entries of a full table, and it takes a new flow when an entry goes away", () => {
    expect(reasons(packets([0, "a"], [1, "b"], [2, "c"], [30, "a"], [31, "c"]))).toEqual(["first", "first", "full", "hit", "full"]);
    // the entry of b operates from 11, and it goes away at 111
    expect(reasons(packets([0, "a"], [1, "b"], [100, "a"], [110, "c"], [111, "c"]))).toEqual(["first", "first", "hit", "full", "first"]);
  });

  it("removes an entry after the idle time, and not before", () => {
    expect(reasons(packets([0, "a"], [10, "a"], [109, "a"], [209, "a"]))).toEqual(["first", "hit", "hit", "first"]);
  });

  it("gives one first packet for each flow, when the table has room and the packets are dense", () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(fc.nat(9), fc.constantFrom("a", "b", "c", "d")), { maxLength: 60 }), fc.nat(40), (gaps, install) => {
        let at = 0;
        const list = gaps.map(([gap, flow]) => ({ at: (at += gap), flow }));
        const { outcomes, most, installs } = flowTableSchedule(list, { capacity: 4, install, idle: 1000 });
        const flows = new Set(list.map((packet) => packet.flow)).size;
        expect([most, installs, outcomes.filter((outcome) => outcome.reason === "first").length]).toEqual([flows, flows, flows]);
        for (const outcome of outcomes) expect(outcome.path === "card").toBe(outcome.at >= list.find((packet) => packet.flow === outcome.flow)!.at + install && outcome.reason !== "first");
      }),
      { seed: 160 },
    );
  });

  it("does not hold more entries than its capacity", () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(fc.nat(50), fc.integer({ min: 0, max: 20 })), { maxLength: 80 }), fc.nat(5), (gaps, capacity) => {
        let at = 0;
        const { most, outcomes } = flowTableSchedule(gaps.map(([gap, flow]) => ({ at: (at += gap), flow: String(flow) })), { ...TABLE, capacity });
        expect(most).toBeLessThanOrEqual(capacity);
        if (capacity === 0) expect(outcomes.every((outcome) => outcome.reason === "full")).toBe(true);
      }),
      { seed: 160 },
    );
  });

  it("refuses a wrong input", () => {
    expect(() => reasons(packets([5, "a"], [4, "a"]))).toThrow("the packet at 4 is before the packet at 5");
    expect(() => reasons([], { idle: 0 })).toThrow("the idle time is 0");
    expect(() => reasons([], { capacity: -1 })).toThrow("the capacity");
  });
});

describe("the fallback of the hypervisor", () => {
  const short = (spans: readonly PathSpan[]): string => spans.map((span) => `${span.from}-${span.to} ${span.path}`).join(", ");
  const length = (spans: readonly PathSpan[], path: PathSpan["path"]): number => spans.filter((span) => span.path === path).reduce((sum, span) => sum + span.to - span.from, 0);

  it("loses the traffic until the side that selects the path knows", () => {
    const changes = [{ at: 100, up: false }, { at: 500, up: true }];
    expect(short(failoverSpans(changes, 30, 1000))).toBe("0-100 primary, 100-130 lost, 130-530 standby, 530-1000 primary");
    expect(short(failoverSpans(changes, 0, 1000))).toBe("0-100 primary, 100-500 standby, 500-1000 primary");
  });

  it("does not use the standby path for a gap that is shorter than the delay", () => {
    // the news of the gap comes when the primary path is back, thus the standby path takes the traffic late
    expect(short(failoverSpans([{ at: 100, up: false }, { at: 120, up: true }], 50, 1000))).toBe("0-100 primary, 100-120 lost, 120-150 primary, 150-170 standby, 170-1000 primary");
  });

  it("covers the time with no gap, and loses one delay for each long fall", () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 50, max: 500 }), { maxLength: 12 }), fc.nat(50), (steps, delay) => {
        let at = 0;
        const changes = steps.map((step, index) => ({ at: (at += step), up: index % 2 === 1 }));
        const until = at + 1000;
        const spans = failoverSpans(changes, delay, until);
        expect(spans[0]!.from).toBe(0);
        expect(spans.at(-1)!.to).toBe(until);
        spans.slice(1).forEach((span, index) => expect([span.from, span.path === spans[index]!.path]).toEqual([spans[index]!.to, false]));
        expect(length(spans, "lost")).toBe(delay * changes.filter((change) => !change.up).length);
      }),
      { seed: 160 },
    );
  });

  it("refuses changes that are not in sequence", () => {
    expect(() => failoverSpans([{ at: 5, up: false }, { at: 5, up: true }], 0, 10)).toThrow("is not after");
    expect(() => failoverSpans([], -1, 10)).toThrow("the delay");
    expect(failoverSpans([], 5, 0)).toEqual([]);
  });
});
