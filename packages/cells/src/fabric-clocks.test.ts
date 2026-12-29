import type { Cell, KernelRecord, ProbeEvent, Run, RunRoute } from "@mark1russell7/harness";
import { describe, expect, it } from "vitest";
import { fabricClocks, readFabric, type FabricCellRecord } from "./fabric-clocks.ts";
import { FABRIC_CELLS } from "./fabric.ts";
import { fabricRecords, moveRoutes, type FabricTimes } from "./fabric-records.fixture.ts";

/** This function gives the problems of the records, with one run of one cell changed. */
const problemsWith = (name: string, change: (run: Run, cell: Cell) => Partial<Run>, times: Partial<FabricTimes> = {}): readonly string[] =>
  readFabric(
    fabricRecords(times).map((record) => (record.cell.name === name ? { ...record, runs: record.runs.map((run, at) => (at === 1 ? { ...run, ...change(run, record.cell) } : run)) } : record)),
  ).problems;

describe("the three clocks of a dead path", () => {
  it("come in the order BFD, hold timer, TCP, with the timers of the routers", () => {
    expect(fabricClocks().map(({ name, low, high }) => ({ name, low, high }))).toEqual([
      { name: "bfd", low: 0.48, high: 0.8 },
      { name: "bgp", low: 4, high: 6.1 },
      { name: "tcp", low: 924.6, high: 1065.944 },
    ]);
    // the formula of TCP gives the low end of its clock: the prediction comes from the algebra, not from the text
    expect(fabricClocks()[2]!.low).toBeCloseTo(0.2 * (2 ** 10 - 1) + 6 * 120, 6);
    expect(fabricClocks().map((clock) => clock.formula)).toEqual([
      "(3 − 1) × 240 ms to 3 × 240 ms + 0.08 s for the install",
      "6 s − 2 s to 6 s + 0.1 s for the install",
      "0.2 s × (2^10 − 1) + 6 × 120 s, with tcp_retries2 = 15, and the lateness of the timers",
    ]);
  });
});

