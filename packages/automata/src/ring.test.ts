import { describe, expect, it } from "vitest";
import type { EgressPacket } from "./egress.ts";
import { DQL_MAX_LIMIT, dqlCompleted, dqlFree, dqlQueued, dqlStart, ethernetWireTime, ringSchedule, type DqlState, type NicQueue, type RingOutcome, type RingSchedule } from "./ring.ts";

const US = 1000;
const MS = 1_000_000;
// 1 Gbit/s in bytes per second
const GBIT = 125_000_000;
// one full frame of a 1500-byte MTU, and its time on the wire at 1 Gbit/s
const FRAME = 1514;
const WIRE = 12_304;

const burst = (count: number, at = 0, length = FRAME): EgressPacket[] => Array.from({ length: count }, () => ({ at, length }));
const sent = (outcomes: readonly RingOutcome[]) => outcomes.flatMap((outcome) => (outcome.kind === "sent" ? [outcome] : []));
const NIC: NicQueue = { limit: 1000, rate: GBIT };

/** This function gives the most frames that the ring holds at one time. */
const mostInRing = (schedule: RingSchedule): number => {
  const frames = sent(schedule.outcomes);
  return Math.max(0, ...frames.map((frame) => frames.filter((other) => other.at <= frame.at && other.freed > frame.at).length));
};

describe("the byte queue limits", () => {
  const settings = { hold: 1000 };
  const queue = (state: DqlState, frames: number): DqlState => burst(frames).reduce((next) => dqlQueued(next, FRAME), state);

  it("starts at a limit of 0, and it takes one frame", () => {
    const start = dqlStart(settings);
    expect(dqlFree(start)).toBe(0);
    expect(dqlFree(queue(start, 1))).toBe(-FRAME);
  });

  it("grows by the bytes of the interval when the card has no more work", () => {
    const next = dqlCompleted(queue(dqlStart(settings), 1), FRAME, settings, 0);
    expect(next.limit).toBe(FRAME);
    // a limit of one frame lets two frames go: the second one goes above the limit
    expect(dqlFree(queue(next, 1))).toBe(0);
    expect(dqlFree(queue(next, 2))).toBe(-FRAME);
  });

  it("grows by the bytes above the limit when each frame of the last interval is done", () => {
    let state = dqlCompleted(queue(dqlStart(settings), 1), FRAME, settings, 0);
    state = dqlCompleted(queue(state, 2), FRAME, settings, 0);
    expect([state.limit, state.beforeOver]).toEqual([FRAME, FRAME]);
    state = dqlCompleted(queue(state, 1), FRAME, settings, 0);
    expect([state.limit, state.beforeOver]).toEqual([2 * FRAME, 0]);
  });

  it("falls by the least slack after the hold time, and not before it", () => {
    // a queue with a limit of 100,000 bytes and 90,000 bytes in flight, which completes 20,000 bytes each time
    const full: DqlState = { ...dqlStart(settings), limit: 100_000, adjusted: 100_000, queued: 90_000, last: 1000, beforeQueued: 90_000 };
    const early = dqlCompleted(full, 20_000, settings, 1000);
    expect([early.limit, early.slack]).toEqual([100_000, 60_000]);
    const late = dqlCompleted(full, 20_000, settings, 1001);
    expect([late.limit, late.slack, late.slackSince]).toEqual([40_000, null, 1001]);
    // the least slack counts: a completion of 45,000 bytes has a slack of 10,000
    const less = dqlCompleted({ ...full, slack: 60_000 }, 45_000, settings, 1001);
    expect(less.limit).toBe(90_000);
  });

  it("keeps the part of the last hand-over that was not above the limit", () => {
    // lines 156-159: the slack of the last object, 9,000 less 1,000 above the limit
    const state: DqlState = { ...dqlStart(settings), limit: 20_000, adjusted: 20_000, queued: 21_000, last: 9000, beforeQueued: 21_000, beforeOver: 1000, beforeLast: 9000 };
    expect(dqlCompleted(state, 15_000, settings, 0).slack).toBe(8000);
  });

  it("keeps the limit between its bounds", () => {
    const max = { hold: 1000, max: 1000 };
    expect(dqlCompleted(queue(dqlStart(max), 1), FRAME, max, 0).limit).toBe(1000);
    const min = { hold: 1000, min: 5000 };
    expect(dqlStart(min).limit).toBe(5000);
    expect(DQL_MAX_LIMIT).toBe(Math.floor((2 ** 32 - 1) / 2) - Math.floor((2 ** 32 - 1) / 16));
  });

  it("does not change with no bytes, and refuses more bytes than the card has", () => {
    const state = queue(dqlStart(settings), 1);
    expect(dqlCompleted(state, 0, settings, 5)).toBe(state);
    expect(() => dqlCompleted(state, FRAME + 1, settings, 0)).toThrow("more than the bytes in flight");
  });
});

