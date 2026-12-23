// The copy of stage 0 from its raw records. The script calibration.ts reads the folders and writes the file.

import { isDeepStrictEqual } from "node:util";
import type { Cell } from "../../harness/src/index.ts";
import { NOISE } from "../../harness/src/index.ts";
import type { Stage0Cell } from "../src/lib/stage0.ts";
import type { CellRecord, Summary } from "./judged.ts";
import { outcomeOf, read } from "./judged.ts";
import type { Found } from "./records.ts";
import { commitOf, dateOf, noiseOf, only, secondsOf } from "./records.ts";

/** This function gives one cell of the copy: its prediction, its verdict and each run. It keeps no address, container or path. */
const cellOf = (catalog: Cell, entry: Found<CellRecord, Summary>, name: string, hz: number): Stage0Cell & { readonly first: string | null } => {
  const { prediction } = catalog;
  if (!isDeepStrictEqual(entry.record.cell.prediction, prediction)) throw new Error(`${catalog.name}: the prediction of the record is not the prediction of the catalog at HZ ${hz}`);
  if (prediction.detects !== true) throw new Error(`${catalog.name} has no band`);
  const { verdict, measured } = read(entry);
  return {
    name,
    prediction: { low: secondsOf(prediction.low)!, high: secondsOf(prediction.high)! },
    verdict: {
      decision: verdict.decision,
      counted: verdict.counted,
      voided: verdict.voided,
      band: verdict.band === null ? null : { low: secondsOf(verdict.band.low)!, high: secondsOf(verdict.band.high)! },
      median: secondsOf(verdict.median),
    },
    runs: measured.map((run) => ({ environment: run.environment, outcome: outcomeOf(run), elapsed: secondsOf(run.elapsed), void: run.void })),
    first: entry.first,
  };
};

/**
 * This function gives the copy of stage 0. `catalog` is the cells of stage 0 at the HZ of the runner, and `prefix` is the start
 * of each name that the copy leaves out. It stops when a cell has no record, because δ_abs needs each level up to the cap.
 */
export const stage0CopyOf = (
  found: ReadonlyMap<string, Found<CellRecord, Summary>>,
  catalog: readonly Cell[],
  prefix: string,
  runner: { readonly kernel: string; readonly hz: number },
) => {
  const missing = catalog.filter((cell) => !found.has(cell.name)).map((cell) => cell.name);
  if (missing.length > 0) throw new Error(`the folders have no record of ${missing.join(" or of ")}`);
  const records = catalog.map((cell) => found.get(cell.name)!.record);
  return {
    source: "the raw records of the runners of GitHub, judged again by the harness. A re-run replaces the first run of its cell",
    ranAt: dateOf(records.map((record) => record.at.ended)),
    ...commitOf(records),
    units: "s",
    noise: noiseOf(records.map((record) => record.cell), NOISE),
    runs: Number(only("the count of runs", records.map((record) => String(record.cell.runs)))),
    kernel: runner.kernel,
    hz: runner.hz,
    target: only("the target", records.map((record) => record.cell.target.image.replace(/@.*$/, ""))),
    cells: catalog.map((cell) => cellOf(cell, found.get(cell.name)!, cell.name.slice(prefix.length), runner.hz)),
  };
};
