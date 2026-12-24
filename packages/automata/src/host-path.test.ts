import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { hostReceive, hostSend, pcieRate, pcieTime, receiveSchedule, type HostPath, type PcieLink, type ReceiveRing } from "./host-path.ts";

const LINK: PcieLink = { generation: 3, lanes: 8, payload: 256 };
const COSTS = { call: 100, stack: 1000, cache: 5, memory: 90, cross: 70, mmio: 100, dmaRead: 600, dmaWrite: 300, interrupt: 2000, wake: 3000, copyRate: 10_000_000_000 };
const path = (more: Partial<HostPath> = {}): HostPath => ({ bytes: 1500, costs: COSTS, places: { program: 0, interrupt: 0, card: 0 }, link: LINK, held: 0, ...more });
const total = (steps: ReadonlyArray<{ readonly takes: number }>): number => steps.reduce((sum, step) => sum + step.takes, 0);

describe("a PCIe link", () => {
  it("has the rate of its generation, after the line code", () => {
    expect(pcieRate({ ...LINK, generation: 1, lanes: 1 })).toBe(250_000_000);
    expect(pcieRate({ ...LINK, generation: 2, lanes: 4 })).toBe(2_000_000_000);
    expect(pcieRate(LINK)).toBe(7_876_923_076);
    expect(pcieRate({ ...LINK, generation: 5, lanes: 16 })).toBe(63_015_384_615);
  });

  it("adds a header to each packet of a payload", () => {
    // 1,500 bytes are 6 packets of 256 bytes or less
    expect(pcieTime(1500, LINK, "write")).toBe(Math.ceil(((1500 + 6 * 24) * 1e9) / 7_876_923_076));
    expect(pcieTime(1500, LINK, "read")).toBe(Math.ceil(((1500 + 6 * 20) * 1e9) / 7_876_923_076));
    expect(pcieTime(0, LINK, "write")).toBe(0);
    expect(() => pcieTime(1, { ...LINK, payload: 0 }, "read")).toThrow("the payload is 0");
  });
});

describe("one frame between the program and the card", () => {
  it("copies the data one time in each direction", () => {
    for (const steps of [hostSend(path()), hostReceive(path())]) {
      expect(steps.filter((step) => step.copies > 0).map((step) => [step.id, step.copies, step.takes])).toEqual([["copy", 1500, 150]]);
      expect(steps.some((step) => step.cross)).toBe(false);
    }
  });

  it("crosses the nodes at the steps that leave a node", () => {
    const far = path({ places: { program: 1, interrupt: 0, card: 0 } });
    expect(hostSend(far).flatMap((step) => (step.cross ? [step.id] : []))).toEqual(["descriptor", "doorbell", "read-data"]);
    expect(hostReceive(far).flatMap((step) => (step.cross ? [step.id] : []))).toEqual(["wake", "copy"]);
    const wrongCore = path({ places: { program: 0, interrupt: 1, card: 0 } });
    expect(hostSend(wrongCore).flatMap((step) => (step.cross ? [step.id] : []))).toEqual(["interrupt", "free"]);
    expect(hostReceive(wrongCore).flatMap((step) => (step.cross ? [step.id] : []))).toEqual(["interrupt", "poll", "wake"]);
  });

  it("takes the cost of a cross for each cross, and no more", () => {
    fc.assert(
      fc.property(fc.record({ program: fc.nat(1), interrupt: fc.nat(1), card: fc.nat(1) }), fc.nat(9000), fc.nat(100_000), (places, bytes, held) => {
        for (const law of [hostSend, hostReceive]) {
          const steps = law(path({ places, bytes, held }));
          const local = law(path({ bytes, held }));
          expect(total(steps) - total(local)).toBe(steps.filter((step) => step.cross).length * COSTS.cross);
        }
      }),
      { seed: 158 },
    );
  });

  it("refuses a cost that is not a time", () => {
    expect(() => hostSend(path({ costs: { ...COSTS, mmio: -1 } }))).toThrow("the cost mmio");
    expect(() => hostReceive(path({ costs: { ...COSTS, copyRate: 0 } }))).toThrow("the rate of a copy is 0");
    expect(() => hostReceive(path({ held: 0.5 }))).toThrow("holds the interrupt");
    expect(() => hostReceive(path({ places: { program: -1, interrupt: 0, card: 0 } }))).toThrow("the node of program");
  });
});

