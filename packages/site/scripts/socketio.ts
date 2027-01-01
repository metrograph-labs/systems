// The export of the Socket.IO cells for the site: src/data/socketio-<date>.json.
//
//   pnpm exec tsx packages/site/scripts/socketio.ts <folder>...
//
// The cells SIO cut, freeze or stall the connection of a Socket.IO client and its server. Each folder is the output of
// one shard of the workflow Cells on a runner of GitHub. It holds the raw record of each cell, summary.ndjson and
// runner.txt. The script reads each record again with the code of the harness (`judge`), and it stops when that
// verdict disagrees with summary.ndjson. It also stops when a prediction disagrees with the catalog. A cell with
// no record keeps its place in the copy, with no result. The copy keeps no address, container, namespace or path.
//
// The page of Socket.IO takes the newest file src/data/socketio-<date>.json. Thus a new copy needs no change of
// the page.

import { exportLimits } from "./limit-export.ts";
import { socketIoStudy } from "./socketio-study.ts";

await exportLimits(
  "socketio",
  async () => socketIoStudy(await import("../../cells/src/socketio.ts")),
  (date) => new URL(`../src/data/socketio-${date}.json`, import.meta.url),
);
