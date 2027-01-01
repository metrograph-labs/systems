import { fileURLToPath } from "node:url";
import type { Cell, LineCount, Prediction, Target } from "@mark1russell7/harness";
import { ms, s } from "./catalog.ts";
import { NODE_IMAGE } from "./http/cells.ts";

/**
 * This module holds the failover cells of an event log on two hosts. They measure the events that a
 * failover loses, and the time in which the log accepts no event. The subject is
 * `openReplicatedLog` of `@procedures/eventlog`, with a SQLite file on each host.
 *
 * The law comes from the source of the package (src/replica.ts of version 0.77.0):
 * - An append writes the file of the primary, then it sends the new rows to the replica. An event of
 *   a type with the durability `replica` has its answer only when the replica has the event. Thus a
 *   failover loses no such event.
 * - An event of a type with the durability `file` has its answer before the replica has it. Thus a
 *   failover loses each one that did not go to the replica.
 * - A replica that gives no answer makes the append an error, `REPLICA_UNAVAILABLE`. The writer sends
 *   the event again, and the id of the event makes the second send a duplicate. Thus no event comes
 *   two times.
 * - `promote` raises the epoch. The old primary learns of it only from an answer of the replica. Thus
 *   its first append of a type `file` after the failover has an answer, and the event is lost. Each
 *   later append gets `FENCED`.
 *
 * The package starts no failover by itself: a person or a watch decides it. Thus the time without a
 * primary is the time of the watch. The watch of this lab asks for the state each `period`, and it
 * moves the log after `misses` calls with no answer:
 * - A stop at a random time of a period gives `misses - 1` periods to `misses` periods.
 * - A frozen host accepts the connection and gives no answer. Thus each miss comes one `timeout`
 *   later than the miss of a stopped process, which refuses the connection at once.
 * - The writer waits for `retry` between two sends. Thus its first answer comes up to one `retry`
 *   after the failover. In the cell of the frozen host, the writer starts again at the failover.
 *
 * A failover needs three hosts. After it, an event of a type `replica` needs a new replica. Thus the
 * log accepts no such event until a third host is the replica.
 */

/** This folder is the build context of the target: its Dockerfile, its lockfile and its programs. */
const CONTEXT = fileURLToPath(new URL("../targets/eventlog-pair/", import.meta.url));

/** These are the files of the build context. */
const FILES = ["Dockerfile", "package.json", "npm-lock.json", "pair.ts", "host.ts"];

/** This port is the port of the program of the target. */
const PORT = 8080;

/** This count is the runs of a failover cell, as for the other count cells. */
const PAIR_RUNS = 4;

/** This time is the margin for the start of the new primary, its first append and the scheduler, in ms. It has no source: it is a choice of the cells. */
export const PAIR_SLACK = 700;

/** This time is how long before the fault a call of the watch can start, and still get no answer, in ms. It is a choice of the cells. */
export const PAIR_EDGE = 20;

/** This type is the fault of a scenario: none, SIGKILL, SIGSTOP, or SIGKILL behind a relay that sends nothing on. */
export type PairKind = "control" | "kill" | "freeze" | "behind";

/** A scenario gives the fault, the events of the writer, and the times of the watch in ms. */
export interface PairScenario {
  readonly kind: PairKind;
  /** The events before the fault. */
  readonly before: number;
  /** The events after the first `before` events. */
  readonly after: number;
  /** The events of a type `file` that the first host accepts while the relay sends nothing on. */
  readonly strays: number;
  readonly period: number;
  readonly timeout: number;
  readonly misses: number;
  readonly retry: number;
  /** The longest wait of the primary for the replica. */
  readonly limit: number;
}

/** A band gives the time from the fault to the first answer of the new primary, in ms. */
export interface PairBand {
  readonly low: number;
  readonly high: number;
}

/** An old answer is what the first host says to one append that the scenario asks for. */
export interface OldAnswer {
  readonly type: "replica" | "file";
  readonly answer: "added" | "REPLICA_UNAVAILABLE" | "FENCED";
}

/** The law of a scenario is each line that the program prints. */
export interface PairLaw {
  readonly epoch: number;
  readonly failovers: number;
  readonly old: readonly OldAnswer[];
  readonly answered: number;
  readonly lostReplica: number;
  readonly lostFile: number;
}

/** This function gives the band of the first answer after the fault. The control has no fault, thus it has the same band and no line uses it. */
export const pairBandOf = ({ kind, period, timeout, misses, retry }: PairScenario): PairBand => {
  const late = kind === "freeze" ? timeout : 0;
  const wait = kind === "freeze" ? 0 : retry;
  return { low: (misses - 1) * period + late - PAIR_EDGE, high: misses * period + late + wait + PAIR_SLACK };
};

/** This function gives the law of a scenario. */
export const pairLawOf = ({ kind, before, after, strays }: PairScenario): PairLaw => {
  const total = before + after;
  const clean = { epoch: 2, failovers: 1, old: [], answered: total, lostReplica: 0, lostFile: 0 };
  switch (kind) {
    case "control":
      return { ...clean, epoch: 1, failovers: 0 };
    case "kill":
      return clean;
    case "freeze":
      return {
        ...clean,
        old: [
          { type: "file", answer: "added" },
          { type: "replica", answer: "FENCED" },
          { type: "file", answer: "FENCED" },
        ],
        answered: total + 1,
        lostFile: 1,
      };
    case "behind":
      return {
        ...clean,
        old: [...Array.from({ length: strays }, (): OldAnswer => ({ type: "file", answer: "added" })), { type: "replica", answer: "REPLICA_UNAVAILABLE" }],
        // the refused event is one more: the writer sends it again to the new primary
        answered: total + strays + 1,
        lostFile: strays,
      };
  }
};

