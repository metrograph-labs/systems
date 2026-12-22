// The export of the cells of stage 0 for the site: src/data/calibration-<date>.json.
//
//   pnpm exec tsx packages/site/scripts/calibration.ts <folder>...
//
// Stage 0 measures the noise of the harness itself with two reference cells at 1, 4 and 8 environments at the same time
// (packages/cells/src/stage0.ts). Each folder is the output of one shard of the workflow Cells on a runner of GitHub: the
// raw record of each cell, summary.ndjson and runner.txt. The script reads each record again with the code of the harness,
// and it stops when that verdict disagrees with summary.ndjson, or when a prediction disagrees with the catalog.

import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { CellRecord, Summary } from "./judged.ts";
import { ofCatalog, readFolders, runnerOf, stringify } from "./records.ts";
import { stage0CopyOf } from "./stage0-copy.ts";

const folders = process.argv.slice(2);
if (folders.length === 0) {
  process.stderr.write("usage: pnpm exec tsx packages/site/scripts/calibration.ts <folder>...\n");
  process.exit(2);
}

// the catalog reads the HZ of the kernel when it loads, thus it loads after the HZ of the runner is known
const runner = runnerOf(folders);
process.env["CELLS_HZ"] = String(runner.hz);
const { STAGE_0, STAGE_0_CELLS } = await import("../../cells/src/stage0.ts");
const { ALL } = await import("../../cells/src/all.ts");

// a round of the refresh holds the cells of other catalogs too: this export takes its own
const found = ofCatalog(
  readFolders<CellRecord, Summary>(folders),
  STAGE_0_CELLS.map((cell) => cell.name),
  ALL.map((cell) => cell.name),
);
const copy = stage0CopyOf(found, STAGE_0_CELLS, STAGE_0, runner);
const date = copy.ranAt;
const out = fileURLToPath(new URL(`../src/data/calibration-${date}.json`, import.meta.url));
writeFileSync(out, stringify(copy));
process.stdout.write(`${copy.cells.length} cells, ${copy.cells.filter((cell) => cell.verdict.decision === "holds").length} hold: ${out}\n`);
