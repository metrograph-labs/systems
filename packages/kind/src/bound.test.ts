import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Quantity } from "@mark1russell7/quantity";
import { valueIn } from "@mark1russell7/quantity";
import type { FakeClock } from "@mark1russell7/service/testing";
import { fakeClock } from "@mark1russell7/service/testing";
import { describe, expect, it } from "vitest";
import type { BoundedCell, PhaseRecord, PhaseWatch } from "./bound.ts";
import { BOUND_FACTOR, boundCell, endsWithin, skippedRun, stopRun, stopWhy, writePhase } from "./bound.ts";
import type { CellStop } from "./cell.ts";
import { cellOf } from "./cells.fixture.ts";
import { cellBound, estimatedTime } from "./run.ts";
import { judgeKind } from "./verdict.ts";

const s = (value: number): Quantity => ({ value, unit: "s" });

/** This function waits `ms` on the fake clock, as a wait of the lab does: the abort of the signal ends it. */
const pause = (clock: FakeClock, watch: PhaseWatch, ms: number): Promise<void> =>
  new Promise((resolve, reject) => {
    const cancel = clock.after(ms, resolve);
    watch.signal.addEventListener(
      "abort",
      () => {
        cancel();
        reject(watch.signal.reason);
      },
      { once: true },
    );
  });

/** This function lets each promise that is ready continue. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** This function gives the work of a cell with three phases: a warm-up, the baseline of run 0, then run 0, which waits `last` ms. */
const cellWork =
  (clock: FakeClock, last: number, seen: { watch: PhaseWatch | null }) =>
  async (watch: PhaseWatch): Promise<string> => {
    seen.watch = watch;
    watch.enter("warm-up");
    await pause(clock, watch, 1000);
    watch.enter("baseline", 0);
    await pause(clock, watch, 1000);
    watch.enter("run", 0);
    await pause(clock, watch, last);
    return "done";
  };

describe("the bound of a kind cell", () => {
  it("gives the value of a cell that ends within its bound, and records each phase", async () => {
    const clock = fakeClock();
    const records: PhaseRecord[] = [];
    const seen = { watch: null as PhaseWatch | null };
    const outcome = boundCell(cellWork(clock, 1000, seen), { bound: s(10), clock, record: (record) => records.push(record) });
    await clock.advance(3000);
    expect(await outcome).toEqual({ ok: true, value: "done" });
    expect(records.map((record) => [record.event, record.phase, record.run, record.after.value])).toEqual([
      ["start", "setup", undefined, 0],
      ["start", "warm-up", undefined, 0],
      ["start", "baseline", 0, 1000],
      ["start", "run", 0, 2000],
      ["ended", "run", 0, 3000],
    ]);
    expect(records.every((record) => record.bound.value === 10 && record.bound.unit === "s")).toBe(true);
    // the end of the work stops the timer of the bound
    expect(clock.pending).toBe(0);
  });

  it("records a phase one time: a second enter of the same phase and run records nothing", async () => {
    const clock = fakeClock();
    const records: PhaseRecord[] = [];
    await boundCell(
      async (watch) => {
        watch.enter("baseline", 0);
        watch.enter("baseline", 0);
        watch.enter("run", 0);
        watch.enter("run", 1);
        expect(watch.phase).toBe("run");
      },
      { bound: s(10), clock, record: (record) => records.push(record) },
    );
    expect(records.map((record) => `${record.phase} ${record.run ?? "-"}`)).toEqual(["setup -", "baseline 0", "run 0", "run 1", "run 1"]);
    expect(records.map((record) => record.event)).toEqual(["start", "start", "start", "start", "ended"]);
  });

  it("stops a cell at its bound, and names the phase and the run of the stop", async () => {
    const clock = fakeClock();
    const records: PhaseRecord[] = [];
    const seen = { watch: null as PhaseWatch | null };
    const state: { outcome: BoundedCell<string> | null } = { outcome: null };
    // the outcome comes through then: a bound with no time limit leaves it null, and the test fails at once
    void boundCell(cellWork(clock, 60_000, seen), { bound: s(30), clock, record: (record) => records.push(record) }).then((outcome) => {
      state.outcome = outcome;
    });
    await clock.advance(30_000);
    await settle();
    const stop: CellStop = { phase: "run", run: 0, after: { value: 30_000, unit: "ms" }, bound: s(30) };
    expect(state.outcome).toMatchObject({ ok: false, stop });
    expect(records.at(-1)).toEqual({ event: "stopped", ...stop });
    // the stop aborts the signal of the work, and the work can start no phase after it
    expect(seen.watch?.signal.aborted).toBe(true);
    expect(() => seen.watch?.enter("run", 1)).toThrow(/did not end within 30000 ms/);
    expect(seen.watch?.phase).toBe("run");
    expect(records.at(-1)?.event).toBe("stopped");
  });

  it("names the phase setup when the work stops before its first phase", async () => {
    const clock = fakeClock();
    const state: { outcome: BoundedCell<void> | null } = { outcome: null };
    void boundCell((watch) => pause(clock, watch, 60_000), { bound: s(5), clock }).then((outcome) => {
      state.outcome = outcome;
    });
    await clock.advance(5000);
    await settle();
    expect(state.outcome).toMatchObject({ ok: false, stop: { phase: "setup", after: { value: 5000, unit: "ms" } } });
    expect(state.outcome?.ok === false && state.outcome.stop.run).toBeUndefined();
  });

  it("gives a promise that settles when a work with no signal ends after the stop", async () => {
    const clock = fakeClock();
    const state: { outcome: BoundedCell<number> | null; ended: boolean } = { outcome: null, ended: false };
    // this work waits with no signal, as a command with its own time limit does
    const deaf = (): Promise<number> => new Promise((resolve) => clock.after(60_000, () => resolve(1)));
    void boundCell(deaf, { bound: s(10), clock }).then((outcome) => {
      state.outcome = outcome;
      if (!outcome.ok) void outcome.ended.then(() => (state.ended = true));
    });
    await clock.advance(10_000);
    await settle();
    expect(state.outcome?.ok).toBe(false);
    expect(state.ended).toBe(false);
    await clock.advance(50_000);
    await settle();
    expect(state.ended).toBe(true);
  });

  it("rejects with the failure of the work before the bound, and records it", async () => {
    const clock = fakeClock();
    const records: PhaseRecord[] = [];
    await expect(
      boundCell(
        async () => {
          throw new Error("the cluster did not start");
        },
        { bound: s(10), clock, record: (record) => records.push(record) },
      ),
    ).rejects.toThrow("the cluster did not start");
    expect(records.at(-1)).toEqual({ event: "ended", phase: "setup", after: { value: 0, unit: "ms" }, bound: s(10), failure: "Error: the cluster did not start" });
    expect(records.filter((record) => record.event !== "start")).toHaveLength(1);
    expect(clock.pending).toBe(0);
  });

  it("tells if a promise settles within a time", async () => {
    const clock = fakeClock();
    expect(await endsWithin(Promise.resolve(1), 1000, clock)).toBe(true);
    expect(await endsWithin(Promise.reject(new Error("a failure")), 1000, clock)).toBe(true);
    const never = endsWithin(new Promise(() => undefined), 1000, clock);
    await clock.advance(1000);
    expect(await never).toBe(false);
  });
});

