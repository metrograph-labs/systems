import type { Cell, VmCellRecord } from "@mark1russell7/harness";
import { measure } from "@mark1russell7/harness";
import { valueIn } from "@mark1russell7/quantity";
import { cellOf, count, predict, s, type Spec } from "./catalog.ts";

/**
 * The direct test of the jiffy terms. Linux files a timer in a wheel of levels. The granularity of a level is 8 jiffies
 * up to a wait of 504 jiffies, 64 up to 4032, then 512. A timer ends at the next multiple of its granularity.
 *
 * Thus the lateness of one wait depends on HZ, and it is not monotonic. The two cells close an idle connection after a
 * keepalive wait of 5 s or 6 s and one probe of 1 s. At HZ 100, a wait of 5 s is 500 jiffies and can be 80 ms late. A
 * wait of 6 s is 600 jiffies, on the next level, and can be 640 ms late.
 *
 * The bands of the other cells have a large common part at each HZ. Thus a run in its band does not show the HZ term. Here
 * the widest lateness of one HZ is out of the band of the next HZ, and a run that ends there shows the term.
 */

/** The values of HZ of the arms: the options of `CONFIG_HZ` that the VM tier builds. */
export const HZ_ARMS = [100, 250, 1000] as const;
export type HzOfArm = (typeof HZ_ARMS)[number];

/** The names of the two cells, by the keepalive wait in s. */
export type HzCell = "HZ.5" | "HZ.6";

const waitOf = (idle: number): Spec => ({
  name: `client idle, blackhole, one probe after ${idle} s`,
  fault: "blackhole",
  manifestation: "blackhole",
  observer: "client",
  mode: "idle",
  linux: { keepidle: s(idle), keepintvl: s(1), keepcnt: count(1) },
});

const SPECS: Readonly<Record<HzCell, Spec>> = { "HZ.5": waitOf(5), "HZ.6": waitOf(6) };

const NAMES = Object.keys(SPECS) as readonly HzCell[];

const nameOf = (id: HzCell): string => `${id} ${SPECS[id].name}`;

/** These are the cells of the jiffy terms, with their predictions at the HZ of the run. */
export const HZ_CELLS: readonly Cell[] = NAMES.map((id) => ({ ...cellOf(SPECS[id]), name: nameOf(id) }));

/** A band in s. */
export interface HzBand {
  readonly low: number;
  readonly high: number;
}

/** This function gives the band of a cell at one HZ, from the algebra. */
export const hzBand = (id: HzCell, hz: HzOfArm): HzBand => {
  const prediction = predict(SPECS[id], hz);
  if (prediction.detects !== true) throw new Error(`${id}: nothing closes the connection at HZ ${hz}`);
  return { low: valueIn(prediction.low, "s"), high: valueIn(prediction.high, "s") };
};

/** One comparison of two arms: some run of the arm `wide` ends after the band of the arm `narrow`. */
export interface HzCrossing {
  readonly cell: HzCell;
  readonly wide: HzOfArm;
  readonly narrow: HzOfArm;
}

/**
 * The comparisons of the arms. In each one, a run of the wide arm ends after the narrow band with a probability of 0.4 or
 * more. Thus 11 runs all miss it with a probability of 0.002 or less.
 */
export const HZ_CROSSINGS: readonly HzCrossing[] = [
  { cell: "HZ.5", wide: 250, narrow: 100 },
  { cell: "HZ.5", wide: 1000, narrow: 250 },
  { cell: "HZ.6", wide: 1000, narrow: 250 },
  // the sequence turns here: the slow clock has the largest lateness
  { cell: "HZ.6", wide: 100, narrow: 250 },
];

/** Each cell of an arm must have this count of counted runs or more. */
export const HZ_RUNS_MIN = 11;

/** The measured times of one arm: its kernel, its HZ, and the times in s of the counted runs of each cell. */
export interface HzArm {
  readonly kernel: string;
  readonly hz: number | null;
  readonly times: Readonly<Record<HzCell, readonly number[]>>;
}

/** This function reads the records of the cells of one guest. The records of one arm must have one kernel and one HZ. */
export const hzArmOf = (records: readonly VmCellRecord[]): HzArm => {
  const manifests = records.flatMap((record) => record.manifests);
  const kernels = [...new Set(manifests.map((each) => each.kernel))];
  const rates = [...new Set(manifests.map((each) => each.substrate?.hz ?? null))];
  if (kernels.length !== 1 || rates.length !== 1) throw new Error(`an arm has one kernel and one HZ, not ${kernels.join(", ") || "no kernel"} and ${rates.join(", ") || "no HZ"}`);
  const timesOf = (id: HzCell): number[] =>
    records
      .filter((record) => record.cell.name === nameOf(id))
      .flatMap((record) => record.runs.map((run) => measure(record.cell, run)))
      .flatMap((read) => (read.void === null && read.elapsed !== null ? [valueIn(read.elapsed, "s")] : []));
  return { kernel: kernels[0]!, hz: rates[0]!, times: { "HZ.5": timesOf("HZ.5"), "HZ.6": timesOf("HZ.6") } };
};

const isArm = (hz: number | null): hz is HzOfArm => HZ_ARMS.some((each) => each === hz);

/**
 * This function gives each difference between the arms and the law, for one kernel. Each run of each arm is in the band of
 * its HZ, and each crossing has a run. An arm with no records gives a problem. An empty list means that the HZ term holds.
 */
export const hzProblems = (arms: readonly HzArm[]): string[] => {
  const problems: string[] = [];
  const kernels = [...new Set(arms.map((arm) => arm.kernel))];
  if (kernels.length > 1) problems.push(`the arms have the kernels ${kernels.join(", ")}: compare the arms of one kernel`);
  for (const arm of arms) if (!isArm(arm.hz)) problems.push(`an arm has HZ ${String(arm.hz)}, not one of ${HZ_ARMS.join(", ")}`);
  const at = (hz: HzOfArm, id: HzCell): readonly number[] => arms.filter((arm) => arm.hz === hz).flatMap((arm) => arm.times[id]);
  for (const hz of HZ_ARMS) {
    for (const id of NAMES) {
      const times = at(hz, id);
      if (times.length < HZ_RUNS_MIN) problems.push(`${id} at HZ ${hz} has ${times.length} counted runs, not ${HZ_RUNS_MIN} or more`);
      const { low, high } = hzBand(id, hz);
      for (const time of times) if (time < low || time > high) problems.push(`${id} at HZ ${hz}: a run took ${time} s, not ${low} s to ${high} s`);
    }
  }
  for (const { cell, wide, narrow } of HZ_CROSSINGS) {
    const times = at(wide, cell);
    const edge = hzBand(cell, narrow).high;
    if (times.length > 0 && Math.max(...times) <= edge) problems.push(`${cell}: no run at HZ ${wide} ended after ${edge} s, the end of the band at HZ ${narrow}`);
  }
  return problems;
};
