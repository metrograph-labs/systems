// @mark1russell7/service/liveness: a check that ends a process that hangs, so its service manager can start it again.
//
// A process whose event loop is blocked keeps its process ID. Thus a check of the process ID cannot find the hang. This
// check finds it over HTTP:
//
// - A worker thread of the process sends a probe to the liveness address of the service, with a time limit. The worker has
//   its own event loop, so a blocked event loop of the service does not stop the probe.
// - The probe is the heartbeat of `@mark1russell7/service/heartbeat`. With `LIVENESS_RULES`, it finds a hang in 70 s or less.
// - A miss counts only while the lifecycle runs. A stop closes the listener first, and the probe must not end a service in
//   its drain. The main thread writes the state into shared memory each second.
// - A new process has a start grace: no miss counts before its first answer.
// - After the last miss the worker writes one log line and a record of the end, and then it ends the process. The next
//   process names the record in its start line.
// - The main thread writes a heartbeat line into the log each minute. A hang shows as a gap after the last line.
//
// Start the check only under a service manager, for example systemd: only a manager starts the process again.

import { Worker } from "node:worker_threads";
import { type Clock, realClock } from "./clock.ts";
import { durationWords, endFileOf, heartbeatLine, LIVENESS_RULES, livenessDetectionMs, type LivenessRules, type LivenessWorkerData, readLastEnd, startLine } from "./liveness/probe.ts";
import { ROUND_LIMIT_MS, type RoundWorkerData } from "./liveness/rounds.ts";
import { loop, type LoopOptions, pollSchedule, type Round, type Schedule } from "./loop.ts";

export type { HeartbeatFacts, LivenessEnd, LivenessEndReason, LivenessRules, LivenessWorkerData, Probe, ProbeParts } from "./liveness/probe.ts";
export {
  durationWords,
  endFileOf,
  heartbeatLine,
  LIVENESS_RULES,
  livenessDetectionMs,
  livenessUrl,
  pingLiveness,
  readLastEnd,
  startLine,
  startProbe,
  writeLastEnd,
} from "./liveness/probe.ts";
export { ROUND_LIMIT_MS, roundLine } from "./liveness/rounds.ts";

/** This number is the default interval of the heartbeat line in the log, in ms. */
export const HEARTBEAT_LINE_MS = 60_000;

/** This number is the default interval of the write of the lifecycle state into shared memory, in ms. */
export const STATE_WRITE_MS = 1000;

/** These options start the liveness check. */
export interface LivenessOptions {
  /** This address answers 200 while the event loop of the service turns (`livenessUrl`). */
  readonly url: string;
  /** This path is the log file of the service. The worker writes its lines into it. With null, it writes to the standard error stream. */
  readonly logFile: string | null;
  readonly log: (line: string) => void;
  /** This function tells if the lifecycle of the service runs. */
  readonly running: () => boolean;
  readonly inFlight?: (() => number) | undefined;
  /** This function gives more words for the end of each heartbeat line, for example the counts of a cache. */
  readonly more?: (() => string) | undefined;
  readonly rules?: LivenessRules | undefined;
  readonly heartbeatMs?: number | undefined;
  /** This time is the interval of the write of the lifecycle state. The default is `STATE_WRITE_MS`. */
  readonly stateMs?: number | undefined;
  /** This clock is the clock of the two loops of the main thread. The default is `realClock`. */
  readonly clock?: Clock | undefined;
  /** This noun names the program in the lines and in the names of the loops, for example `site`. The default is `service`. */
  readonly owner?: string | undefined;
  /** These functions get the records of the two loops. Give `loopMetrics()` of the entry `/otel`. */
  readonly metrics?: Pick<LoopOptions, "record" | "onTransition"> | undefined;
  /** This function puts each round of the heartbeat line in a span. Give `tracedRound` of the entry `/otel` with a name. */
  readonly traced?: ((round: Round) => Round) | undefined;
}

/** This handle is a liveness check that runs. */
export interface Liveness {
  readonly worker: Worker;
  /** This method ends the worker and the loops. */
  stop(): Promise<void>;
}

// from `start`, with no jitter, no backoff and one lane; the timers do not keep the process alive
const each = (ms: number): Schedule => {
  const period = { value: ms, unit: "ms" } as const;
  return pollSchedule({ interval: period, jitter: 0, timeout: period }, { first: period, hold: false });
};

// the worker is a file of its own: TypeScript in the source of the package, and JavaScript in its build
const workerModule = (file: "worker" | "round"): URL => new URL(`./liveness/${file}${import.meta.url.endsWith(".ts") ? ".ts" : ".js"}`, import.meta.url);

/**
 * This function starts the liveness check. The check has the worker of the probe, the write of the lifecycle state and the
 * heartbeat line. The timers and the worker do not keep the process alive.
 */
