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
import { isDeepStrictEqual } from "node:util";
import type { EgressPrediction, Prediction } from "../../harness/src/index.ts";
import type { QueueCopy, QueueResult } from "../src/components/QueueResults.tsx";
import { egressTermsOf } from "./egress-terms.ts";
import type { CellRecord, Reading, Summary } from "./judged.ts";
import { read } from "./judged.ts";
import { commitOf, dateOf, ofCatalog, readFolders, runnerOf, stringify, voidsOf } from "./records.ts";
import { workflowsOf } from "./terms.ts";

const folders = process.argv.slice(2);
if (folders.length === 0) {
  process.stderr.write("usage: pnpm exec tsx packages/site/scripts/egress.ts <folder>...\n");
  process.exit(2);
}

// the catalogs read the HZ of the kernel when they load, thus they load after the HZ of the runner is known
const runner = runnerOf(folders);
process.env["CELLS_HZ"] = String(runner.hz);
const { EGRESS_CELLS, EGRESS_SPECS } = await import("../../cells/src/egress.ts");
const { ALL } = await import("../../cells/src/all.ts");

// a full run of the catalogs holds the cells of each catalog: this export takes its own
const found = ofCatalog(
  readFolders<CellRecord, Summary>(folders),
  EGRESS_CELLS.map((cell) => cell.name),
  ALL.map((cell) => cell.name),
);
if (found.size === 0) throw new Error("the folders have no record of an egress cell");

/** This function gives the law of the qdisc in a prediction. Only a prediction with no detection has one. */
const lawOf = (prediction: Prediction): EgressPrediction | undefined => (prediction.detects === null ? prediction.egress : undefined);

/** This function tells the verdict of a cell: each counted run follows the law, or the first finding of a run. */
const whyOf = (reading: Reading): string => {
  const { verdict } = reading;
  const first = verdict.outside[0];
  if (first !== undefined) return `${new Set(verdict.outside.map((each) => each.run)).size} of the ${verdict.counted} counted runs have a finding. The first one: ${first.why}.`;
  return verdict.counted === 0 ? "No run counted." : `Each datagram of the ${verdict.counted} counted runs has the outcome of the law, and each departure is inside its band.`;
};

const cells = EGRESS_CELLS.map((catalog, index) => {
  const spec = EGRESS_SPECS[index]!;
  const law = lawOf(catalog.prediction);
  if (law === undefined || catalog.prediction.detects !== null) throw new Error(`${catalog.name} has no law of the qdisc`);
  const entry = found.get(catalog.name);
  const cell = { id: spec.plan, name: spec.name, why: catalog.prediction.why };
  if (entry === undefined) return { ...cell, result: null };
  if (!isDeepStrictEqual(entry.record.cell.prediction, catalog.prediction)) throw new Error(`${catalog.name}: the prediction of the record is not the prediction of the catalog`);
  const reading = read(entry);
  const readings = reading.measured.flatMap((run) => {
    if (run.void !== null) return [];
    if (run.egress === undefined) throw new Error(`${catalog.name}: env ${run.environment} run ${run.index} has no reading of the qdisc`);
    return [run.egress];
  });
  const result: QueueResult = {
    decision: reading.verdict.decision,
    counted: reading.verdict.counted,
    voided: reading.verdict.voided,
    why: whyOf(reading),
    voids: voidsOf(reading.measured.flatMap((run) => (run.void === null ? [] : [run.void]))),
    terms: egressTermsOf(spec, law, readings),
    first: entry.first,
  };
  return { ...cell, result };
});

const records = [...found.values()].map((entry) => entry.record);
const date = dateOf(records.map((record) => record.at.ended));
const copy: QueueCopy & { readonly source: string } = {
  source: "the raw records of the runners of GitHub, judged again by the harness. A re-run replaces the first run of its cell",
  ranAt: date,
  ...commitOf(records),
  workflows: workflowsOf(folders),
  kernel: runner.kernel,
  hz: runner.hz,
  cells,
};
const out = fileURLToPath(new URL(`../src/data/egress-${date}.json`, import.meta.url));
writeFileSync(out, stringify(copy));
const judged = cells.flatMap((cell) => (cell.result === null ? [] : [cell.result]));
process.stdout.write(`${judged.length} of ${cells.length} cells, ${judged.filter((result) => result.decision === "holds").length} hold: ${out}\n`);
