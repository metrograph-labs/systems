// The pulses of a cell: the checks before a lab opens, the orders for the signals, the void of a late one, and a whole cell on a lab of the test.
import { constant, schedule } from "@mark1russell7/rigor-chaos";
import { describe, expect, it } from "vitest";
import type { Cell, HopEvent, KernelRecord, ProbeEvent } from "./cell.ts";
import { environmentProblems } from "./cell.ts";
import type { Lab, OpenLab } from "./lab.ts";
import { type FaultPulse, PULSE_LATE, applyPulses, pulsesVoid } from "./pulses.ts";
import { runCell } from "./run.ts";

const PLAN = { profile: constant(100, 4_000), options: { arrivals: "uniform" as const } };
const TIMES = schedule(PLAN.profile, PLAN.options).times;
const PULSES: readonly FaultPulse[] = [
  { from: 1_000, to: 1_500, place: { hop: "service" } },
  { from: 2_500, to: 3_000, place: "target" },
];

/** This cell has a load of 4 s through a service, and one freeze of each of the two programs. One arrival in four is in a freeze. */
const cellWith = (fields: Partial<Cell> = {}): Cell => ({
  name: "P1",
  target: { image: "mongo", port: 27017, ready: "listening", program: "mongod" },
  sysctls: {},
  client: "load",
  probe: { mode: "schedule", keepalive: false, streams: [{ key: "a", plan: PLAN, requests: ["GET / HTTP/1.1\r\nHost: t\r\n\r\n"] }] },
  topology: { name: "one", hops: [{ name: "service", kind: "proxy", image: "node", port: 8080, command: [], environment: {}, files: {}, ready: "up", program: "node" }] },
  fault: "pulses",
  pulses: PULSES,
  prediction: {
    detects: null,
    window: { value: 10, unit: "s" },
    why: "a freeze delays each arrival to its end",
    load: { lag: { value: 5, unit: "ms" }, bands: [{ quantile: 0.95, low: { value: 350, unit: "ms" }, high: { value: 450, unit: "ms" } }], failures: 0.02 },
  },
  runs: 11,
  environments: 1,
  ...fields,
});

const START = 5e9;
const line = (ev: string, ms: number, fields: Record<string, unknown> = {}): ProbeEvent => ({ ev, t: START + ms * 1e6, ...fields });

/** This lab gives each reply 2 ms after its arrival, or at the end of a freeze that it got. It keeps the order for each signal. `late` delays each timed signal, in ms. */
const labOf = (late = 0) => {
  const orders: { readonly place: string; readonly name: string; readonly at: number | undefined }[] = [];
  const kernel: KernelRecord[] = [];
  const signal = async (place: string, name: string, at?: number) => {
    orders.push({ place, name, at });
    const t = (at ?? START - 1e9) + (at === undefined ? 0 : late * 1e6);
    return { t0: t, t1: t };
  };
  const frozen = (ms: number): number => {
    const t = START + ms * 1e6;
    const stop = orders.find((order) => order.name === "STOP" && order.at! <= t && orders.some((end) => end.name === "CONT" && end.place === order.place && end.at !== undefined && end.at > t));
    return stop === undefined ? ms : (orders.find((end) => end.name === "CONT" && end.place === stop.place && end.at !== undefined && end.at > t)!.at! - START) / 1e6;
  };
  const probe = () => {
    const events: ProbeEvent[] = [line("connecting", -20), line("connected", -19, { local: "10.0.0.2:40000" }), line("sent", -18), line("ready", -17)];
    return {
      events,
      go: async () => void events.push(line("scheduled", 0)),
      stop: async () => undefined,
      until: async (kinds: readonly string[]) => {
        if (kinds.includes("done")) {
          for (const [i, planned] of TIMES.entries()) events.push(line("sent", planned, { k: "a", i }), line("replied", frozen(planned) + 2, { k: "a", i, status: 200 }));
          events.push(line("done", 4_010));
        }
        return events.find((event) => kinds.includes(event.ev))!;
      },
    };
  };
  const lab = {
    configure: async () => ({}),
    targetSysctl: async () => ({}),
    warm: async () => undefined,
    sysctl: async () => ({}),
    manifest: async () => ({ hz: null }),
    namespaceSetup: async () => undefined,
    hostSysctl: async () => undefined,
    restoreHost: async () => [],
    forget: async () => undefined,
    close: async () => undefined,
    settle: async () => {
      kernel.push({ ev: "state", netns: 1, cookie: 9, src: "10.0.0.2:40000", mono: START } as unknown as KernelRecord);
      return 0;
    },
    probe: async () => probe(),
    signal: (name: string, at?: number) => signal("target", name, at),
    event: (event: HopEvent, _undo: boolean, at?: number) => signal(event.hop, "signal" in event ? event.signal : "", at),
    kernel,
    netns: { client: 1, target: 2 },
    middlebox: [],
    server: [],
    topology: null,
  } as unknown as Lab;
  return { lab, orders, open: (async () => lab) as OpenLab };
};