export const startLiveness = (options: LivenessOptions): Liveness => {
  const { url, logFile, log, running, inFlight = () => 0, more, rules = LIVENESS_RULES, heartbeatMs = HEARTBEAT_LINE_MS, stateMs = STATE_WRITE_MS, clock = realClock, owner = "service" } = options;
  const traced = options.traced ?? ((round: Round): Round => round);
  const state = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
  const flag = new Int32Array(state);
  const write = (): void => void Atomics.store(flag, 0, running() ? 1 : 0);
  write();
  const data: LivenessWorkerData = { url, logFile, state, rules, owner };
  const worker = new Worker(workerModule("worker"), { workerData: data });
  worker.unref();
  worker.on("error", (error) => log(`liveness: the worker of the probe stopped: ${error instanceof Error ? error.message : String(error)}`));
  const stateLoop = loop(each(stateMs), write, { ...options.metrics, name: `${owner} liveness state`, clock });
  // The delay of a line is from one period after the last line, so a hang of the event loop shows its whole length in the next line.
  let due = clock.now() + heartbeatMs;
  const line: Round = () => {
    const at = clock.now();
    const memory = process.memoryUsage();
    log(heartbeatLine({ upS: process.uptime(), rssBytes: memory.rss, heapBytes: memory.heapUsed, inFlight: inFlight(), lateMs: at - due, more: more?.() }));
    due = at + heartbeatMs;
  };
  const lineLoop = loop(each(heartbeatMs), traced(line), { ...options.metrics, name: `${owner} heartbeat line`, clock });
  stateLoop.start();
  lineLoop.start();
  const startedAt = new Date(Date.now() - process.uptime() * 1000);
  log(startLine(process.pid, startedAt, logFile ? readLastEnd(endFileOf(logFile)) : null, owner));
  log(
    `liveness: a worker sends a probe to ${url} each ${durationWords(rules.intervalMs)}. After ${rules.misses} failed probes in sequence the ${owner} ends, and its service manager starts it again. Before the first answer, a miss counts only after ${durationWords(rules.startGraceMs ?? 0)}. The most time to find a hang is ${durationWords(livenessDetectionMs(rules))}.`,
  );
  return {
    worker,
    stop: async () => {
      await Promise.all([stateLoop.stop(), lineLoop.stop()]).catch(() => undefined);
      Atomics.store(flag, 0, 0);
      await worker.terminate();
    },
  };
};

/** These options watch the rounds of a program. */
export interface RoundWatchOptions {
  /** This name starts the line, for example `sweep`. */
  readonly name: string;
  /** This time is the limit of one round, in ms. The default is `ROUND_LIMIT_MS`. Give a time far above a normal round. */
  readonly limitMs?: number | undefined;
  /** This time is the interval of the reads of the worker, in ms. The default is 5000. */
  readonly checkMs?: number | undefined;
  /** This path is the file of the line. With no path, the line goes to `fd`. */
  readonly logFile?: string | undefined;
  /** This number is the file descriptor of the line: 1 is the standard output, and 2 is the standard error. The default is 2. */
  readonly fd?: 1 | 2 | undefined;
}

/** This handle limits the time of each round. */
export interface RoundWatch {
  /** This method does one round. The limit counts from its start to its end, also when the round fails. */
  readonly round: <T>(work: () => T | PromiseLike<T>) => Promise<T>;
  /** This method ends the worker. */
  readonly stop: () => Promise<void>;
}

/**
 * This function limits the time of each round of a program that has no liveness address, for example a watch on a terminal.
 * A timer of the main thread cannot fire while a synchronous call blocks that thread. Thus a worker thread keeps the time.
 *
 * A round past its limit ends the process with SIGKILL, after one line. Use it only when something starts the program
 * again. Rounds do not overlap: a second round in a round is an error. The worker does not keep the process alive.
 */
export const watchRounds = ({ name, limitMs = ROUND_LIMIT_MS, checkMs = 5000, logFile, fd = 2 }: RoundWatchOptions): RoundWatch => {
  if (!(limitMs > 0) || !(checkMs > 0)) throw new Error("the limit of a round and the interval of its check are above 0");
  const state = new SharedArrayBuffer(BigInt64Array.BYTES_PER_ELEMENT);
  const start = new BigInt64Array(state);
  const data: RoundWorkerData = { state, limitMs, checkMs, name, logFile: logFile ?? null, fd };
  const worker = new Worker(workerModule("round"), { workerData: data });
  worker.unref();
  return {
    round: async (work) => {
      if (Atomics.compareExchange(start, 0, 0n, process.hrtime.bigint()) !== 0n) throw new Error(`${name}: a round started in a round`);
      try {
        return await work();
      } finally {
        Atomics.store(start, 0, 0n);
      }
    },
    stop: async () => void (await worker.terminate()),
  };
};
