// A small service for the process test of the liveness check (src/liveness.test.ts). It has an HTTP server with the
// liveness address, and the liveness check with short rules. Then it does one of three things:
//
// - `block`: after the first answer to a probe, it blocks its event loop for 20 s. The probe must end the process before that.
// - `drain`: it closes its listener while its lifecycle does not run, as a stop does. The probe must not end the process.
// - `calm`: it answers each probe. The probe must not end the process.
//
// Usage: `node process.ts <block|drain|calm> <log file>`. The exit code is 0 after `drain` and `calm`, and 3 when a block
// ends by itself. Node strips the types of the source of the service, thus the process needs no build.

import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { startLiveness } from "../../src/liveness.ts";

const [mode, logFile] = process.argv.slice(2);
if (!logFile || (mode !== "block" && mode !== "drain" && mode !== "calm")) throw new Error("usage: process.ts <block|drain|calm> <log file>");
const file = logFile;
const log = (line: string): void => appendFileSync(file, `${new Date().toISOString()} ${line}\n`);

let running = true;
// the block starts after the first answer, so the worker has a last answer, and the end line names its time
let block: (() => void) | null = null;
const server = createServer((request, response) => {
  const probe = request.url === "/_probes/liveness";
  response.statusCode = probe ? 200 : 404;
  response.end();
  if (probe && block !== null) {
    const start = block;
    block = null;
    setTimeout(start, 150);
  }
});
server.listen(0, "127.0.0.1", () => {
  const { port } = server.address() as AddressInfo;
  const liveness = startLiveness({
    url: `http://127.0.0.1:${port}/_probes/liveness`,
    logFile: file,
    log,
    running: () => running,
    // the first probe of a new worker on a CI runner can take more than 100 ms; a limit of 1 s keeps a slow start from a miss
    rules: { intervalMs: 100, timeoutMs: 1000, misses: 2 },
    heartbeatMs: 100,
    stateMs: 10,
  });
  const done = (): void => {
    void liveness.stop().then(() => {
      server.close();
      log("fixture: the end");
      process.exit(0);
    });
  };
  if (mode === "block") {
    block = () => {
      log("fixture: the event loop blocks now");
      const end = Date.now() + 20_000;
      while (Date.now() < end) {
        // the block of the event loop
      }
      log("fixture: the block ended, and the probe did not end the process");
      process.exit(3);
    };
    return;
  }
  setTimeout(() => {
    if (mode === "drain") {
      running = false;
      setTimeout(() => {
        server.close();
        log("fixture: the listener is closed");
        setTimeout(done, 800);
      }, 50);
    } else {
      setTimeout(done, 800);
    }
  }, 450);
});
