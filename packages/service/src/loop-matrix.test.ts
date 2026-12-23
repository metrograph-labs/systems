// The matrix of a schedule (SYS-177): each `from`, `overlap`, length of a round and `missed`, on the test clock with a block of the
// process. A plain simulation, which knows nothing of the kernel, gives the exact starts and skips. The laws of the gate, the queue
// and the calendar follow.

import { replay } from "@mark1russell7/automata/replay";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { FakeClock } from "./fakes.ts";
import type { Rig, RigOptions } from "./loop-rig.ts";
import { base, fail, ms, pass, rig } from "./loop-rig.ts";
import type { Calendar, Schedule } from "./loop.ts";
import { LOOP_MACHINE, scheduleProblems } from "./loop.ts";

const PERIOD = 100;
/** The process does nothing from the first time to the second one: the ticks of 600 and 700 come late. */
const BLOCK = { from: 525, to: 755 };
const END = 1950;

interface Setting {
  readonly from: Schedule["from"];
  readonly overlap: Schedule["overlap"];
  readonly missed: "one" | "all" | "none";
  readonly duration: number;
}

interface Seen {
  /** The planned time and the real time of each round. */
  readonly starts: Array<readonly [planned: number, start: number]>;
  readonly skipped: number;
  readonly blocked: number;
}

/** The time at which the process acts on an event of a time. */
const acts = (time: number): number => (time >= BLOCK.from && time < BLOCK.to ? BLOCK.to : time);

/** The simulation: it goes over the planned starts and the ends of the rounds, in the sequence of their times. */
const simulate = ({ from, overlap, missed, duration }: Setting): Seen => {
  const starts: Array<readonly [number, number]> = [];
  if (from === "end") {
    for (let at = 0; at <= END; at = acts(acts(at + duration) + PERIOD)) starts.push([starts.length === 0 ? 0 : at === BLOCK.to ? Number.NaN : at, at]);
    return { starts, skipped: 0, blocked: 0 };
  }
  let skipped = 0;
  let blocked = 0;
  let ends: number[] = [];
  const waiting: number[] = [];
  const start = (planned: number, now: number): void => {
    starts.push([planned, now]);
    ends.push(now + duration);
  };
  const settle = (until: number): void => {
    for (;;) {
      ends.sort((a, b) => a - b);
      if (ends.length === 0 || ends[0]! > until) return;
      const now = acts(ends.shift()!);
      if (ends.length === 0 && waiting.length > 0) start(waiting.shift()!, now);
    }
  };
  for (let tick = 0; tick <= END; ) {
    const now = acts(tick);
    settle(tick);
    // the planned starts that the late process finds together with this one
    const late: number[] = [];
    let next = tick + PERIOD;
    for (; next <= now; next += PERIOD) late.push(next);
    const group = missed === "none" && late.length > 0 ? [] : missed === "all" ? [tick, ...late] : [tick];
    skipped += 1 + late.length - group.length;
    for (const planned of group) {
      if (overlap === "allow" || (ends.length === 0 && waiting.length === 0)) start(planned, now);
      // the starts that a late process missed wait with all, for each overlap
      else if (missed === "all" && late.length > 0) waiting.push(planned);
      else if (overlap === "queue" && waiting.length === 0) waiting.push(planned);
      else if (overlap === "fail") blocked += 1;
      else skipped += 1;
    }
    tick = next;
  }
  settle(END);
  return { starts: starts.filter(([, at]) => at <= END), skipped, blocked };
};

/** This function operates a rig to the end, with the block in the middle. */
const operate = async (r: Rig): Promise<void> => {
  r.handle.start();
  await r.fake.advance(BLOCK.from);
  r.fake.block(BLOCK.to - BLOCK.from);
  await r.fake.advance(0);
  await r.fake.advance(END - BLOCK.to);
};

const seenBy = (r: Rig): Seen => ({
  starts: r.records.flatMap((record) => (record.kind === "start" ? [[record.planned, record.start] as const] : [])),
  skipped: r.records.reduce((sum, record) => sum + (record.kind === "skip" ? record.count : 0), 0),
  blocked: r.ends().filter((end) => end.blocked).length,
});

const SETTINGS: Setting[] = (["start", "end"] as const).flatMap((from) =>
  (["skip", "queue", "allow", "fail"] as const).flatMap((overlap) => (["one", "all", "none"] as const).flatMap((missed) => [15, 130, 245].map((duration) => ({ from, overlap, missed, duration })))),
);