describe("the records of a stop", () => {
  const stop: CellStop = { phase: "baseline", run: 2, after: { value: 912_345, unit: "ms" }, bound: s(900) };

  it("gives a void run that names the stop", () => {
    const run = stopRun(1, stop);
    expect(stopWhy(stop)).toBe("the cell stopped at its bound of 900 s, after 912.345 s, in the phase baseline of run 2");
    expect(run).toMatchObject({ env: 1, index: 2, warmup: false, void: stopWhy(stop), lines: [], stopped: stop });
    expect(stopRun(0, { phase: "warm-up", after: s(1), bound: s(1) }).index).toBe(0);
    expect(skippedRun(1, "a cell").void).toBe("the bound of a cell ended the environment 1 before this cell");
    expect(skippedRun(1, "a cell").stopped).toBeUndefined();
  });

  it("gives a verdict of void that names the first stop", () => {
    const cell = cellOf("crash");
    const verdict = judgeKind(cell, [{ ...stopRun(0, stop), warmup: true }, stopRun(0, stop), skippedRun(1, "a cell")]);
    expect(verdict).toMatchObject({ decision: "void", counted: 0, voided: 2 });
    expect(verdict.why).toBe(`no counted run, the first void: ${stopWhy(stop)}`);
    expect(judgeKind(cell, []).why).toBe("no counted run");
  });

  it("appends one line for each phase record to phase.ndjson", () => {
    const out = mkdtempSync(join(tmpdir(), "kind-bound-"));
    try {
      const cell = cellOf("crash");
      writePhase(join(out, "deeper"), cell, 1, { event: "start", phase: "setup", after: { value: 0, unit: "ms" }, bound: s(900) });
      writePhase(join(out, "deeper"), cell, 1, { event: "stopped", ...stop });
      const lines = readFileSync(join(out, "deeper", "phase.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as unknown);
      expect(lines).toEqual([
        { id: cell.id, name: cell.name, env: 1, event: "start", phase: "setup", after: { value: 0, unit: "ms" }, bound: s(900) },
        { id: cell.id, name: cell.name, env: 1, event: "stopped", ...stop },
      ]);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});

describe("the bound of a cell from its estimate", () => {
  it("is the factor times the estimate of the work of one environment", () => {
    const cell = cellOf("crash");
    const one = valueIn(estimatedTime({ ...cell, runs: 5 }, 1), "s");
    expect(cellBound(cell, 5)).toEqual({ value: BOUND_FACTOR * one, unit: "s" });
    expect(valueIn(cellBound(cell, 5, 1.5), "s")).toBeCloseTo(1.5 * one, 9);
    // more runs in the environment give a longer bound
    expect(valueIn(cellBound(cell, 6), "s")).toBeGreaterThan(valueIn(cellBound(cell, 5), "s"));
  });
});
