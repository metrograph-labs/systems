// The export of the memory cells for the site: src/data/memory-<date>.json.
//
//   pnpm exec tsx packages/site/scripts/memory.ts <folder>...
//
// The cells MEM.1 to MEM.5 grow programs in a cgroup with a limit. Each folder is the output of one shard of the
// workflow Cells on a runner of GitHub. It holds the raw record of each cell, summary.ndjson and runner.txt. The
// script reads each record again with the code of the harness (`judge`), and it stops when that verdict disagrees
// with summary.ndjson. It also stops when a prediction disagrees with the catalog at the HZ of the runner. A cell
// with no record keeps its place in the copy, with no result. The copy keeps no address, container or path.
//
// The page of the memory takes the newest file src/data/memory-<date>.json. Thus a new copy needs no change of
// the page.

import { exportLimits } from "./limit-export.ts";
import { memoryStudy } from "./memory-study.ts";

await exportLimits(
  "memory",
  async () => memoryStudy(await import("../../cells/src/memory.ts")),
  (date) => new URL(`../src/data/memory-${date}.json`, import.meta.url),
);
