// The step "The studies of the week" of the workflow Studies: one line of JSON for each workflow that it starts, with
// the inputs of the dispatch (own-refresh.ts). A week with no study gives no line.
//
//   pnpm exec tsx packages/cells/src/own-refresh-cli.ts [<selection>]
//
// With a selection, for example refresh-mesh, the script gives the start of that study in any week.

import { startsOf } from "./own-refresh.ts";

for (const start of startsOf(new Date(), process.argv[2])) process.stdout.write(`${JSON.stringify(start)}\n`);
