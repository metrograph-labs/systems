import { readFileSync } from "node:fs";
import type { Cell } from "@mark1russell7/harness";

/**
 * These are the cells of the queue R3 of 2026-12-18. A compiler outside this repository wrote each cell from a corpus
 * of claims, with its settings and its prediction. The file is a copy of that queue, thus a scheduled run needs no
 * branch. The cells are not in the catalogs, because no run of the catalogs operates them.
 *
 * The cells come in the order of their time, longest first. The runner gives each shard every n-th cell, thus each long
 * cell gets a shard of its own. The key `estimated` of refresh-cost.json holds the time of each cell.
 */
export const R3_CELLS: readonly Cell[] = JSON.parse(readFileSync(new URL("./r3-cells.json", import.meta.url), "utf8")) as Cell[];
