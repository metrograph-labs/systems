import { distributionProblems, shardOf } from "@mark1russell7/kind";
import { describe, expect, it } from "vitest";
import { K3S_GATE_CELL, distributionCells, distributionResult } from "./kind-distributions.ts";
import { KIND_GATE, KIND_GATE_MINUTES, KIND_GATE_SHARDS, kindGateCells, shardMinutes } from "./kind-gate.ts";
import { KIND_CATALOG } from "./kinds.ts";

describe("the cells of the two distributions", () => {
  const cells = distributionCells(KIND_CATALOG);

  it("takes each cell of the gate that k3s can hold", () => {
    const ids = cells.map((cell) => cell.id);
    expect(ids).toContain(K3S_GATE_CELL);
    expect(ids.filter((id) => id.startsWith("CAL."))).toHaveLength(3);
    const left = kindGateCells(KIND_CATALOG).filter((cell) => !ids.includes(cell.id));
    expect(left.length + ids.length).toBe(KIND_GATE.length);
    for (const cell of left) expect(distributionProblems(cell)).not.toEqual([]);
    // a comparison needs cells with a prediction that can fail, not calibrations alone
    expect(cells.filter((cell) => !cell.calibrates && cell.prediction.kind !== "measured").length).toBeGreaterThan(3);
  });

  it("leaves the first shard of the gate time for the cell on k3s", () => {
    const first = shardMinutes(shardOf(kindGateCells(KIND_CATALOG), 0, KIND_GATE_SHARDS));
    const extra = shardMinutes(cells.filter((cell) => cell.id === K3S_GATE_CELL));
    expect(extra).toBeGreaterThan(0);
    expect(first + extra).toBeLessThan(KIND_GATE_MINUTES * 0.75);
  });

  it("gives a result its decision and its median", () => {
    const cell = cells[0]!;
    const verdict = { decision: "holds", counted: 2, voided: 0, failed: 0, median: { value: 1.5, unit: "s" }, why: "", checks: [] } as const;
    expect(distributionResult({ cell, verdict })).toEqual({ name: cell.name, decision: "holds", median: { value: 1.5, unit: "s" } });
    expect(distributionResult({ cell, verdict: { ...verdict, median: null } }).median).toBeNull();
  });
});
