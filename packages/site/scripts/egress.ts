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

import { egressStudy } from "./egress-study.ts";
import { exportLimits } from "./limit-export.ts";

await exportLimits(
  "egress",
  async () => egressStudy(await import("../../cells/src/egress.ts")),
  (date) => new URL(`../src/data/egress-${date}.json`, import.meta.url),
);
