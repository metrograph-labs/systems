import type { Fault, FaultPlan } from "@mark1russell7/rigor-chaos";
import { faultPlanOf } from "@mark1russell7/rigor-chaos";
import { describe, expect, it } from "vitest";
import type { ShareCheck, ShareEvent, ShareRule } from "./shares.ts";
import {
  NO_FAULTS,
  SHARES_END,
  SHARES_JOBS,
  SHARES_TOPOLOGY,
  fairShares,
  messageChannel,
  referenceBrokers,
  sharesFindings,
  sharesPlans,
  sharesTrace,
  sweepShares,
} from "./shares.ts";

const RUN = { topology: SHARES_TOPOLOGY, jobs: SHARES_JOBS, end: SHARES_END };
const MEMORY = SHARES_TOPOLOGY.memory;

/**
 * This time is the limit of a test with a full sweep, in ms. A sweep is more than 3,000 runs on a virtual clock, and it uses only the processor.
 * With coverage, it takes 4 s to 5.4 s on a runner of CI, thus the default limit of 5 s is too near.
 */
const SWEEP_LIMIT = 60_000;

/** This function gives the checks that a trace breaks, each one time. */
const checksOf = (events: readonly ShareEvent[]): readonly ShareCheck[] => [...new Set(sharesFindings(SHARES_TOPOLOGY, events).map((finding) => finding.check))];

describe("the checks of a trace", () => {
  const word = (at: number, child: string, limit: number, sent = at - 20): ShareEvent => ({ at, ev: "word", child, sent, limit });
  const limit = (at: number, child: string, to: number): ShareEvent => ({ at, ev: "limit", child, limit: to });

  it("finds a sum of the limits that is more than the memory, and permits a sum that is equal to it", () => {
    const full = [word(1_000, "vm-a", 12_288), limit(1_000, "vm-a", 12_288)];
    expect(checksOf(full)).toEqual([]);
    const over = [...full, word(1_500, "vm-b", 2_049), limit(1_500, "vm-b", 2_049)];
    expect(sharesFindings(SHARES_TOPOLOGY, over)).toEqual([{ check: "sum", at: 1_500, child: "vm-b", why: `the limits are ${MEMORY + 1} MiB, and the host has ${MEMORY} MiB` }]);
  });

  it("finds a limit that grows in silence, from the send time of the word and not from its arrival", () => {
    expect(checksOf([limit(10, "vm-a", 3_000)])).toEqual(["silence"]);
    expect(checksOf([word(5_000, "vm-a", 3_000, 2_000), limit(5_000, "vm-a", 3_000)])).toEqual([]);
    expect(checksOf([word(5_001, "vm-a", 3_000, 2_000), limit(5_001, "vm-a", 3_000)])).toEqual(["silence"]);
    // a shrink in silence is permitted
    expect(checksOf([limit(90_000, "vm-a", 1_024)])).toEqual([]);
  });

  it("finds a VM in a slot that the pool gave back, until a word from after that time has the slot in it", () => {
    const start: ShareEvent = { at: 9_000, ev: "start", child: "pool", job: 0, memory: 2_048, slot: 2 };
    const gave = [word(1_000, "pool", 8_192), limit(1_000, "pool", 8_192), limit(5_000, "pool", 4_096)];
    expect(checksOf([...gave, start])).toEqual(["slot"]);
    expect(checksOf([...gave, word(8_000, "pool", 6_144, 4_999), start])).toEqual(["slot"]);
    expect(checksOf([...gave, word(8_000, "pool", 4_096, 7_000), start])).toEqual(["slot"]);
    expect(checksOf([...gave, word(8_000, "pool", 6_144, 7_000), start])).toEqual([]);
    expect(checksOf([...gave, { ...start, slot: 1 }])).toEqual([]);
  });

  it("refuses a child that the topology does not have", () => {
    expect(() => checksOf([limit(1, "vm-c", 1)])).toThrow("the topology has no child vm-c");
  });
});