const RING: ReceiveRing = { descriptors: 256, delay: 50_000, frames: 0, interrupt: 2000, perFrame: 500 };
const train = (frames: number, gap: number): number[] => Array.from({ length: frames }, (_, index) => index * gap);
const done = (schedule: ReturnType<typeof receiveSchedule>): number[] => schedule.outcomes.flatMap((outcome) => (outcome.kind === "received" ? [outcome.done] : []));

describe("the receive ring", () => {
  it("holds the interrupt of one frame for the full delay", () => {
    expect(receiveSchedule([1000], RING)).toEqual({ outcomes: [{ kind: "received", at: 1000, done: 53_500, interrupt: 0 }], interrupts: [51_000], most: 1 });
    expect(done(receiveSchedule([1000], { ...RING, delay: 0 }))).toEqual([3500]);
  });

  it("stops the wait at the count of the frames", () => {
    const schedule = receiveSchedule(train(8, 1000), { ...RING, frames: 4 });
    expect(schedule.interrupts[0]).toBe(3000);
    // the poll of the first four ends at 7,000, and the other frames came before it
    expect(schedule.interrupts).toHaveLength(1);
    // the wait of a ring that is too small for the count ends at the delay
    expect(receiveSchedule(train(8, 1000), { ...RING, descriptors: 2, frames: 4 }).interrupts[0]).toBe(50_000);
  });

  it("gives one interrupt for each frame of a slow train, and one for a fast train", () => {
    expect(receiveSchedule(train(10, 100_000), RING).interrupts).toHaveLength(10);
    expect(receiveSchedule(train(100, 400), RING).interrupts).toHaveLength(1);
  });

  it("drops the frames that arrive at a full ring", () => {
    // the ring fills in the delay: 100 frames in 10,000 ns, and 64 descriptors
    const schedule = receiveSchedule(train(100, 100), { ...RING, descriptors: 64 });
    expect(schedule.outcomes.filter((outcome) => outcome.kind === "dropped")).toHaveLength(36);
    expect(schedule.most).toBe(64);
    // no delay, and a core that is faster than the wire: no drop
    expect(receiveSchedule(train(1000, 672), { ...RING, delay: 0, descriptors: 64 }).outcomes.every((outcome) => outcome.kind === "received")).toBe(true);
  });

  it("refuses arrivals that go back, and a ring with no descriptor", () => {
    expect(() => receiveSchedule([2, 1], RING)).toThrow("not in their sequence");
    expect(() => receiveSchedule([1], { ...RING, descriptors: 0 })).toThrow("descriptors is 0");
    expect(receiveSchedule([], RING)).toEqual({ outcomes: [], interrupts: [], most: 0 });
  });

  it("keeps each frame: received in sequence, or dropped at a full ring", () => {
    fc.assert(
      fc.property(
        fc.array(fc.nat(3000), { maxLength: 80 }),
        fc.record({ descriptors: fc.integer({ min: 1, max: 40 }), delay: fc.nat(20_000), frames: fc.nat(20), interrupt: fc.nat(5000), perFrame: fc.nat(2000) }),
        (gaps, ring) => {
          let at = 0;
          const arrivals = gaps.map((gap) => (at += gap));
          const schedule = receiveSchedule(arrivals, ring);
          expect(schedule.outcomes.map((outcome) => outcome.at)).toEqual(arrivals);
          expect(schedule.most).toBeLessThanOrEqual(ring.descriptors);
          const ends = done(schedule);
          expect(ends).toEqual([...ends].sort((a, b) => a - b));
          const received = schedule.outcomes.flatMap((outcome) => (outcome.kind === "received" ? [outcome] : []));
          // the wait has a limit: the delay, the interrupt, and the frames before it
          for (const frame of received) expect(frame.done - frame.at).toBeLessThanOrEqual(ring.delay + ring.interrupt + ring.descriptors * ring.perFrame);
          // a drop has a full ring at its time
          for (const outcome of schedule.outcomes) {
            if (outcome.kind === "dropped") expect(received.filter((frame) => frame.at <= outcome.at && frame.done > outcome.at)).toHaveLength(ring.descriptors);
          }
          expect(schedule.interrupts.length).toBeLessThanOrEqual(received.length);
        },
      ),
      { seed: 159, numRuns: 400 },
    );
  });
});
