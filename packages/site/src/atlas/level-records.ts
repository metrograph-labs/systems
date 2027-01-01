/**
 * The measured values of the levels, from the cells of the labs (`./cells.json`). The site reads this module when it builds,
 * and it gives the values to the page. Thus a browser does not load the file of the cells.
 */
import { CELLS, type AtlasCells } from "./cells.ts";
import type { LevelRecord } from "./levels.ts";

/** The cell of each level that has one, and the setting that the cell had. */
const CHOSEN: ReadonlyArray<Pick<LevelRecord, "level" | "setting" | "cell">> = [
  { level: "program", setting: { knob: "timeout", seconds: 10.5 }, cell: "T01.border-off.180 pg-8.23 to postgresql, blackhole, a query in flight, query_timeout 10.5 s: outside O13 against a poll of 10 s" },
  { level: "stack", setting: { knob: "ctEstablished", seconds: 5 }, cell: "T03 client idle, reset-both, keepidle 6 s" },
];

/** This function gives the records of the levels. A cell that is not in the file, or that has no median, is an error. */
export const levelRecordsOf = (all: AtlasCells): LevelRecord[] =>
  CHOSEN.map((chosen) => {
    const cell = all.cells.find(({ name }) => name === chosen.cell);
    if (cell?.median === undefined || cell.runs === undefined || cell.href === undefined || cell.unit !== undefined) throw new Error(`the cell ${chosen.cell} has no median in seconds`);
    return { ...chosen, median: cell.median, runs: cell.runs.length, href: cell.href };
  });

/** The records of the levels of the site. */
export const LEVEL_RECORDS: readonly LevelRecord[] = levelRecordsOf(CELLS);
