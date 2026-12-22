import { describe, expect, it } from "vitest";
import { ENVIRONMENTS } from "../../cells/src/environments.ts";
import { LEVELS as OPERATED, STAGE_0, STAGE_0_CELLS } from "../../cells/src/stage0.ts";
import type { Cell, KernelRecord, Run } from "../../harness/src/index.ts";
import { judge } from "../../harness/src/index.ts";
import { CAP, KEEPALIVE, LAB, LEVELS, RESET } from "../src/lib/stage0.ts";
import type { CellRecord, Summary } from "./judged.ts";
import type { Found } from "./records.ts";
import { stage0CopyOf } from "./stage0-copy.ts";

const NETNS = 4026532583;
const LOCAL = "172.21.0.3:59222";
const T = 321_053_839_197_766;
const PREFIX = "CAL stage 0, ";
const reset = (level: number): Cell => ({
  name: `${PREFIX}reset on the next send ×${level}`,
  target: { image: "redis:7.4@sha256:0123", port: 6379, ready: "Ready to accept connections" },
  sysctls: {},
  probe: { mode: "inflight", keepalive: false },
  fault: "rst",
  prediction: { detects: true, timer: "rx.rst", errno: "ECONNRESET", from: "request-sent", low: { value: 0, unit: "s" }, high: { value: 0.001, unit: "s" } },
  runs: 30,
  environments: 2,
});
const k = (ev: string, mono: number, more: Partial<KernelRecord> = {}): KernelRecord => ({ ev, mono, cookie: 7, netns: NETNS, src: LOCAL, dst: "172.21.0.2:6379", err: 0, ...more });

/** A run whose reset comes `after` microseconds after the send. */
const run = (index: number, after: number): Run => {
  const sent = T + 2e9;
  return {
    environment: index % 2,
    index,
    events: [
      { ev: "connected", t: T - 2_000_000, local: LOCAL },
      { ev: "sent", t: T - 1_500_000 },
      { ev: "ready", t: T, reply: "+PONG\r\n" },
      { ev: "sent", t: sent },
      { ev: "error", t: sent + (after + 200) * 1000, errno: "ECONNRESET" },
    ],
    fault: { t0: T + 1e9, t1: T + 1e9 + 3e6 },
    kernel: [
      k("rx", T - 1_400_000),
      k("rx", T - 50_000, { seg: { seq: 1, len: { value: 7, unit: "B" } } }),
      k("rst_rx", sent + (after - 12) * 1000),
      k("error", sent + after * 1000, { err: 104 }),
    ],
    netns: NETNS,
    targetNetns: NETNS + 1,
    lost: 0,
  };
};

const CELLS = [reset(1), reset(4)];
const foundOf = (cells: readonly Cell[]): Map<string, Found<CellRecord, Summary>> =>
  new Map(
    cells.map((cell) => {
      const runs = Array.from({ length: 30 }, (_, index) => run(index, 100 + index));
      const { verdict } = judge(cell, runs);
      const record: CellRecord = { cell, manifests: [], runs, at: { started: "2027-01-06T12:00:00Z", ended: "2027-01-06T12:10:00Z" } };
      const summary: Summary = { name: cell.name, decision: verdict.decision, counted: verdict.counted, voided: verdict.voided, median: verdict.median, warmups: [] };
      return [cell.name, { record, summary, first: null }];
    }),
  );
const RUNNER = { kernel: "7.0.0", hz: 1000 };

describe("the page of stage 0 and its cells", () => {
  it("have the same levels and the same names", () => {
    expect(LEVELS).toEqual(OPERATED);
    const names = [RESET, KEEPALIVE].flatMap((reference) => LEVELS.map((level) => `${reference} ×${level}`));
    expect(STAGE_0_CELLS.map((each) => each.name.slice(STAGE_0.length))).toEqual(names);
    expect(LAB.cells.map((each) => each.name).sort()).toEqual([...names].sort());
  });

  it("have the cap of the calibrated images", () => {
    expect(Math.max(...Object.values(ENVIRONMENTS).map((each) => each.cap))).toBe(CAP);
  });
});

describe("the copy of stage 0", () => {
  const copy = stage0CopyOf(foundOf(CELLS), CELLS, PREFIX, RUNNER);

  it("names the day, the kernel, the target and the runs, with no image digest", () => {
    expect(copy).toMatchObject({ ranAt: "2027-01-06", units: "s", noise: 0.004, runs: 30, kernel: "7.0.0", hz: 1000, target: "redis:7.4" });
    expect(copy.cells.map((cell) => cell.name)).toEqual(["reset on the next send ×1", "reset on the next send ×4"]);
  });

  it("gives each run its time in seconds and its environment, and the verdict of the harness", () => {
    const [cell] = copy.cells;
    expect(cell).toMatchObject({ prediction: { low: 0, high: 0.001 }, verdict: { decision: "holds", counted: 30, voided: 0 } });
    expect(cell?.runs).toHaveLength(30);
    expect(cell?.runs[1]).toEqual({ environment: 1, outcome: "ECONNRESET", elapsed: 0.000101, void: null });
  });

  it("holds no address and no namespace of a run", () => {
    const text = JSON.stringify(copy);
    for (const secret of [LOCAL, "172.21.0.2", String(NETNS)]) expect(text).not.toContain(secret);
  });

  it("stops when a level has no record, because δ_abs needs each level", () => {
    expect(() => stage0CopyOf(foundOf([reset(1)]), CELLS, PREFIX, RUNNER)).toThrow("no record of CAL stage 0, reset on the next send ×4");
  });

  it("stops when the prediction of a record is not the prediction of the catalog", () => {
    const wider = CELLS.map((cell) => ({ ...cell, prediction: { ...cell.prediction, high: { value: 0.002, unit: "s" } } as Cell["prediction"] }));
    expect(() => stage0CopyOf(foundOf(CELLS), wider, PREFIX, RUNNER)).toThrow("the prediction of the record is not the prediction of the catalog");
  });
});
