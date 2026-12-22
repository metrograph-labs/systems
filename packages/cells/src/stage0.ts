import type { Cell } from "@mark1russell7/harness";
import { cellOf, q, REDIS, SPECS } from "./catalog.ts";

/** Stage 0 operates each reference cell at each of these counts of environments at the same time. */
export const LEVELS = [1, 4, 8] as const;

/** This count is the number of runs of each reference cell. The worst of 30 runs is their 99th percentile, by nearest rank. */
const STAGE_0_RUNS = 30;

/** This text is the start of the name of each cell of stage 0. The export of the site removes it. */
export const STAGE_0 = "CAL stage 0, ";

/** This function gives the environments of a cell at a level: two at least, and each level full. */
const at = (level: number): Pick<Cell, "runs" | "environments" | "concurrency"> => ({ runs: STAGE_0_RUNS, environments: Math.max(2, level), concurrency: level });

/**
 * This function gives the reference cell with no timer in its path. The target answers the next segment of the client
 * with a reset. Thus the time from the send to the error is the noise of the pipeline, from which δ_abs comes.
 */
const reset = (level: number): Cell => ({
  name: `${STAGE_0}reset on the next send ×${level}`,
  target: REDIS,
  sysctls: {},
  probe: { mode: "inflight", keepalive: false },
  fault: "rst",
  prediction: { detects: true, timer: "rx.rst", errno: "ECONNRESET", from: "request-sent", low: q(0), high: q(0.001) },
  ...at(level),
});

/**
 * This function gives the reference cell with a timer. It is the cell of T01 whose keepalive detects a black hole, thus
 * its prediction comes from the algebra. Its spread at each level tells if more environments change the timing of a timer.
 */
const keepalive = (level: number): Cell => {
  const spec = SPECS.find((each) => each.name === "client idle, blackhole");
  if (spec === undefined) throw new Error("the catalog T01 has no cell of an idle client in a black hole");
  return { ...cellOf(spec), name: `${STAGE_0}scaled keepalive ×${level}`, ...at(level) };
};

/**
 * These are the cells of stage 0: the two reference cells at 1, 4 and 8 environments at the same time. Stage 0 gives
 * δ_abs of a runner image, and the count of environments that the machine holds before its noise increases.
 */
export const STAGE_0_CELLS: readonly Cell[] = [...LEVELS.map(reset), ...LEVELS.map(keepalive)];