/** This function gives the count of each old answer, in the order of their first line. */
const oldCounts = (old: readonly OldAnswer[]): readonly LineCount[] => {
  const kinds = [...new Map(old.map((each) => [`${each.type} ${each.answer}`, each])).values()];
  return kinds.map(({ type, answer }) => ({
    what: `the appends of a type ${type} that the first host answers with ${answer}`,
    match: { ev: "old", where: { type, answer } },
    count: old.filter((each) => each.type === type && each.answer === answer).length,
  }));
};

/** This function gives the count of each line of a law with its fields, and a total for each kind. Thus an extra line is a finding. */
export const pairCountsOf = (spec: PairScenario): readonly LineCount[] => {
  const { epoch, failovers, old, answered, lostReplica, lostFile } = pairLawOf(spec);
  return [
    { what: "the failovers", match: { ev: "promoted" }, count: failovers },
    { what: "the first answer of the new primary, in its band", match: { ev: "served", where: { within: true } }, count: failovers },
    ...oldCounts(old),
    { what: "the answers of the first host", match: { ev: "old" }, count: old.length },
    { what: "the events with an answer, less the events of the primary", match: { ev: "final", where: { epoch, answered, lostReplica, lostFile, extra: 0, copied: true } }, count: 1 },
    { what: "the end of the scenario", match: { ev: "end", where: { reached: true } }, count: 1 },
    { what: "the failures of the program", match: { ev: "failed" }, count: 0 },
  ];
};

/** This function gives the target of a scenario, with the scenario and its band as its argument. */
export const pairTarget = (spec: PairScenario): Target => ({
  image: NODE_IMAGE,
  subject: { kind: "build", name: "eventlog-pair", context: CONTEXT, files: FILES },
  port: PORT,
  ready: '"ev":"listening"',
  lines: true,
  command: ["node", "/srv/pair.ts", "--port", String(PORT), "--scenario", JSON.stringify({ ...spec, ...pairBandOf(spec) })],
});

/** These are the numbers that each scenario shares: a watch with a period and a time limit of 200 ms, and five misses. */
const SHARED = { before: 50, after: 100, strays: 0, period: 200, timeout: 200, misses: 5, retry: 100, limit: 300 };

/** This time is the window of each cell in s. A scenario takes 10 s or less. */
const WINDOW = 30;

/** A spec is a scenario with its number and its name. */
export interface PairSpec {
  readonly plan: string;
  readonly name: string;
  readonly scenario: PairScenario;
}

/** These are the specs of the failover cells. */
export const PAIR_SPECS: readonly PairSpec[] = [
  {
    plan: "EF.1",
    name: "no fault: the control, the watch makes no failover, and the replica has each event of the two types",
    scenario: { ...SHARED, kind: "control" },
  },
  {
    plan: "EF.2",
    name: "the primary is killed under writes: no event that the replica confirmed is lost, and none comes two times",
    scenario: { ...SHARED, kind: "kill" },
  },
  {
    plan: "EF.3",
    name: "the primary is frozen and thaws after the failover: it accepts one event that only its file has, then the fence stops it",
    scenario: { ...SHARED, kind: "freeze" },
  },
  {
    plan: "EF.4",
    name: "the primary is cut from its replica, then killed: each event that waited only for the file is lost",
    scenario: { ...SHARED, kind: "behind", strays: 3 },
  },
];

/** This function says a law in words, for the prediction. */
const wordsOf = (spec: PairScenario): string => {
  const { epoch, failovers, answered, lostReplica, lostFile } = pairLawOf(spec);
  const { low, high } = pairBandOf(spec);
  const time = failovers === 0 ? "no failover" : `the new primary answers from ${low} to ${high} ms after the fault`;
  return `${time}, epoch ${epoch}, ${answered} events with an answer, ${lostReplica} lost of the type replica and ${lostFile} of the type file. The watch sets the time, and the durability of a type sets its loss`;
};

/** This function gives the prediction of a spec: the counts of its law. */
export const pairPrediction = (spec: PairSpec): Prediction => ({
  detects: null,
  window: s(WINDOW),
  from: "request-sent",
  why: wordsOf(spec.scenario),
  counts: pairCountsOf(spec.scenario),
});

/** This function gives the cell of a spec. */
export const pairCell = (spec: PairSpec): Cell => ({
  name: `${spec.plan} event log on two hosts, ${spec.name}`,
  target: pairTarget(spec.scenario),
  sysctls: {},
  client: "undici",
  // the hold only names the logical request: the program answers it at the end of its scenario
  probe: { mode: "gap", keepalive: false, http: { method: "GET", gap: s(0), hold: ms(1), options: {} } },
  fault: "none",
  prediction: pairPrediction(spec),
  runs: PAIR_RUNS,
  environments: 2,
});

/** These are the failover cells of the event log. */
export const PAIR_CELLS: readonly Cell[] = PAIR_SPECS.map(pairCell);
