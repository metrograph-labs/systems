import { describe, expect, it } from "vitest";
import type { Cell, KernelRecord, Run } from "../../harness/src/index.ts";
import { timingOf } from "./timing.ts";

const NETNS = 4026532583;
const LOCAL = "172.21.0.3:59222";
const T = 321_053_839_197_766;
const CELL: Cell = {
  name: "client idle, blackhole",
  target: { image: "redis:7.4", port: 6379, ready: "Ready to accept connections" },
  sysctls: {},
  probe: { mode: "idle", keepalive: true },
  fault: "blackhole",
  prediction: { detects: true, timer: "keepalive", errno: "ETIMEDOUT", from: "last-received", low: { value: 11, unit: "s" }, high: { value: 11.7, unit: "s" } },
  runs: 11,
  environments: 2,
};

const k = (ev: string, mono: number, more: Partial<KernelRecord> = {}): KernelRecord => ({ ev, mono, cookie: 7, netns: NETNS, src: LOCAL, dst: "172.21.0.2:6379", err: 0, ...more });
const timer = (jiffies: number | undefined, more: Partial<KernelRecord> = {}): KernelRecord =>
  k("timer", T + 1e9, { ...(jiffies === undefined ? {} : { behind: { value: jiffies, unit: "jiffy" } }), ...more });

const run = (timers: readonly KernelRecord[]): Run => ({
  environment: 0,
  index: 0,
  events: [
    { ev: "connected", t: T - 2_000_000, local: LOCAL },
    { ev: "sent", t: T - 1_500_000 },
    { ev: "ready", t: T, reply: "+PONG\r\n" },
  ],
  fault: { t0: T + 1e6, t1: T + 2e6 },
  kernel: [k("rx", T - 1_400_000), k("rx", T - 50_000, { seg: { seq: 1, len: { value: 7, unit: "B" } } }), ...timers],
  netns: NETNS,
  targetNetns: NETNS + 1,
  lost: 0,
});

describe("the firings of the timers of a cell", () => {
  it("sorts each firing by its jiffies behind the slot, over all the runs", () => {
    expect(timingOf(CELL, [run([timer(undefined), timer(0), timer(1)]), run([timer(2), timer(103)])])).toEqual({ firings: 5, onSlot: 2, oneBehind: 1, twoOrMore: 2, owned: 0, mostBehind: 103 });
  });

  it("counts a firing that found its socket held", () => {
    expect(timingOf(CELL, [run([timer(0, { owned: true }), timer(0, { owned: false })])])).toMatchObject({ firings: 2, owned: 1 });
  });

  it("leaves out the timers of each other socket and each other namespace", () => {
    expect(timingOf(CELL, [run([timer(9, { cookie: 8 }), timer(9, { netns: NETNS + 1 }), timer(0)])])).toMatchObject({ firings: 1, twoOrMore: 0, mostBehind: 0 });
  });

  it("gives zeros for a run with no socket", () => {
    expect(timingOf(CELL, [{ ...run([timer(3)]), events: [], kernel: [] }])).toEqual({ firings: 0, onSlot: 0, oneBehind: 0, twoOrMore: 0, owned: 0, mostBehind: 0 });
  });
});