describe("the pulses of a cell", () => {
  it("has a problem for each bad list, before a lab opens", () => {
    const problems = (fields: Partial<Cell>) => environmentProblems(cellWith(fields));
    expect(problems({})).toEqual([]);
    expect(problems({ fault: "none" })).toEqual(["P1: it has pulses, but its fault is not pulses"]);
    expect(problems({ pulses: [] })).toEqual(["P1: its fault is pulses, but it has no pulse"]);
    expect(problems({ pulses: [PULSES[1]!, PULSES[0]!] })).toEqual(["P1: pulse 2 starts at 1000 ms, before 3000 ms"]);
    expect(problems({ pulses: [{ from: 200, to: 100, place: "target" }] })).toEqual(["P1: pulse 1 goes from 200 ms to 100 ms", "P1: pulse 1 starts at 200 ms, before 1000 ms"]);
    expect(problems({ pulses: [{ ...PULSES[0]!, place: { hop: "other" } }] })).toEqual(["P1: pulse 1: the hop other names no program to signal"]);
    expect(problems({ probe: { mode: "idle", keepalive: true } })).toEqual(["P1: its pulses need a client on a schedule and a measurement"]);
  });

  it("orders each stop and each start at its instant after the start of the schedule", async () => {
    const { lab, orders } = labOf();
    const stamps = await applyPulses(lab, PULSES, START);
    expect(orders).toEqual([
      { place: "service", name: "STOP", at: START + 1_000e6 },
      { place: "service", name: "CONT", at: START + 1_500e6 },
      { place: "target", name: "STOP", at: START + 2_500e6 },
      { place: "target", name: "CONT", at: START + 3_000e6 },
    ]);
    expect(stamps.map(({ stopped, continued }) => (continued.t0 - stopped.t0) / 1e6)).toEqual([500, 500]);
  });

  it("is void for a late signal and for a missing pulse", () => {
    const at = (ms: number) => ({ t0: START + ms * 1e6, t1: START + ms * 1e6 });
    const run = (late: number) => ({ events: [line("scheduled", 0)], pulses: PULSES.map(({ from, to }) => ({ stopped: at(from), continued: at(to + late) })) });
    expect(pulsesVoid(PULSES, run(PULSE_LATE))).toBeNull();
    expect(pulsesVoid(PULSES, run(PULSE_LATE + 1))).toBe("a signal of pulse 1 came 26.0 ms after its time: the run measured another plan");
    expect(pulsesVoid(PULSES, { ...run(0), pulses: run(0).pulses.slice(1) })).toBe("the run has 1 of 2 pulses");
    expect(pulsesVoid(PULSES, { events: [line("scheduled", 0)] })).toBe("the run has 0 of 2 pulses");
    expect(pulsesVoid(PULSES, { ...run(0), events: [] })).toBe("the client never started its schedule");
  });

  it("does a cell with its freezes, and leaves each program in operation", async () => {
    const { orders, open } = labOf();
    const result = await runCell(cellWith(), () => {}, { open });
    expect(result.measured.map((read) => read.void)).toEqual(Array.from({ length: 11 }, () => null));
    expect(result.runs[0]!.pulses).toHaveLength(2);
    // the sidecar of each place starts before the first pulse, and the last order of a run continues each program
    expect(orders.slice(0, 2)).toEqual([{ place: "service", name: "CONT", at: undefined }, { place: "target", name: "CONT", at: undefined }]);
    expect(orders.slice(-2)).toEqual([{ place: "service", name: "CONT", at: undefined }, { place: "target", name: "CONT", at: undefined }]);
    expect(result.verdict.decision).toBe("holds");
  }, 30_000);

  it("gives no verdict for a cell whose signals came late", async () => {
    const { open } = labOf(PULSE_LATE + 5);
    const result = await runCell(cellWith({ runs: 1 }), () => {}, { open });
    expect(result.measured[0]!.void).toContain("a signal of pulse 1 came 30.0 ms after its time");
    expect(result.verdict.decision).not.toBe("holds");
  }, 30_000);
});