describe("the wire", () => {
  it("adds the checksum, the preamble and the gap", () => {
    expect(ethernetWireTime(FRAME, GBIT)).toBe(WIRE);
    // the least frame: 84 bytes on the wire, 1,488,095 frames each second at 1 Gbit/s
    expect(ethernetWireTime(42, GBIT)).toBe(672);
    expect(ethernetWireTime(60, GBIT)).toBe(672);
    expect(ethernetWireTime(61, GBIT)).toBe(680);
  });

  it("rounds up, and the rounding of a train does not add up", () => {
    const rate = 10 * GBIT;
    expect(ethernetWireTime(FRAME, rate)).toBe(1231);
    const { outcomes } = ringSchedule(burst(10), { limit: 1000, rate, bql: null });
    expect(sent(outcomes).map((frame) => frame.ends)).toEqual([1231, 2461, 3692, 4922, 6152, 7383, 8613, 9844, 11_074, 12_304]);
  });
});

describe("the ring of a network card", () => {
  it("sends one frame at a time on the wire, in order", () => {
    for (const bql of [null, {}]) {
      const { outcomes } = ringSchedule(burst(40), { ...NIC, bql });
      expect(sent(outcomes).map((frame) => frame.ends)).toEqual(Array.from({ length: 40 }, (_, index) => (index + 1) * WIRE));
    }
  });

  it("keeps the queue in the pfifo with the byte queue limits, and hides it in the ring with none", () => {
    const on = ringSchedule(burst(40), NIC);
    const off = ringSchedule(burst(40), { ...NIC, bql: null });
    // with no limits each frame enters the ring at once, and no frame waits in the pfifo
    expect(sent(off.outcomes).every((frame) => frame.at === 0 && frame.ahead === 0)).toBe(true);
    expect(mostInRing(off)).toBe(40);
    expect(off.completions.every((completion) => completion.limit === null)).toBe(true);
    // the first frame goes alone, thus frame 40 finds 38 frames ahead of it
    expect(sent(on.outcomes)[39]!.ahead).toBe(38);
    expect(sent(on.outcomes).slice(0, 4).map((frame) => frame.at)).toEqual([0, WIRE, WIRE, 2 * WIRE]);
    expect(on.completions.slice(0, 3).map((completion) => completion.limit)).toEqual([FRAME, FRAME, 2 * FRAME]);
    expect(mostInRing(on)).toBeLessThan(5);
  });

  it("drops at a small pfifo only with the byte queue limits", () => {
    const words = (bql: { readonly max?: number } | null) => ringSchedule(burst(40), { ...NIC, limit: 10, bql }).outcomes.map((outcome) => outcome.kind);
    expect(words({}).filter((kind) => kind === "dropped")).toHaveLength(29);
    expect(words({}).slice(0, 12)).toEqual([...Array.from({ length: 11 }, () => "sent"), "dropped"]);
    expect(words(null)).not.toContain("dropped");
  });

  it("stops the queue below 21 free descriptors", () => {
    const inRing = (nic: Partial<NicQueue>): number => sent(ringSchedule(burst(600), { ...NIC, bql: null, ...nic }).outcomes).filter((frame) => frame.at === 0).length;
    // 256 - 1 - 2 x 118 = 19 free, and 117 frames leave 21 free
    expect(inRing({})).toBe(118);
    expect(inRing({ descriptorsPerFrame: 1 })).toBe(235);
    expect(inRing({ descriptors: 64 })).toBe(22);
  });

  it("wakes the queue at 42 free descriptors", () => {
    const { outcomes } = ringSchedule(burst(200), { ...NIC, bql: null });
    const frames = sent(outcomes);
    // 118 frames leave 19 free. After 12 of them are done, 43 are free: the queue wakes and takes 12 frames
    expect(frames[117]!.at).toBe(0);
    expect(frames.slice(118, 130).map((frame) => frame.at)).toEqual(Array.from({ length: 12 }, () => 12 * WIRE));
    expect(frames[130]!.at).toBe(24 * WIRE);
  });

  it("frees the frames at the interrupts, and the byte limit grows to cover the interval", () => {
    const interval = 162 * US;
    const { outcomes, completions } = ringSchedule(burst(400), { ...NIC, interval });
    completions.slice(1).forEach((completion, index) => expect(completion.at - completions[index]!.at).toBeGreaterThanOrEqual(interval));
    const frames = sent(outcomes);
    expect(frames.every((frame) => frame.freed >= frame.ends)).toBe(true);
    // the first frames leave the wire idle, because the limit is still small. The last frames do not
    const idle = (from: number, to: number): number => frames.slice(from, to).filter((frame, index) => frame.starts > frames[from + index - 1]!.ends).length;
    expect(idle(1, 40)).toBeGreaterThan(0);
    expect(idle(300, 400)).toBe(0);
    // 162 us of the wire is 13.2 frames, thus the limit is not below 13 frames at the end of the growth
    expect(Math.max(...completions.map((completion) => completion.limit!))).toBeGreaterThanOrEqual(13 * FRAME);
  });

  it("frees up to 128 frames in one poll", () => {
    const { completions } = ringSchedule(burst(300), { ...NIC, bql: null, descriptors: 4096, interval: 5 * MS });
    expect(completions.map((completion) => [completion.at, completion.frames])).toEqual([
      [WIRE, 1],
      [WIRE + 5 * MS, 128],
      [WIRE + 5 * MS, 128],
      [WIRE + 5 * MS, 43],
    ]);
  });

  it("lets the limit fall after the hold time, when the card has too much work", () => {
    // jumbo frames make the limit grow, and then small frames keep a slow link busy for more than 1 s
    const { completions } = ringSchedule([...burst(5, 0, 9014), ...burst(400, 0, 60)], { ...NIC, rate: 12_500 });
    const limits = completions.map((completion) => completion.limit!);
    const most = Math.max(...limits);
    expect(most).toBeGreaterThan(9000);
    expect(limits.at(-1)).toBeLessThan(500);
  });

  it("keeps the order, and it loses no frame, for each mix of the settings", () => {
    const train = Array.from({ length: 150 }, (_, index) => ({ at: Math.floor(index / 7) * 40 * US, length: 60 + ((index * 977) % 1455) }));
    for (const limit of [0, 1, 8, 1000])
      for (const interval of [0, 50 * US, 162 * US])
        for (const descriptors of [64, 256])
          for (const bql of [null, {}, { min: 3000 }, { max: 3000 }]) {
            const { outcomes, completions } = ringSchedule(train, { limit, rate: GBIT, interval, descriptors, bql });
            const frames = sent(outcomes);
            const dropped = outcomes.filter((outcome) => outcome.kind === "dropped");
            expect(frames.length + dropped.length).toBe(train.length);
            expect(completions.reduce((sum, completion) => sum + completion.frames, 0)).toBe(frames.length);
            expect(dropped.every((outcome) => outcome.ahead === limit)).toBe(true);
            outcomes.forEach((outcome, index) => {
              if (outcome.kind !== "sent") return;
              expect(outcome.at).toBeGreaterThanOrEqual(train[index]!.at);
              expect(outcome.starts).toBeGreaterThanOrEqual(outcome.at);
              expect(outcome.freed).toBeGreaterThanOrEqual(outcome.ends);
            });
            frames.slice(1).forEach((frame, index) => expect(frame.starts).toBeGreaterThanOrEqual(frames[index]!.ends));
          }
  });

  it("refuses settings that no ring has", () => {
    expect(() => ringSchedule([], { ...NIC, descriptors: 32 })).toThrow("the ring has no size");
    expect(() => ringSchedule([], { ...NIC, descriptorsPerFrame: 19 })).toThrow("a frame does not take");
    expect(() => ringSchedule([], { ...NIC, rate: 0 })).toThrow("the rate is 0");
    expect(() => ringSchedule([{ at: 5, length: 60 }, { at: 4, length: 60 }], NIC)).toThrow("goes back in time");
    expect(ringSchedule([], NIC)).toEqual({ outcomes: [], completions: [] });
  });
});
