// The export of the egress cells for the site: src/data/egress-<date>.json.
//
//   pnpm exec tsx packages/site/scripts/egress.ts <folder>...
//
// The cells EQ.1 to EQ.7 send bursts of UDP datagrams through a qdisc with a rate. Each folder is the output of
// one shard of the workflow Cells on a runner of GitHub. It holds the raw record of each cell, summary.ndjson and
// runner.txt. The script reads each record again with the code of the harness (`judge`), and it stops when that
// verdict disagrees with summary.ndjson. It also stops when a prediction disagrees with the catalog. A cell with
// no record keeps its place in the copy, with no result. The copy keeps no address, container, namespace or path.
//
// The page of the egress queue takes the newest file src/data/egress-<date>.json. Thus a new copy needs no change
// of the page.

import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { egressStudy } from "./egress-study.ts";
import type { CellRecord, Summary } from "./judged.ts";
import { limitCopyOf } from "./limit-copy.ts";
import { ofCatalog, readFolders, runnerOf, stringify } from "./records.ts";
import { workflowsOf } from "./terms.ts";

const folders = process.argv.slice(2);
if (folders.length === 0) {
  process.stderr.write("usage: pnpm exec tsx packages/site/scripts/egress.ts <folder>...\n");
  process.exit(2);
}

// the catalogs read the HZ of the kernel when they load, thus they load after the HZ of the runner is known
const runner = runnerOf(folders);
process.env["CELLS_HZ"] = String(runner.hz);
const study = egressStudy(await import("../../cells/src/egress.ts"));
const { ALL } = await import("../../cells/src/all.ts");

// a full run of the catalogs holds the cells of each catalog: this export takes its own
const found = ofCatalog(
  readFolders<CellRecord, Summary>(folders),
  study.map(({ cell }) => cell.name),
  ALL.map((cell) => cell.name),
);
const copy = limitCopyOf(study, found, runner, workflowsOf(folders));
const date = copy.ranAt;
const out = fileURLToPath(new URL(`../src/data/egress-${date}.json`, import.meta.url));
writeFileSync(out, stringify(copy));
const judged = copy.cells.flatMap((cell) => (cell.result === null ? [] : [cell.result]));
process.stdout.write(`${judged.length} of ${copy.cells.length} cells, ${judged.filter((result) => result.decision === "holds").length} hold: ${out}\n`);
