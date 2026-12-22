/**
 * The study of stage 0 that the page of the calibration shows. The exporter `scripts/calibration.ts` writes a copy for each
 * run on a runner of GitHub, and the page takes the newest one. Until the first copy, the page shows the runs of the lab
 * machine.
 */
import harness from "../data/harness-2026-10-13.json";
import { newestCopy } from "./newest-copy.ts";

/** This is one run of a reference cell. A void run has its reason, and it does not count. */
export interface Stage0Run {
  readonly environment: number;
  readonly outcome: string;
  readonly elapsed: number | null;
  readonly void: string | null;
}

/** This is one reference cell at one level. Its name has no prefix of the catalog, for example "scaled keepalive ×4". */
export interface Stage0Cell {
  readonly name: string;
  readonly prediction: { readonly low: number; readonly high: number };
  readonly verdict: {
    readonly decision: string;
    readonly counted: number;
    readonly voided: number;
    readonly band: { readonly low: number; readonly high: number } | null;
    readonly median: number | null;
  };
  readonly runs: readonly Stage0Run[];
}

/** This is a copy of stage 0. Each time is in seconds. */
export interface Stage0Copy {
  readonly ranAt: string;
  readonly kernel: string;
  readonly hz: number;
  readonly workflowRuns?: readonly string[];
  readonly cells: readonly Stage0Cell[];
}

/** This is the noise of the pipeline: one jiffy, the slowest reset at the cap or less, and δ_abs, the larger of the two. */
export interface NoiseFloor {
  readonly jiffy: number;
  readonly worst: number;
  readonly delta: number;
}

export interface Stage0 extends Stage0Copy {
  readonly floor: NoiseFloor;
}

/** These are the counts of environments at the same time, as `packages/cells/src/stage0.ts` has them. */
export const LEVELS = [1, 4, 8] as const;

/** This is the largest count of environments at the same time that the cells use. A test compares it with the calibrated images. */
export const CAP = 4;

export const RESET = "reset on the next send";
export const KEEPALIVE = "scaled keepalive";

/** This function gives the cells of a reference cell, one for each level. A copy with no such cell stops the build. */
export const levelsOf = (copy: Stage0Copy, reference: string): readonly Stage0Cell[] =>
  LEVELS.map((level) => {
    const cell = copy.cells.find((each) => each.name === `${reference} ×${level}`);
    if (cell === undefined) throw new Error(`no cell ${reference} ×${level}`);
    return cell;
  });

/** This function gives the times of the counted runs of a cell, in seconds. */
export const timesOf = (cell: Stage0Cell): readonly number[] => cell.runs.flatMap((run) => (run.void !== null || run.elapsed === null ? [] : [run.elapsed]));

/** This function gives δ_abs from the resets: their worst time at the cap or less, and one jiffy at least. */
export const floorOf = (copy: Stage0Copy): NoiseFloor => {
  const jiffy = 1 / copy.hz;
  const times = levelsOf(copy, RESET).filter((_, at) => (LEVELS[at] ?? Infinity) <= CAP).flatMap(timesOf);
  if (times.length === 0) throw new Error("no reset of stage 0 counted");
  const worst = Math.max(...times);
  return { jiffy, worst, delta: Math.max(jiffy, worst) };
};

/** The runs of stage 0 on the lab machine, in the form of a copy. */
const [first, ...rest] = harness.cells.filter((cell) => cell.group === "calibration");
if (first === undefined) throw new Error("the copy of the lab machine has no cell of stage 0");
export const LAB: Stage0Copy = {
  ranAt: first.ranAt,
  kernel: first.kernel,
  hz: Number(first.hz),
  cells: [first, ...rest].map(({ name, prediction, verdict, runs }) => ({
    name,
    prediction: { low: prediction.low ?? 0, high: prediction.high ?? 0 },
    verdict: { decision: verdict.decision, counted: verdict.counted, voided: verdict.voided, band: verdict.band, median: verdict.median },
    runs: runs.map((run) => ({ environment: run.environment, outcome: run.outcome, elapsed: run.elapsed, void: run.void })),
  })),
};

/** This function gives the study of the page: the newest copy of the runners, else the runs of the lab machine. */
export const stage0From = (copies: Readonly<Record<string, Stage0Copy>>): Stage0 => {
  const copy = newestCopy(copies) ?? LAB;
  return { ...copy, floor: floorOf(copy) };
};

export const STAGE_0: Stage0 = stage0From(import.meta.glob<Stage0Copy>("../data/calibration-*.json", { eager: true, import: "default" }));
