// The worker thread of the liveness check. It has its own event loop, so a blocked event loop of the service does not stop it.
//
// - The worker writes each line straight to the log file, or to file descriptor 2. A line that goes through the main
//   thread does not come out while the main thread is blocked.
// - At the end it stops the whole process with SIGKILL. A blocked main thread cannot do a stop in stages.

import { appendFileSync, writeSync } from "node:fs";
import { workerData } from "node:worker_threads";
import { platformClock } from "../clock.ts";
import { endFileOf, type LivenessWorkerData, startProbe, writeLastEnd } from "./probe.ts";

const data = workerData as LivenessWorkerData;
const flag = new Int32Array(data.state);

const write = (line: string): void => {
  const text = `${new Date().toISOString()} ${line}\n`;
  try {
    if (data.logFile) appendFileSync(data.logFile, text);
    else writeSync(2, text);
  } catch {
    // a log that cannot write does not stop the probe
  }
};

startProbe({
  url: data.url,
  rules: data.rules,
  owner: data.owner,
  running: () => Atomics.load(flag, 0) === 1,
  log: write,
  // the record of the end lets the next process name it in its start line
  record: (end) => {
    if (data.logFile) writeLastEnd(endFileOf(data.logFile), end);
  },
  end: () => process.kill(process.pid, "SIGKILL"),
  // the timers keep the event loop of the worker alive; the main thread unrefs the worker, so the process can still end
  clock: platformClock({ unref: false }),
});
