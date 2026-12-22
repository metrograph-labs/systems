/**
 * The measured runs of the detection lab, from the copy of the network failures. A round of the refresh writes that copy
 * again, thus the runs beside the prediction are from the current code.
 */
import { LAB_CELLS, type MeasuredRuns } from "../components/DetectionLab.tsx";
import faults from "../data/faults-2026-12-10.json";

/** These are the counted runs of the cells of the lab. A copy with no such cell stops the build. */
export const DETECTION_RUNS: MeasuredRuns = {
  hz: faults.hz,
  cells: Object.values(LAB_CELLS).map((name) => {
    const cell = faults.cells.find((each) => each.name === name);
    if (cell === undefined) throw new Error(`the copy has no cell ${name}`);
    return { name, runs: cell.runs.filter((run) => run.void === null).map(({ environment, elapsed }) => ({ environment, elapsed })) };
  }),
};