describe("the matrix of a schedule (SYS-177)", () => {
  it.each(SETTINGS)("from $from, overlap $overlap, missed $missed, rounds of $duration ms", async (setting) => {
    const r = rig(base({ from: setting.from, overlap: setting.overlap, missed: setting.missed }), () => pass(setting.duration));
    await operate(r);
    const seen = seenBy(r);
    const model = simulate(setting);
    // from end, a planned start after the block is the time of the timer, and the simulation does not give it
    const starts = seen.starts.map(([planned, start], index) => [Number.isNaN(model.starts[index]?.[0]) ? Number.NaN : planned, start]);
    expect({ ...seen, starts }).toEqual(model);
    expect(replay(LOOP_MACHINE, r.transitions)).toEqual([]);
    await r.handle.stop();
  });
});

/** A calendar of fixed instants on a wall clock that starts at `origin` and can step. */
const calendarOf = (origin: number, instants: readonly number[]) => {
  const wall = { offset: origin };
  const calendar = (clock: FakeClock): Calendar => ({ wall: () => clock.now() + wall.offset, next: (instant) => instants.find((each) => each > instant) });
  return { wall, calendar };
};

const DATED = base({ overlap: "skip" });

describe("a calendar in place of the period (SYS-177)", () => {
  it("starts a round at each instant, and none after the last one", async () => {
    const { calendar } = calendarOf(1_000_000, [999_000, 1_000_250, 1_000_300, 1_090_000]);
    const r = rig(DATED, () => pass(), { calendar });
    r.handle.start();
    await r.fake.advance(1_000_000);
    expect(r.starts()).toEqual([250, 300, 90_000]);
    // no timer stays after the last instant
    expect(r.timers.filter((timer) => timer.live)).toEqual([]);
  });

  it("follows a step of the wall clock in a minute at most, and it starts no instant two times", async () => {
    const { wall, calendar } = calendarOf(0, [600_000, 1_200_000]);
    const r = rig(DATED, () => pass(), { calendar });
    r.handle.start();
    await r.fake.advance(100_000);
    // the wall clock goes 5 minutes forward, thus 600,000 on the wall is 300,000 on the clock
    wall.offset += 300_000;
    await r.fake.advance(250_000);
    expect(r.starts()).toEqual([300_000]);
    // it goes back: the instant of 600,000 comes again on the wall, and its round does not
    wall.offset -= 300_000;
    await r.fake.advance(2_000_000);
    expect(r.starts()).toEqual([300_000, 1_200_000]);
  });

  it("counts the instants that a late loop missed, by the setting missed", async () => {
    const instants = [100, 200, 300, 400, 1000];
    const run = async (missed: "one" | "all" | "none") => {
      const r = rig(base({ overlap: "skip", missed }), () => pass(), { calendar: calendarOf(0, instants).calendar });
      r.handle.start();
      await r.fake.advance(50);
      r.fake.block(400);
      await r.fake.advance(1000);
      return { starts: r.records.flatMap((record) => (record.kind === "start" ? [[record.planned, record.start]] : [])), skipped: seenBy(r).skipped };
    };
    expect(await run("one")).toEqual({ starts: [[100, 450], [1000, 1000]], skipped: 3 });
    expect(await run("all")).toEqual({ starts: [[100, 450], [200, 460], [300, 470], [400, 480], [1000, 1000]], skipped: 0 });
    expect(await run("none")).toEqual({ starts: [[1000, 1000]], skipped: 4 });
  });

  it("refuses a period, a jitter and the from end", () => {
    const calendar: Calendar = { wall: () => 0, next: () => undefined };
    expect(scheduleProblems({ ...DATED, from: "end", jitter: 0.1, calendar })).toEqual([
      "a calendar gives planned starts: use it with from start",
      "a calendar takes the place of the period: give a period without a bound",
      "a jitter is a fraction of the period, and a calendar has no period: give the jitter 0",
    ]);
    expect(scheduleProblems(base({ overlap: "wait" as never, missed: "two" as never }))).toHaveLength(2);
  });
});

