import type { Cell, LoadPrediction, LoadWindow, Target } from "@mark1russell7/harness";
import type { Profile } from "@mark1russell7/rigor-chaos";
import { constant, spike } from "@mark1russell7/rigor-chaos";
import { ms, q, s } from "../catalog.ts";
import type { Terms } from "../stability.ts";
import { SET_NAME } from "./cells.ts";
import { INITIATE, MONGO_ONE, SERVER_ARGS } from "./harness.ts";

/**
 * These cells are a metastable failure on MongoDB (SYS-70), after Huang and others (OSDI 2022). A
 * trigger pushes the system over its capacity. The trigger stops, and the tries of the clients keep
 * the system over its capacity.
 *
 * The server has a CPU quota, and each request is a scan that costs CPU time. The client scales the
 * scan until the server gives C requests each second, thus C is a term and not a fact of the runner.
 * A request does up to k tries of T seconds each, with no pause between them.
 *
 * The law. While the server is down, each request does its k tries, thus L arrivals each second are
 * L · k tries each second. Each try stays for T, thus L · k · T tries share the CPU. Each one gets
 * T · C / (L · k · T) = C / (L · k) of a scan before its client gives up. With L · k > C, no try
 * ends in time. The server then does work that no client waits for, and it stays down. With
 * L · k < C, each try ends in time, and the system comes back. It is Theorem 2 with wL = k and wC = 1.
 *
 * The client gives up through an `AbortSignal`, and `maxTimeMS` stops that scan on the server at the
 * same limit. The work that the scan did before that time is lost, and the law needs no more than
 * that. The option `timeoutMS` has no effect since the driver 7.8.0.
 */

/** This number is C: the scans that the server does each second at its CPU quota. */
export const CAPACITY = 5;

/** This number is the CPU quota of the server, in CPUs. */
const CPUS = 0.5;

/** This count is k: the first try and 4 more tries. */
export const TRIES = 5;

/** This time is T: the time limit of one try, in s. */
export const TRY = 3;

/** These numbers are the schedule in s: the trigger starts, it ends, and the schedule ends. */
export const TRIGGER = { from: 60, to: 90, end: 500 } as const;

/** This number is the rate of the trigger, in arrivals each second: 3 times the capacity. */
export const PEAK = 3 * CAPACITY;

/** This time is the start of the last window, in s. A request that came in the trigger ends 15 s after it at most. */
export const AFTER = 200;

/** This count is the documents of the collection. The scan of a fast machine reads more of them than the scan of a slow one. */
const DOCUMENTS = 500_000;

/** This command writes the documents of the scan. The field v is 0, and a scan finds v = 1 in no document. */
const DATA: readonly string[] = [
  "sh",
  "-c",
  `mongosh --quiet --norc "mongodb://127.0.0.1:27017/?directConnection=true" --eval 'const c = db.getSiblingDB("cells").scan; for (let at = 0; at < ${DOCUMENTS}; at += 10000) c.insertMany(Array.from({ length: 10000 }, (_, i) => ({ _id: at + i, v: 0 })), { ordered: false, writeConcern: { w: 1 } })'`,
];

/** This target is a replica set of one member with a CPU quota. The log of slow commands is off, because each scan is slow. */
const TARGET: Target = {
  ...MONGO_ONE,
  command: ["sh", "-c", `mongod --replSet ${SET_NAME} --bind_ip_all --slowms 100000 ${SERVER_ARGS.join(" ")} & echo $! > /tmp/server.pid; while :; do sleep 3600; done`],
  limits: { cpus: CPUS },
};

/** This function gives the terms of Theorem 2 of a cell, while its trigger holds the system down. */
export const termsOf = (load: number, tries: number): Terms => ({ load, capacity: CAPACITY, wL: tries, wC: 1 });

/** This function gives the profile of a cell: a fixed rate, with or without the trigger. */
export const profileOf = (load: number, trigger: boolean): Profile =>
  trigger
    ? spike(load, PEAK, { before: TRIGGER.from * 1000, width: (TRIGGER.to - TRIGGER.from) * 1000, after: (TRIGGER.end - TRIGGER.to) * 1000 })
    : constant(load, TRIGGER.end * 1000);

/** These limits are the two states of the system in the last window: it serves, or it is down. */
const SERVES: LoadWindow["failures"] = { most: 0.05 };
const DOWN: LoadWindow["failures"] = { least: 0.5 };

/** This record is one cell in the terms of the law. */
export interface MetastableSpec {
  readonly label: string;
  /** This number is L, in arrivals each second. */
  readonly load: number;
  readonly tries: number;
  readonly trigger: boolean;
  /** This flag tells the state that the law gives for the last window. */
  readonly down: boolean;
  readonly why: string;
}