describe("the read of the fabric cells", () => {
  it("takes records that obey the prediction, and gives the times of each run", () => {
    const { runs, decisions, problems } = readFabric(fabricRecords());
    expect(problems).toEqual([]);
    expect(decisions).toEqual(Object.fromEntries(FABRIC_CELLS.map((cell) => [cell.name, cell.name === "E3.F1.control" ? "measured" : "holds"])));
    expect(runs).toHaveLength(FABRIC_CELLS.length * 4);
    expect(runs.find((run) => run.cell === "E3.F1.bfd")).toEqual({
      cell: "E3.F1.bfd",
      run: "0.0",
      moved: { leaf1: 0.6, leaf2: 0.64 },
      sent: 0.001,
      elapsed: 0.81,
      retransmissions: 2,
      finding: null,
      void: null,
    });
  });

  it("names BFD that does not detect: each leaf then moves at the hold timer", () => {
    const { runs, problems } = readFabric(fabricRecords({ bfd: [5.3, 5.4] }));
    expect(problems).toContain("E3.F1.bfd, run 0.0: leaf1 moved after 5.3 s, not in 0.48 s to 0.8 s");
    expect(problems).toContain("BFD moved a leaf after 5.4 s, not before the first move of the hold timer at 5.2 s");
    // the cell assumes the interval too: such a run is void, and the cell does not hold
    expect(problems).toContain("E3.F1.bfd: inconclusive, no run counted");
    expect(runs.find((run) => run.cell === "E3.F1.bfd")?.void).toContain("the stall ended");
  });

  it("names a leaf that moves before its detector can act: something else moved it", () => {
    const { problems } = readFabric(fabricRecords({ bgp: [1, 5.3] }));
    expect(problems).toContain("E3.F1.bgp, run 0.0: leaf1 moved after 1 s, not in 4 s to 6.1 s");
  });

  it("names a TCP recovery that comes after the hold timer", () => {
    expect(readFabric(fabricRecords({ bfdRecovery: 6.5 })).problems).toContain("with BFD, TCP recovered after 6.501 s, not before the first move of the hold timer at 5.2 s");
  });

  it("names a leaf that did not move, and a silence with no routes", () => {
    const oneLeaf = (run: Run): Partial<Run> => ({ fabric: { ...run.fabric!, routes: run.fabric!.routes.filter((route) => route.leaf === "leaf1") } });
    expect(problemsWith("E3.F1.bgp", oneLeaf)).toEqual(["E3.F1.bgp, run 0.1: leaf2 did not move"]);
    expect(problemsWith("E3.F1.bgp", () => ({ fabric: undefined }) as unknown as Partial<Run>)).toEqual(["E3.F1.bgp, run 0.1: the run has no silence or no routes"]);
  });

  it("names a change of a route or a session in a run with no failed router", () => {
    const routes: readonly RunRoute[] = moveRoutes(1e9, [1, 1]);
    expect(problemsWith("E3.F1.control", (run) => ({ fabric: { ...run.fabric!, routes } }))).toEqual([`E3.F1.control, run 0.1: ${routes.length} changes of a route, not 0`]);
    const established = { before: { leaf1: 2, leaf2: 2 }, after: { leaf1: 2, leaf2: 3 } };
    expect(problemsWith("E3.T01 client idle, blackhole", () => ({ fabric: { routes: [], established } }))).toEqual([
      "E3.T01 client idle, blackhole, run 0.1: leaf2 had 2 sessions before the run and 3 after it",
    ]);
    expect(problemsWith("E3.F1.control", () => ({ fabric: { routes: [], established: { before: {}, after: {} } } }))).toEqual([
      "E3.F1.control, run 0.1: leaf1 had no count of sessions before the run and no count after it",
      "E3.F1.control, run 0.1: leaf2 had no count of sessions before the run and no count after it",
    ]);
    expect(problemsWith("E3.F1.control", () => ({ fabric: undefined }) as unknown as Partial<Run>)).toEqual(["E3.F1.control, run 0.1: the run has no routes"]);
  });

  it("names a failed request of the control, and a stream that stops early", () => {
    const without = (events: readonly ProbeEvent[], ev: string): readonly ProbeEvent[] => {
      const at = events.findLastIndex((event) => event.ev === ev);
      return events.filter((_, index) => index !== at);
    };
    expect(problemsWith("E3.F1.control", (run) => ({ events: without(run.events, "replied") }))).toEqual(["E3.F1.control, run 0.1: 799 of 800 requests got a reply"]);
    expect(problemsWith("E3.F1.control", (run) => ({ events: without(run.events, "done") }))).toEqual([
      "E3.F1.control, run 0.1: the stream ended after an unknown count of requests, not 800",
    ]);
  });

  it("names a client that gives up in a silence: TCP is then not the last clock", () => {
    const gaveUp = (run: Run): Partial<Run> => {
      const end = run.fault!.t1 + 3e9;
      const error: KernelRecord = { ...run.kernel.at(-1)!, ev: "error", mono: end, err: 110 };
      return { events: [...run.events.filter((event) => event.ev !== "data"), { ev: "error", t: end + 1e5, errno: "ETIMEDOUT" }], kernel: [...run.kernel.filter((each) => each.mono < end), error] };
    };
    const problems = problemsWith("E3.F1.bgp", gaveUp);
    expect(problems).toEqual([
      expect.stringMatching(/^E3\.F1\.bgp: fails, 3 of 4 runs inside/),
      expect.stringMatching(/^E3\.F1\.bgp, run 0\.1: detected after 2\.\d+ s, where it should recover$/),
    ]);
  });

  it("names a record that is missing, that is not a cell of the fabric, or that does not pin its programs", () => {
    const [first, ...rest] = fabricRecords() as [FabricCellRecord, ...FabricCellRecord[]];
    expect(readFabric(rest).problems).toEqual([`${first.cell.name}: no record`]);
    expect(readFabric([...rest, first, { ...first, cell: { ...first.cell, name: "T01 other" } }]).problems).toEqual(["T01 other: not a cell of the fabric"]);
    expect(readFabric([{ ...first, format: "loom.cell-record/0", code: { commit: first.code!.commit, dirty: true } }, ...rest]).problems).toEqual([
      `${first.cell.name}: holds, not a record: the format is loom.cell-record/0; the checkout has changes to tracked files that no commit holds`,
    ]);
  });
});
