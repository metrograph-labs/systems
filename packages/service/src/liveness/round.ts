// The worker thread of `watchRounds`. It has its own event loop, so a round that blocks the main thread does not stop it.
//
// The main thread writes the start of a round into shared memory, in nanoseconds of `process.hrtime`. That clock is one
// clock for all threads. A round past its limit ends the process with SIGKILL, because a blocked main thread cannot stop
// in stages. The line goes straight to its file or its file descriptor.

import { appendFileSync, writeSync } from "node:fs";
import { workerData } from "node:worker_threads";
import { type RoundWorkerData, roundLine } from "./rounds.ts";

const { state, limitMs, checkMs, name, logFile, fd } = workerData as RoundWorkerData;
const start = new BigInt64Array(state);

setInterval(() => {
  const began = Atomics.load(start, 0);
  if (began === 0n) return;
  const ranMs = Number(process.hrtime.bigint() - began) / 1e6;
  if (ranMs <= limitMs) return;
  const line = `${roundLine(name, new Date(Date.now() - ranMs), limitMs, process.pid)}\n`;
  try {
    if (logFile === null) writeSync(fd, line);
    else appendFileSync(logFile, line);
  } catch {
    // a log that cannot write does not keep the process
  }
  process.kill(process.pid, "SIGKILL");
}, checkMs);