describe("the channel of the messages", () => {
  const link = { connection: 0, direction: "up" } as const;
  /** This function gives the arrivals of 5 messages, one each second, with a latency of 20 ms. */
  const arrivals = (...faults: readonly Fault[]) => {
    const channel = messageChannel(faultPlanOf(faults), 20);
    return [0, 1, 2, 3, 4].map((frame) => channel(0, "up", frame, frame * 1_000));
  };

  it("loses, doubles, delays and reorders the messages of its point only", () => {
    expect(arrivals()).toEqual([[20], [1_020], [2_020], [3_020], [4_020]]);
    expect(arrivals({ ...link, at: { frame: 1 }, kind: "drop", count: 2 })).toEqual([[20], [], [], [3_020], [4_020]]);
    expect(arrivals({ ...link, at: { frame: 1 }, kind: "duplicate", copies: 2 })).toEqual([[20], [1_020, 1_040, 1_060], [2_020], [3_020], [4_020]]);
    expect(arrivals({ ...link, at: { frame: 1 }, kind: "delay", ms: 5_000, forMs: 1 })).toEqual([[20], [6_020], [2_020], [3_020], [4_020]]);
    expect(arrivals({ ...link, at: { frame: 1 }, kind: "delay", ms: 5_000, forMs: 1_001 })).toEqual([[20], [6_020], [7_020], [3_020], [4_020]]);
    expect(arrivals({ ...link, at: { frame: 1 }, kind: "reorder", count: 3, holdMs: 2_500 })).toEqual([[20], [3_522], [3_521], [3_520], [4_020]]);
    expect(arrivals({ ...link, connection: 1, at: { frame: 1 }, kind: "drop", count: 2 })).toEqual(arrivals());
    expect(arrivals({ ...link, direction: "down", at: { frame: 1 }, kind: "drop", count: 2 })).toEqual(arrivals());
  });

  it("refuses a fault that has no meaning for a message", () => {
    expect(() => arrivals({ ...link, at: { frame: 1 }, kind: "cut" })).toThrow("the fault cut has no meaning for a message");
    expect(() => arrivals({ ...link, at: { ms: 1 }, kind: "drop", count: 1 })).toThrow("has its point in frames");
    const window = faultPlanOf([], [{ window: { from: 0, to: 1 }, direction: "up", at: { ms: 0 }, kind: "drop", count: 1 }]);
    expect(() => messageChannel(window, 20)).toThrow("no fault of a window");
  });
});

describe("the shares of the host", () => {
  it("gives each child its floor, gives no child more than it wants, and gives out all that they want", () => {
    const floors = [2, 3, 5];
    for (let memory = 10; memory <= 40; memory += 3)
      for (const a of [0, 2, 7, 19]) for (const b of [0, 9, 30]) for (const c of [4, 11, 40]) {
        const wants = [a, b, c];
        const shares = fairShares(memory, floors.map((floor, index) => ({ floor, want: wants[index]! })));
        const tops = floors.map((floor, index) => Math.max(floor, wants[index]!));
        for (const [index, share] of shares.entries()) {
          expect(share).toBeGreaterThanOrEqual(floors[index]!);
          expect(share).toBeLessThanOrEqual(tops[index]!);
        }
        expect(shares.reduce((total, share) => total + share, 0)).toBe(Math.min(memory, tops.reduce((total, top) => total + top, 0)));
      }
  });
});

describe("the lab of the memory shares (SYS-169)", () => {
  const quiet = sharesTrace(referenceBrokers(), { ...RUN, plan: NO_FAULTS });

  it("moves the memory between all the children with no fault, thus the checks have something to read", () => {
    expect(quiet.waiting).toEqual([]);
    for (const child of SHARES_TOPOLOGY.children) {
      const limits = quiet.events.flatMap((event) => (event.ev === "limit" && event.child === child.name ? [event.limit] : []));
      expect(Math.max(...limits)).toBeGreaterThanOrEqual(5 * child.floor);
      expect(limits.at(-1)).toBe(child.floor);
    }
    expect(sharesFindings(SHARES_TOPOLOGY, quiet.events)).toEqual([]);
  });

  it("loses, doubles and delays each message of the run with no fault", () => {
    const plans = sharesPlans(quiet.frames, { drawn: 0 });
    const keys = new Set(plans.flatMap((plan) => plan.faults.map((fault) => `${fault.kind} ${fault.connection} ${fault.direction} ${JSON.stringify(fault.at)}`)));
    const messages = quiet.frames.reduce((total, counts) => total + counts.up + counts.down, 0);
    expect(messages).toBeGreaterThan(700);
    // the drop of one message and the long silence share a key
    expect(keys.size).toBe(3 * messages);
    expect(plans).toHaveLength(4 * messages);
  });

  it("gives the same trace for the same inputs", () => {
    const plan = sharesPlans(quiet.frames, { drawn: 1 }).at(-1) as FaultPlan;
    expect(sharesTrace(referenceBrokers(), { ...RUN, plan })).toEqual(sharesTrace(referenceBrokers(), { ...RUN, plan }));
  });

  it("passes the reference brokers against each plan, and each job starts", () => {
    const sweep = sweepShares(referenceBrokers(), RUN);
    expect(sweep).toMatchObject({ broken: { sum: 0, silence: 0, slot: 0 }, stuck: 0, first: null });
    expect(sweep.runs).toBeGreaterThan(3_000);
  }, SWEEP_LIMIT);

  // the gate of the lab: a lab that passes one of these brokers measures nothing
  it.each<[readonly ShareRule[], readonly ShareCheck[]]>([
    [["silence"], ["sum", "silence", "slot"]],
    [["fence"], ["sum"]],
    [["fence", "answer"], ["sum", "silence", "slot"]],
    [["answer"], ["silence"]],
    [["booking"], ["sum"]],
    [["reclaim"], ["sum"]],
  ])("fails the brokers that do not follow the rules %j, by the checks %j", (rules, checks) => {
    const { broken, first } = sweepShares(referenceBrokers(rules), RUN);
    expect(Object.entries(broken).flatMap(([check, runs]) => (runs > 0 ? [check] : []))).toEqual(checks);
    expect(first?.findings.length).toBeGreaterThan(0);
  }, SWEEP_LIMIT);
});
