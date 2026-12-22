// The metrics of the worker pools and of the parts that start again. This file has the registry of the pools and the
// instruments of one meter. It imports only the types of the API of OpenTelemetry, thus the entries `/channel` and `/host`
// load no package for it. `run()` gives the instruments of its meter to this file for the time of the service. Thus an app
// on the runner gets these metrics with no code.

import type { Attributes, Meter, ObservableResult } from "@opentelemetry/api";

/** This reading is the state of a pool at one time. */
export interface PoolReading {
  /** This count is the number of jobs that wait for a worker, or undefined when the pool cannot know it. */
  readonly waiting?: number | undefined;
  /** This count is the number of jobs that the workers do at this time. */
  readonly active: number;
  /** This count is the most jobs that the pool does at one time, or undefined for a pool with no bound. */
  readonly size?: number | undefined;
}

/** This record is the end of one job of a pool. The times are in milliseconds. */
export interface PoolJob {
  /** This time is the wait of the job for a worker, or undefined when the pool cannot know it. */
  readonly waited?: number | undefined;
  readonly took: number;
  /** This text tells how the job ended: `done`, `failed`, `refused` or `cut`. */
  readonly outcome: string;
  /** This text is the kind of the failure: the value of `error.type`. */
  readonly errorType?: string | undefined;
}

/** This record tells that a supervisor starts a part again. */
export interface PartRestart {
  /** This name is the name of the group of the part. */
  readonly group: string;
  /** This name is the name of the part in its group. */
  readonly part: string;
  /** This text tells why the part starts again: `exit`, `not ready`, `not alive`, `start failed` or `held`. */
  readonly cause: string;
}

/** The runner metrics take the ends of the jobs of the pools and the restarts of the parts. */
export interface RunnerMetrics {
  /** This method records the end of a job of a pool. */
  readonly job: (pool: string, job: PoolJob) => void;
  /** This method records a restart of a part. */
  readonly restart: (restart: PartRestart) => void;
  /** This method ends the reads of the pools at each collection. */
  readonly stop: () => void;
}

/** These bounds of the buckets are in seconds. A job waits less than its work takes in a pool that has room. */
export const POOL_BOUNDS: readonly number[] = [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 300];

interface Pool {
  readonly name: string;
  readonly read: () => PoolReading;
}

// The pools of the process. A pool that nobody holds goes, thus this list does not keep it alive.
const pools = new Set<WeakRef<Pool>>();
let pruneAt = 64;

/** This function gives each pool that lives, and drops the others from the list. */
const alive = (): Pool[] => {
  const found: Pool[] = [];
  for (const ref of pools) {
    const pool = ref.deref();
    if (pool === undefined) pools.delete(ref);
    else found.push(pool);
  }
  return found;
};

/**
 * This function adds a pool to the reads of each collection. The caller holds the result for the life of the pool: the
 * list does not keep the pool alive. `leave()` removes the pool.
 */
export const watchPool = (name: string, read: () => PoolReading): { readonly leave: () => void } => {
  const pool: Pool = { name, read };
  const ref = new WeakRef(pool);
  pools.add(ref);
  if (pools.size > pruneAt) pruneAt = Math.max(64, 2 * alive().length);
  return {
    leave: () => {
      // the closure holds the pool, thus the reference of the caller keeps it in the list
      if (ref.deref() === pool) pools.delete(ref);
    },
  };
};

/** This function gives the sum of the readings of the pools with one name. Two pools can have the same name. */
const readings = (): Map<string, PoolReading> => {
  const sums = new Map<string, PoolReading>();
  const add = (a: number | undefined, b: number | undefined): number | undefined => (a === undefined ? b : b === undefined ? a : a + b);
  for (const { name, read } of alive()) {
    let now: PoolReading;
    try {
      now = read();
    } catch {
      // a queue that cannot give its count loses this reading only: the other pools keep theirs
      continue;
    }
    const sum = sums.get(name);
    sums.set(name, sum === undefined ? now : { waiting: add(sum.waiting, now.waiting), active: sum.active + now.active, size: add(sum.size, now.size) });
  }
  return sums;
};

const SECOND = 1000;

/**
 * This function makes the instruments of the pools and of the parts on a meter. Each time is in seconds.
 *
 * - `pool.queue.length`, `pool.jobs.active` and `pool.size` are gauges of each pool, with `pool.name`. The pools with one
 *   name give their sum. A pool that cannot know its queue gives no `pool.queue.length`.
 * - `pool.wait.duration` and `pool.job.duration` are histograms of each job, with `pool.name`. The second one also has
 *   `pool.job.outcome`, and `error.type` for a failure.
 * - `service.part.restarts` counts each start again, with `service.part.group`, `service.part.name` and
 *   `service.part.restart.cause`.
 */
export const runnerInstruments = (meter: Meter): RunnerMetrics => {
  const wait = meter.createHistogram("pool.wait.duration", {
    unit: "s",
    description: "The wait of a job for a worker of its pool.",
    advice: { explicitBucketBoundaries: [...POOL_BOUNDS] },
  });
  const took = meter.createHistogram("pool.job.duration", {
    unit: "s",
    description: "The time that a worker took for a job.",
    advice: { explicitBucketBoundaries: [...POOL_BOUNDS] },
  });
  const restarts = meter.createCounter("service.part.restarts", { unit: "{restart}", description: "The parts that a supervisor started again, by the cause." });
  const length = meter.createObservableGauge("pool.queue.length", { unit: "{job}", description: "The jobs that wait for a worker." });
  const active = meter.createObservableGauge("pool.jobs.active", { unit: "{job}", description: "The jobs that the workers do at this time." });
  const size = meter.createObservableGauge("pool.size", { unit: "{job}", description: "The most jobs that a pool does at one time." });
  const gauges = [
    [length, "waiting"],
    [active, "active"],
    [size, "size"],
  ] as const;
  const callbacks = gauges.map(([gauge, field]) => {
    const read = (result: ObservableResult): void => {
      for (const [name, reading] of readings()) {
        const value = reading[field];
        if (value !== undefined) result.observe(value, { "pool.name": name });
      }
    };
    gauge.addCallback(read);
    return () => gauge.removeCallback(read);
  });
  return {
    job: (pool, job) => {
      const on: Attributes = { "pool.name": pool };
      if (job.waited !== undefined) wait.record(Math.max(0, job.waited) / SECOND, on);
      took.record(Math.max(0, job.took) / SECOND, {
        ...on,
        "pool.job.outcome": job.outcome,
        ...(job.errorType === undefined ? {} : { "error.type": job.errorType }),
      });
    },
    restart: ({ group, part, cause }) =>
      restarts.add(1, { "service.part.group": group, "service.part.name": part, "service.part.restart.cause": cause }),
    stop: () => {
      for (const remove of callbacks) remove();
    },
  };
};

let current: RunnerMetrics | undefined;

/** This function gives the metrics of the service that runs in this process, or undefined outside `run()`. */
export const runnerMetrics = (): RunnerMetrics | undefined => current;

/**
 * This function makes these metrics the metrics of the process, and gives the function that ends them. The last service
 * that starts wins, because two services of one process use one meter. The end of an earlier service changes nothing.
 */
export const useRunnerMetrics = (metrics: RunnerMetrics): (() => void) => {
  current?.stop();
  current = metrics;
  return () => {
    if (current !== metrics) return;
    metrics.stop();
    current = undefined;
  };
};
