import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import earlier from "../data/recovery-2026-12-23.json" with { type: "json" };
import { RecoveryRungs, RecoveryTimes, drillRows, rungRows, runText, runsOfCopy, shareText, timeText, type DrillCopy } from "./RecoveryResults.tsx";

// A refresh replaces the copy of the page, and one run of it can be void or can miss a budget. Thus a test of the numbers
// reads the fixed copy of 2026-12-23, and a test of the page accepts each correct copy.
const fixed = earlier as unknown as DrillCopy;

describe("the results of the recovery drills of SYS-94", () => {
  it("gives each rung its budgets and its worst values", () => {
    expect(rungRows().map((row) => [row.rung, row.rpo.limit, row.rto.limit, row.locked])).toEqual([
      ["1", 86_400, 14_400, true],
      ["10", 3_600, 3_600, true],
      ["100", 300, 1_800, true],
      ["1000", 60, 900, true],
    ]);
    for (const row of rungRows()) for (const each of [row.rpo, row.rto]) expect(each.worst ?? 1, row.rung).toBeGreaterThan(0);
  });

  it("writes the part of a budget in two digits", () => {
    expect([[82_795, 86_400], [2.7, 14_400], [22.46, 900]].map(([worst, limit]) => shareText({ worst: worst!, limit: limit! }))).toEqual(["96 %", "0.019 %", "2.5 %"]);
  });

  it("gives 4 runs to each drill, the restores first", () => {
    const rows = drillRows(fixed);
    expect(rows.map((row) => [row.id, row.runs.length])).toEqual([
      ["RD.control", 4],
      ["RD.1", 4],
      ["RD.10.control", 4],
      ["RD.10.restore", 4],
      ["RD.100.restore", 4],
      ["RD.1000.restore", 4],
      ["RD.8000.restore", 4],
      ["RD.100.failover", 4],
      ["RD.1000.failover", 4],
    ]);
    for (const row of rows) {
      const times = row.runs.map((run) => run.rto!);
      expect(row.median, row.id).toBeGreaterThanOrEqual(Math.min(...times));
      expect(row.median, row.id).toBeLessThanOrEqual(Math.max(...times));
    }
    expect(timeText(114.69)).toBe("114.69 s");
  });

  it("leaves out a void run, which has no numbers", () => {
    const copy: DrillCopy = {
      ...fixed,
      drills: fixed.drills.map((drill) =>
        drill.id === "RD.1" ? { ...drill, runs: drill.runs.map((run, at) => (at === 0 ? { ...run, void: "the runner stopped", rto: null, lost: null, holes: null, sameData: null } : run)) } : drill,
      ),
    };
    expect(drillRows(copy).map((row) => row.runs.length)).toEqual([4, 3, 4, 4, 4, 4, 4, 4, 4]);
    expect(drillRows(copy)[1]!.runs).toEqual(drillRows(fixed)[1]!.runs.slice(1));
  });

  it("shows a drill with no number, thus a store that did not recover does not stop the build", () => {
    const none = { void: null, rto: null, lost: null, afterBackup: null, excess: null, holes: null, sameData: null };
    const copy = {
      ...fixed,
      records: fixed.records.map((record) => (record.rung === "1000" ? { ...record, evidence: record.evidence.map((each) => ({ ...each, values: [] })) } : record)),
      cells: fixed.cells.map((cell) => (cell.name.startsWith("RD.1000.restore ") ? { ...cell, median: null } : cell)),
      drills: fixed.drills.map((drill) => (drill.id === "RD.1000.restore" ? { ...drill, runs: drill.runs.map((run) => ({ ...run, ...none })) } : drill)),
    } as unknown as DrillCopy;
    const row = drillRows(copy).find((each) => each.id === "RD.1000.restore")!;
    expect(row.median).toBeNull();
    expect(runText(row, row.runs[0]!)).toBe("RD.1000.restore, run 1 of 4. The drill did not measure each number of this run.");
    expect(rungRows(copy).at(-1)!.rto.worst).toBeNull();
    expect(renderToString(<RecoveryRungs from={copy} />)).toContain("–");
    expect(renderToString(<RecoveryTimes from={copy} />).match(/class="sy-run"/g)).toHaveLength(32);
  });

  it("names each run of CI of a copy", () => {
    expect(runsOfCopy(fixed)).toEqual([String(earlier.workflow)]);
    expect(runsOfCopy({ ...fixed, workflowRuns: ["1", "2"] })).toEqual(["1", "2"]);
  });

  it("tells a run with a loss from a run with none", () => {
    const [control, one, , , , , , failover] = drillRows(fixed);
    expect(runText(one!, { ...one!.runs[0]!, lost: 1161 })).toBe("RD.1, run 1 of 4. 1,161 writes lost, each one after the last backup, and no hole.");
    expect(runText(control!, control!.runs[0]!)).toBe("RD.control, run 1 of 4. No write lost: none came after the backup.");
    expect(runText(failover!, failover!.runs[0]!)).toBe("RD.100.failover, run 1 of 4. No accepted write lost.");
  });

  it("renders the rungs and the chart with a dot for each run", () => {
    const rungs = renderToString(<RecoveryRungs />);
    expect(rungs).toContain("Worst RTO");
    expect(rungs.match(/class="sy-recovery-budget"/g)).toHaveLength(8);
    expect(rungs).toMatch(/actions\/runs\/\d+"/);
    const chart = renderToString(<RecoveryTimes />);
    expect(chart.match(/class="sy-run"/g)).toHaveLength(drillRows().flatMap((row) => row.runs.filter((run) => run.rto !== null)).length);
    expect(chart.match(/class="sy-median"/g)).toHaveLength(drillRows().filter((row) => row.median !== null).length);
  });
});
