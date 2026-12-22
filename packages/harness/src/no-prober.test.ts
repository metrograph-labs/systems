// A load cell with no prober: the lines of its client give its measure, and a cell that reads the kernel cannot have it.
import { constant, schedule } from "@mark1russell7/rigor-chaos";
import { describe, expect, it } from "vitest";
import type { Cell, ProbeEvent, Run } from "./cell.ts";
import { environmentProblems } from "./cell.ts";
import { measure } from "./observe.ts";
import { judge } from "./run.ts";

const PLAN = { profile: constant(100, 1_000), options: { arrivals: "uniform" as const } };
const SCHEDULE = schedule(PLAN.profile, PLAN.options);

/** This function gives a load cell of one stream with no fault, with the fields. */
const cellWith = (fields: Partial<Cell> = {}): Cell => ({
  name: "L1",
  target: { image: "node", port: 8080, ready: "listening" },
  sysctls: {},
  client: "load",
  probe: { mode: "schedule", keepalive: false, streams: [{ key: "a", plan: PLAN, requests: ["GET / HTTP/1.1\r\nHost: t\r\n\r\n"] }] },
  fault: "none",
  prediction: { detects: null, window: { value: 10, unit: "s" }, why: "a measure" },
  runs: 1,
  environments: 1,
  ...fields,
});

const line = (ev: string, ms: number, fields: Record<string, unknown> = {}): ProbeEvent => ({ ev, t: 1e9 + ms * 1e6, ...fields });

/** This run has the lines of the client `load`, and no record of the kernel. Each reply comes 2 ms after its planned time. */
const RUN: Run = {
  environment: 0,
  index: 0,
  events: [
    line("connecting", -20),
    line("connected", -19, { local: "10.0.0.2:40000" }),
    line("sent", -18),
    line("ready", -17),
    line("scheduled", 0, { streams: 1, arrivals: SCHEDULE.times.length }),
    ...SCHEDULE.times.flatMap((planned, i) => [line("sent", planned, { k: "a", i }), line("replied", planned + 2, { k: "a", i, status: 200 })]),
    line("done", 1_010),
  ],
  fault: null,
  kernel: [],
  netns: 1,
  targetNetns: 2,
  lost: 0,
  streams: [{ key: "a", schedule: SCHEDULE }],
};

describe("a load cell with no prober", () => {
  it("gives the load of a run with no record of the kernel, and no read of the kernel", () => {
    const read = measure(cellWith({ prober: false }), RUN);
    expect(read.void).toBeNull();
    expect(read.load?.latency).toHaveLength(SCHEDULE.times.length);
    expect(Math.max(...(read.load?.latency ?? []))).toBeCloseTo(2);
    expect(read.rtt).toBeNull();
    expect(read).not.toHaveProperty("reordering");
    const { verdict } = judge(cellWith({ prober: false }), [RUN]);
    expect(verdict.decision).toBe("measured");
    expect(verdict).not.toHaveProperty("reordering");
  });

  it("keeps the void of a cell with a prober that saw nothing", () => {
    expect(measure(cellWith(), RUN).void).toBe("the prober saw nothing of this connection");
  });

  it("is void when the client never started its schedule", () => {
    const events = RUN.events.filter((event) => event.ev !== "scheduled");
    expect(measure(cellWith({ prober: false }), { ...RUN, events }).void).toBe("the client never started its schedule");
  });

  it("is a problem for each cell whose measure reads the kernel, before a lab opens", () => {
    const refused = (fields: Partial<Cell>) => environmentProblems(cellWith({ prober: false, ...fields }));
    const why = (read: string) => `L1: a cell with no prober cannot have ${read}: its measure reads the records of the kernel`;
    const silent = { detects: null, window: { value: 10, unit: "s" }, why: "a measure" } as const;
    expect(refused({})).toEqual([]);
    expect(refused({ prediction: { ...silent, load: { lag: { value: 50, unit: "ms" }, bands: [] } } })).toEqual([]);
    expect(refused({ probe: { mode: "idle", keepalive: true } })).toEqual([why("the probe mode idle")]);
    expect(refused({ fault: "rst" })).toEqual([why("the fault rst")]);
    expect(refused({ prediction: { detects: false, window: { value: 1, unit: "s" } } })).toEqual([why("a prediction of a detection")]);
    expect(refused({ prediction: { ...silent, from: "fault" } })).toEqual([why("a reference of a time (from)")]);
    expect(refused({ prediction: { ...silent, ends: "own-close" } })).toEqual([why("an end of the connection (ends)")]);
    expect(refused({ observer: "server" })).toEqual([why("an observer that is not the client")]);
    expect(refused({ topology: { name: "none", hops: [] } })).toEqual([why("a topology")]);
    expect(refused({ calibrates: "sentinels" })).toEqual([why("a calibration")]);
    // with a prober, none of them is a problem
    expect(environmentProblems(cellWith({ fault: "rst", observer: "server" }))).toEqual([]);
  });
});
