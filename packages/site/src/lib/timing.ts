/**
 * The firings of the kernel timers in a copy, for the page of the timers (`lib/timers.ts`) and for its stamp. This file
 * imports no data file, because the configuration of the site loads the stamps.
 */
import { duration } from "./format.ts";

/** These are the counts of the firings of the timers of one socket, over the runs of a cell. `mostBehind` is in jiffies. */
export interface Timing {
  readonly firings: number;
  readonly onSlot: number;
  readonly oneBehind: number;
  readonly twoOrMore: number;
  readonly owned: number;
  readonly mostBehind: number;
}

/** This is a cell with its firings, its runs, and its void runs. `late` counts the runs that a late timer made void. */
export interface TimedCell extends Timing {
  readonly name: string;
  readonly runs: number;
  readonly voided: number;
  readonly late: number;
}

/** This is what the page of the timers shows: the day and the kernel of the runs, the cells, and the sum of the cells. */
export interface TimerStudy {
  /** This flag tells that the runs operated on the runners of GitHub. Without it, they are the runs of the lab machine. */
  readonly runner: boolean;
  readonly ranAt: string;
  readonly kernel: string;
  readonly hz: number;
  readonly cells: readonly TimedCell[];
  readonly total: TimedCell;
}

/** These are the fields that the two copies have for one cell. */
export interface TimedCopyCell {
  readonly name: string;
  readonly timers?: Timing;
  readonly verdict: { readonly voided: number };
  readonly runs: readonly { readonly void: string | null }[];
}

/** This form is the reason of a run that a late timer made void. */
const LATE = /behind its wheel slot/;

const SUMS = ["firings", "onSlot", "oneBehind", "twoOrMore", "owned", "runs", "voided", "late"] as const;

/** This function gives the firings of the cells of a copy and their sum. A cell with no field `timers` stops it. */
export const timerStudyOf = (from: Pick<TimerStudy, "runner" | "ranAt" | "kernel" | "hz">, copy: readonly TimedCopyCell[]): TimerStudy => {
  const cells = copy.map((cell): TimedCell => {
    if (cell.timers === undefined) throw new Error(`the copy has no firings of the cell ${cell.name}`);
    return { ...cell.timers, name: cell.name, runs: cell.runs.length, voided: cell.verdict.voided, late: cell.runs.filter((run) => LATE.test(run.void ?? "")).length };
  });
  const sums = Object.fromEntries(SUMS.map((key) => [key, cells.reduce((sum, cell) => sum + cell[key], 0)])) as Record<(typeof SUMS)[number], number>;
  return { ...from, cells, total: { ...sums, name: `All ${cells.length} cells`, mostBehind: Math.max(0, ...cells.map((cell) => cell.mostBehind)) } };
};

/** This function tells if a copy of the network failures has the firings of its timers. The stamp of the page reads it too. */
export const hasTiming = (copy: { readonly cells?: readonly object[] }): boolean => copy.cells !== undefined && copy.cells.length > 0 && copy.cells.every((cell) => "timers" in cell);

/** This is the copy of the network failures, with the fields that the study of the timers reads. */
export interface RunnerCopy {
  readonly ranAt: string;
  readonly kernel: string;
  readonly hz: number;
  readonly cells: readonly TimedCopyCell[];
}

/** This is the copy of the lab machine. Each of its cells names its day and its kernel, and stage 0 is a group of cells. */
export interface LabCopy {
  readonly cells: readonly (TimedCopyCell & { readonly group: string; readonly ranAt: string; readonly kernel: string; readonly hz: string | number })[];
}

/** This function gives the study of the timers: the copy of the runners when it has the firings, else the runs of the lab machine. */
export const timersFrom = (runner: RunnerCopy, lab: LabCopy): TimerStudy => {
  if (hasTiming(runner)) return timerStudyOf({ runner: true, ranAt: runner.ranAt, kernel: runner.kernel, hz: runner.hz }, runner.cells);
  const cells = lab.cells.filter((cell) => cell.group !== "calibration");
  const [first] = cells;
  if (first === undefined) throw new Error("the copy of the lab machine has no cell");
  return timerStudyOf({ runner: false, ranAt: first.ranAt, kernel: first.kernel, hz: Number(first.hz) }, cells);
};

/** This function writes a count of jiffies with its time at a HZ: "103 jiffies (412 ms)". */
export const jiffies = (n: number, hz: number): string => `${n} ${n === 1 ? "jiffy" : "jiffies"} (${duration((n * 1000) / hz)})`;
