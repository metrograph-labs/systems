// A small program for the process test of `watchRounds` (src/liveness-rounds.test.ts). It does rounds with a short limit.
//
// - `block`: the second round blocks the event loop for 20 s. The watch must end the process before that.
// - `calm`: each round is short, and the time between two rounds is longer than the limit. The process ends by itself.
//
// Usage: `node rounds.ts <block|calm> [log file]`. With no log file, the line goes to the standard error.

import { setTimeout as sleep } from "node:timers/promises";
import { watchRounds } from "../../src/liveness.ts";

const [mode, logFile] = process.argv.slice(2);
const watch = watchRounds({ name: "sweep", limitMs: 400, checkMs: 20, logFile });
await watch.round(() => sleep(10));
if (mode === "block") {
  await watch.round(() => {
    const end = Date.now() + 20_000;
    while (Date.now() < end) {
      // the block of the event loop
    }
  });
  process.exit(3);
}
// a round that fails ends its limit too
await watch.round(() => Promise.reject(new Error("a bad round"))).catch(() => undefined);
await sleep(1000);
// the worker does not keep the process alive, thus the process ends with no stop
