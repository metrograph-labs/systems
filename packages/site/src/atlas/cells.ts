/** The cells of the labs: their shapes, their bands and their measured values. `scripts/atlas-cells.ts` writes the file from the labs. */
import data from "./cells.json";
import { FAULT_SHAPES, play, type LabShape } from "./lab.ts";
import type { FaultId } from "./faults.ts";

export interface AtlasCell {
  readonly name: string;
  /** the place of its shape in the list of shapes */
  readonly shape: number;
  /** the band of its prediction, in seconds */
  readonly band?: readonly [low: number, high: number];
  /** the timer of its prediction */
  readonly timer?: string;
  readonly decision?: string;
  /** the median and the runs of its record, in `unit`, or in seconds with no unit */
  readonly median?: number;
  readonly runs?: readonly number[];
  readonly unit?: string;
  /** the page with its frame, from the root of the site */
  readonly href?: string;
}

export interface AtlasCells {
  readonly shapes: readonly LabShape[];
  readonly cells: readonly AtlasCell[];
}

export const CELLS = data as unknown as AtlasCells;

/** This function gives the cells of a fault. */
export const cellsOfFault = (fault: FaultId, all: AtlasCells = CELLS): AtlasCell[] => all.cells.filter((cell) => all.shapes[cell.shape]!.fault === fault);

/** The parts that show each cell, for the gauge. The cells of one shape share one list. */
export const cellParts = (all: AtlasCells = CELLS): ReadonlyMap<string, readonly string[]> => {
  const parts = all.shapes.map((shape) => play(shape).parts);
  return new Map(all.cells.map((cell) => [cell.name, parts[cell.shape]!]));
};

/** The parts that show each fault, for the gauge. */
export const faultParts = (): ReadonlyMap<string, readonly string[]> => new Map(Object.entries(FAULT_SHAPES).map(([fault, shape]) => [fault, play(shape).parts]));