describe("the gate of a loop (SYS-177)", () => {
  const closedFrom = (from: number, to: number): NonNullable<RigOptions["gate"]> => (now) => (now >= from && now < to ? "not admitted" : null);

  it("starts no round while the gate is closed, keeps the grid, and records each round with the cause", async () => {
    const r = rig(base({ overlap: "skip" }), () => pass(), { gate: closedFrom(150, 420) });
    r.handle.start();
    await r.fake.advance(610);
    expect(r.starts()).toEqual([0, 100, 500, 600]);
    expect(r.records.filter((record) => record.kind === "skip")).toEqual([200, 300, 400].map((at) => ({ kind: "skip", loop: "l", lane: 0, planned: at, at, count: 1, because: "not admitted" })));
  });

  it("drops the starts that wait when the gate closes, with their count", async () => {
    const r = rig(base({ overlap: "queue" }), () => pass(150), { gate: closedFrom(110, 220) });
    r.handle.start();
    await r.fake.advance(320);
    expect(r.starts()).toEqual([0, 300]);
    expect(r.records.flatMap((record) => (record.kind === "skip" ? [[record.planned, record.at, record.because]] : []))).toEqual([[100, 150, "not admitted"], [200, 200, "not admitted"]]);
  });

  it("from end, asks again after the period, and a period of zero is not a busy loop", async () => {
    const r = rig(base({ from: "end", period: ms(0) }), () => pass(40), { gate: closedFrom(30, 1000) });
    r.handle.start();
    await r.fake.advance(1045);
    const skips = r.records.filter((record) => record.kind === "skip").length;
    expect(skips).toBe(10);
    expect(r.starts()).toEqual([0, 1040]);
  });
});

describe("the queue and the other settings (SYS-177)", () => {
  it("keeps the start that waits through a backoff and a window of the budget", async () => {
    const held = rig(base({ overlap: "queue", backoff: { base: 30, factor: 1 } }), (round) => (round === 1 ? fail(150) : pass()));
    held.handle.start();
    await held.fake.advance(320);
    // the round of 100 waits for the end at 150 and for the backoff of 30, and the grid goes on from the backoff
    expect(held.records.flatMap((record) => (record.kind === "start" ? [[record.planned, record.start]] : []))[1]).toEqual([100, 180]);
    const bound = rig(base({ overlap: "queue", budget: { rounds: 1, per: ms(250) } }), () => pass(150));
    bound.handle.start();
    await bound.fake.advance(260);
    expect(bound.records.flatMap((record) => (record.kind === "start" ? [[record.planned, record.start]] : []))).toEqual([[0, 0], [100, 250]]);
  });

  it("holds each law with random settings: one round in a lane, each planned start counted one time, and the replay of the machine", async () => {
    const settings = fc.record({
      period: fc.integer({ min: 20, max: 120 }),
      overlap: fc.constantFrom("skip", "queue", "fail", "allow"),
      missed: fc.constantFrom("one", "all", "none"),
      durations: fc.array(fc.integer({ min: 1, max: 300 }), { minLength: 1, maxLength: 6 }),
      block: fc.record({ at: fc.integer({ min: 1, max: 400 }), length: fc.integer({ min: 0, max: 500 }) }),
      shut: fc.record({ at: fc.integer({ min: 0, max: 900 }), length: fc.integer({ min: 0, max: 300 }) }),
    });
    await fc.assert(
      fc.asyncProperty(settings, async ({ period, overlap, missed, durations, block, shut }) => {
        const r = rig(base({ period: ms(period), overlap: overlap as Schedule["overlap"], missed: missed as Setting["missed"] }), (round) => pass(durations[(round - 1) % durations.length]!), {
          gate: (now) => (now >= shut.at && now < shut.at + shut.length ? "shut" : null),
        });
        r.handle.start();
        await r.fake.advance(block.at);
        r.fake.block(block.length);
        await r.fake.advance(1000);
        const now = r.fake.now();
        const { starts, skipped, blocked } = seenBy(r);
        // each planned start of the grid is a round, a skip, a round that failed at once, or it waits: none is lost and none is double
        const planned = starts.map(([at]) => at);
        expect(new Set(planned).size).toBe(planned.length);
        for (const at of planned) expect(at % period).toBe(0);
        const due = Math.floor(now / period) + 1;
        const counted = starts.length + skipped + blocked;
        const waits = due - counted;
        expect(waits).toBeGreaterThanOrEqual(0);
        expect(waits).toBeLessThanOrEqual(missed === "all" ? 100 : overlap === "queue" ? 1 : 0);
        for (const [, at] of starts) expect(at < shut.at || at >= shut.at + shut.length).toBe(true);
        if (overlap !== "allow") for (const [index, call] of r.calls.entries()) if (index > 0) expect(call.at).toBeGreaterThanOrEqual(r.calls[index - 1]!.settledAt!);
        expect(replay(LOOP_MACHINE, r.transitions)).toEqual([]);
        await r.handle.stop().catch(() => undefined);
      }),
      { numRuns: 150 },
    );
  });
});
