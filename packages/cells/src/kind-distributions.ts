import type { DistributionResult, KindCell, KindCellResult } from "@mark1russell7/kind";
import { distributionProblems } from "@mark1russell7/kind";
import { kindGateCells } from "./kind-gate.ts";

/**
 * This module holds the cells that operate on two distributions of Kubernetes, kind and k3s, as data. The runner selects them
 * with `KIND_ONLY=distributions` (`kind.test.ts`), and it does each cell on the two. The gate of a pull request does one
 * cell on k3s, thus a change that breaks the cluster of k3s turns the gate red.
 */

/** This name of `KIND_ONLY` selects the cells of the two distributions. It is a name, not a regular expression. */
export const DISTRIBUTIONS_NAME = "distributions";

/** This cell of the gate also operates on k3s: the calibration of iptables, the shortest cell that needs each part of the lab. */
export const K3S_GATE_CELL = "CAL.T07.iptables";
/** This shard of the gate does the cell on k3s. */
export const K3S_GATE_SHARD = 0;

/** This function gives the cells that operate on the two distributions: each cell of the gate that k3s can hold. */
export const distributionCells = (catalog: readonly KindCell[]): KindCell[] => kindGateCells(catalog).filter((cell) => distributionProblems(cell).length === 0);

/** This function gives the result of a cell for the comparison of the distributions. */
export const distributionResult = ({ cell, verdict }: Pick<KindCellResult, "cell" | "verdict">): DistributionResult => ({
  name: cell.name,
  decision: verdict.decision,
  median: verdict.median === null ? null : { value: verdict.median.value, unit: verdict.median.unit },
});