/** These are the four cells. Each one differs from `MS.loop` in one term, and only `MS.loop` stays down. */
export const METASTABLE_SPECS: readonly MetastableSpec[] = [
  { label: "loop", load: 3, tries: TRIES, trigger: true, down: true, why: "the tries are 3 times the capacity, thus they hold the server down after the trigger stops" },
  { label: "below", load: 0.5, tries: TRIES, trigger: true, down: false, why: "the tries are half of the capacity, thus the server comes back after the trigger" },
  { label: "once", load: 3, tries: 1, trigger: true, down: false, why: "with one try, the load after the trigger is 0.6 of the capacity, thus the server comes back" },
  { label: "quiet", load: 3, tries: TRIES, trigger: false, down: false, why: "with no trigger, each first try ends in time and no second try starts" },
];

/** This function gives the harness cell of a spec. */
const cellOf = (spec: MetastableSpec): Cell => {
  const trigger = spec.trigger ? `${PEAK} each second from ${TRIGGER.from} s to ${TRIGGER.to} s` : "no trigger";
  const before: LoadWindow = { from: s(0), to: s(TRIGGER.from), failures: SERVES };
  const last: LoadWindow = { from: s(AFTER), to: s(TRIGGER.end), failures: spec.down ? DOWN : SERVES };
  // a run at a low rate has few arrivals before the trigger, thus only the last window judges it
  const load: LoadPrediction = { lag: ms(250), bands: [], windows: spec.load * TRIGGER.from * 4 >= 200 ? [before, last] : [last] };
  return {
    name: `MS.${spec.label}, ${spec.load} scans each second at a capacity of ${CAPACITY}, up to ${spec.tries} ${spec.tries === 1 ? "try" : "tries"} of ${TRY} s, ${trigger}`,
    target: TARGET,
    targetSetup: [INITIATE, DATA],
    fault: "none",
    sysctls: {},
    probe: {
      mode: "schedule",
      keepalive: false,
      plan: { profile: profileOf(spec.load, spec.trigger), options: { arrivals: "uniform" } },
      driver: { name: "mongodb-load", set: SET_NAME, attempts: spec.tries, timeout: s(TRY), capacity: CAPACITY, documents: DOCUMENTS },
    },
    // the schedule, the last tries and up to 5 rounds of the calibration
    prediction: { detects: null, window: q(620), why: spec.why, load },
    runs: 4,
    environments: 2,
    concurrency: 1,
  };
};

/** These are the cells of the metastable failure. */
export const METASTABLE_CELLS: readonly Cell[] = METASTABLE_SPECS.map(cellOf);

/** This record is the end of one request of the model: its planned time in s, and if a try ended in time. */
export interface ModelRequest {
  readonly planned: number;
  readonly served: boolean;
}

/**
 * This function is the model of the law. It is a server that divides C between the tries in it, and
 * clients with up to `tries` tries of `limit` s each. Each time is in s. Each try has the same work
 * and the same limit. Thus the oldest try is the first one to end and the first one to give up.
 */
export const model = (times: readonly number[], options: { readonly capacity: number; readonly tries: number; readonly limit: number }): readonly ModelRequest[] => {
  const { capacity, tries, limit } = options;
  const served = times.map(() => false);
  const queue: { readonly request: number; readonly tried: number; readonly start: number; readonly goal: number }[] = [];
  let head = 0;
  let next = 0;
  let now = 0;
  // the work that each try in the server got since the start, in scans
  let share = 0;
  while (next < times.length || head < queue.length) {
    const oldest = queue[head];
    const count = queue.length - head;
    const arrives = times[next] ?? Infinity;
    const ends = oldest === undefined ? Infinity : now + ((oldest.goal - share) * count) / capacity;
    const quits = oldest === undefined ? Infinity : oldest.start + limit;
    const at = Math.min(arrives, ends, quits);
    if (count > 0) share += ((at - now) * capacity) / count;
    now = at;
    if (oldest !== undefined && ends <= quits && ends <= arrives) {
      served[oldest.request] = true;
      head += 1;
    } else if (oldest !== undefined && quits <= arrives) {
      head += 1;
      if (oldest.tried < tries) queue.push({ request: oldest.request, tried: oldest.tried + 1, start: now, goal: share + 1 });
    } else {
      queue.push({ request: next, tried: 1, start: now, goal: share + 1 });
      next += 1;
    }
  }
  return times.map((planned, request) => ({ planned, served: served[request] === true }));
};
