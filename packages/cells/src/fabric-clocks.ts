import { CELL_RECORD_FORMAT, judge, leafRouteAfter, recordProblems, type Cell, type Fabric, type Pinnable, type Run } from "@mark1russell7/harness";
import { format, valueIn } from "@mark1russell7/quantity";
import { HZ, predict } from "./catalog.ts";
import { BFD_FABRIC, BGP_FABRIC, FABRIC_CELLS, INSTALL, moveOf } from "./fabric.ts";
import { heldRead, type Decided } from "./held.ts";

/**
 * This module compares the three clocks that can find a dead path in a routed fabric. They are BFD, the hold timer of BGP
 * and the retransmissions of TCP. `fabricClocks` gives the prediction of each clock from the timers of the router configuration.
 * `readFabric` reads the records of the cells `E3.` and gives each difference between them and the prediction.
 *
 * The first two clocks belong to the routers. When one of them expires, the leaf moves its route. The path is then good
 * again. The third clock belongs to the client. TCP starts to retransmit after 0.2 s, but a retransmission moves no
 * route. TCP reports the dead path only when its retransmissions end. That is the time of its clock.
 */

/** These are the names of the three clocks. */
export type FabricClockName = "bfd" | "bgp" | "tcp";

/** A fabric clock is the prediction of the time from a silence until one timer acts on it, in seconds. */
export interface FabricClock {
  readonly name: FabricClockName;
  /** This text tells what the clock does when it finds the dead path. */
  readonly acts: string;
  /** This text is the formula of the two ends, with the timers of the configuration in it. */
  readonly formula: string;
  readonly low: number;
  readonly high: number;
}

const LEAVES = ["leaf1", "leaf2"] as const;

/** This function gives a time in seconds, to the millisecond. A sum of floats keeps no long tail. */
const rounded = (seconds: number): number => Math.round(seconds * 1_000) / 1_000;

const bfdClock = (fabric: Fabric): FabricClock => {
  if (fabric.bfd === null) throw new Error("the fabric has no BFD");
  const { low, high } = moveOf(fabric);
  const interval = format(fabric.bfd.interval);
  const { multiplier } = fabric.bfd;
  return {
    name: "bfd",
    acts: "the leaf moves its route",
    formula: `(${multiplier} − 1) × ${interval} to ${multiplier} × ${interval} + ${format(INSTALL.bfd)} for the install`,
    low: rounded(low),
    high: rounded(high),
  };
};

const bgpClock = (fabric: Fabric): FabricClock => {
  const { low, high } = moveOf(fabric);
  const [keepalive, hold] = [format(fabric.keepalive), format(fabric.hold)];
  return {
    name: "bgp",
    acts: "the leaf moves its route",
    formula: `${hold} − ${keepalive} to ${hold} + ${format(INSTALL.bgp)} for the install`,
    low: rounded(low),
    high: rounded(high),
  };
};

/** The low end of this clock is the sum of the retransmission timer: it doubles from 0.2 s up to 120 s, and 15 retransmissions go out. */
const tcpClock = (hz: number): FabricClock => {
  const giveUp = predict({ name: "the clock of TCP", fault: "blackhole", manifestation: "blackhole", observer: "client", mode: "inflight" }, hz);
  if (giveUp.detects !== true) throw new Error("the retransmissions of TCP do not end");
  return {
    name: "tcp",
    acts: "the connection fails with ETIMEDOUT",
    formula: "0.2 s × (2^10 − 1) + 6 × 120 s, with tcp_retries2 = 15, and the lateness of the timers",
    low: rounded(valueIn(giveUp.low, "s")),
    high: rounded(valueIn(giveUp.high, "s")),
  };
};

/** This function gives the three clocks in their predicted order. It stops when two intervals overlap, because then no order is predicted. */
export const fabricClocks = (hz: number = HZ): readonly FabricClock[] => {
  const clocks = [bfdClock(BFD_FABRIC), bgpClock(BGP_FABRIC), tcpClock(hz)].sort((one, other) => one.low - other.low);
  for (const [at, clock] of clocks.entries()) {
    const next = clocks[at + 1];
    if (next !== undefined && clock.high >= next.low) throw new Error(`${clock.name} can act after ${next.name}: ${clock.high} s is not before ${next.low} s`);
  }
  return clocks;
};

/** This type holds the parts of the record of a cell that the read takes. */
export interface FabricCellRecord extends Pinnable {
  readonly format: string;
  readonly cell: Cell;
  readonly runs: readonly Run[];
}

/** This record is the read of one counted run: each time is in seconds. */
export interface FabricRunRead {
  readonly cell: string;
  /** This text is the environment and the index of the run, for example `1.2`. */
  readonly run: string;
  /** This time is from the start of the silence to the first route of each leaf through spine2. It is null when the leaf did not move. */
  readonly moved: Readonly<Record<(typeof LEAVES)[number], number | null>> | null;
  /** This time is from the start of the silence to the send of the request. It is null in a run with no silence. */
  readonly sent: number | null;
  /** This time is from the send of the request to the end of its wait: the first reply, or the error. */
  readonly elapsed: number | null;
  /** This count is how many segments the client sent again. */
  readonly retransmissions: number;
  /** This text is the difference from the prediction of the cell, for example a detection in a silence, or null. */
  readonly finding: string | null;
  /** This text is the reason that the run does not count, or null. */
  readonly void: string | null;
}

/** The read of the fabric holds each run, the decision of each cell and each problem. */
export interface FabricRead {
  readonly runs: readonly FabricRunRead[];
  readonly decisions: Readonly<Record<string, string>>;
  readonly problems: readonly string[];
}

const NS = 1e9;
const runName = (run: Run): string => `${run.environment}.${run.index}`;
const counted = (runs: readonly Run[]): readonly Run[] => runs.filter((run) => run.warmup !== true);

/** This function gives each problem of the moves of a silence, against the clock of its detector. The injector brackets the start in `t0` and `t1`. */
const moveProblems = (what: string, run: Run, clock: FabricClock): string[] => {
  const { fault, fabric } = run;
  if (fault === null || fabric === undefined) return [`${what}: the run has no silence or no routes`];
  return LEAVES.flatMap((leaf) => {
    const t = leafRouteAfter(fabric.routes, leaf, fault.t0, "spine2");
    if (t === null) return [`${what}: ${leaf} did not move`];
    const [longest, shortest] = [(t - fault.t0) / NS, (t - fault.t1) / NS];
    return longest > clock.low && shortest <= clock.high ? [] : [`${what}: ${leaf} moved after ${rounded(longest)} s, not in ${clock.low} s to ${clock.high} s`];
  });
};

/** This function gives each problem of a run in which no router fails: a change of a route, or a change of a session. */
const quietProblems = (what: string, { fabric }: Run): string[] => {
  if (fabric === undefined) return [`${what}: the run has no routes`];
  const { before, after } = fabric.established;
  return [
    ...(fabric.routes.length === 0 ? [] : [`${what}: ${fabric.routes.length} changes of a route, not 0`]),
    ...LEAVES.filter((leaf) => before[leaf] === undefined || before[leaf] !== after[leaf]).map(
      (leaf) => `${what}: ${leaf} had ${before[leaf] ?? "no count of"} sessions before the run and ${after[leaf] ?? "no count"} after it`,
    ),
  ];
};

/** This function gives the problem of the stream of the control: each request needs a reply, and the client must send all of them. */
const streamProblems = (what: string, cell: Cell, { events }: Run): string[] => {
  const { count } = cell.probe;
  const sent = events.find((event) => event.ev === "done")?.["requests"];
  const replied = events.filter((event) => event.ev === "replied").length;
  return [
    ...(sent === count ? [] : [`${what}: the stream ended after ${String(sent ?? "an unknown count of")} requests, not ${String(count)}`]),
    ...(replied === count ? [] : [`${what}: ${replied} of ${String(count)} requests got a reply`]),
  ];
};

const detectorOf = (cell: Cell): FabricClockName | null => {
  if (cell.fault !== "silence") return null;
  return cell.topology?.fabric?.bfd == null ? "bgp" : "bfd";
};

/** This function gives the problems of one counted run, which the verdict of its cell does not see. */
const runProblems = (cell: Cell, run: Run, clocks: readonly FabricClock[]): string[] => {
  const what = `${cell.name}, run ${runName(run)}`;
  const detector = detectorOf(cell);
  if (detector !== null) return moveProblems(what, run, clocks.find((clock) => clock.name === detector)!);
  return [...quietProblems(what, run), ...(cell.probe.mode === "stream" ? streamProblems(what, cell, run) : [])];
};

/** This function gives the read of each counted run of a record. */
const runsOf = ({ cell, runs }: FabricCellRecord): FabricRunRead[] => {
  const { measured } = judge(cell, runs);
  return counted(runs).map((run, at) => {
    const { elapsed, steps, finding, void: voided } = measured[at]!;
    const { fault } = run;
    // the first request of a client comes before the fault: the second one goes into the silence
    const request = run.events.filter((event) => event.ev === "sent")[1];
    const from = (leaf: string): number | null => {
      const t = fault === null ? null : leafRouteAfter(run.fabric?.routes ?? [], leaf, fault.t0, "spine2");
      return t === null || fault === null ? null : rounded((t - fault.t0) / NS);
    };
    return {
      cell: cell.name,
      run: runName(run),
      sent: detectorOf(cell) === null || fault === null || request === undefined ? null : rounded((request.t - fault.t0) / NS),
      moved: detectorOf(cell) === null ? null : { leaf1: from("leaf1"), leaf2: from("leaf2") },
      elapsed: elapsed === null ? null : rounded(valueIn(elapsed, "s")),
      retransmissions: steps.length,
      finding,
      void: voided,
    };
  });
};

const known = (times: readonly (number | null)[]): number[] => times.filter((time) => time !== null);

/** This function gives each problem of the order over all runs, from the start of each silence. TCP must recover from BFD before the hold timer acts. */
const orderProblems = (runs: readonly FabricRunRead[]): string[] => {
  const timesOf = (cell: string, time: (run: FabricRunRead) => readonly (number | null)[]): number[] => known(runs.filter((run) => run.cell === cell).flatMap(time));
  const moves = (run: FabricRunRead) => Object.values(run.moved ?? {});
  const first = Math.min(...timesOf("E3.F1.bgp", moves));
  const late = Math.max(...timesOf("E3.F1.bfd", moves));
  const recovered = Math.max(...timesOf("E3.F1.bfd", (run) => (run.elapsed === null || run.sent === null ? [] : [rounded(run.sent + run.elapsed)])));
  return [
    ...(late < first ? [] : [`BFD moved a leaf after ${late} s, not before the first move of the hold timer at ${first} s`]),
    ...(recovered < first ? [] : [`with BFD, TCP recovered after ${recovered} s, not before the first move of the hold timer at ${first} s`]),
  ];
};

/**
 * This function reads the records of the fabric cells and gives each difference from the prediction:
 * - each cell has a record that pins its programs, and its decision is `holds`. The control has no band, thus its
 *   decision is `measured`.
 * - each leaf moves in the interval of its detector.
 * - no route and no session changes in a run in which no router fails, and the control has no failed request.
 * - BFD moves each leaf, and TCP recovers, before the hold timer moves a leaf.
 *
 * A client that gives up in a silence fails its cell, because the cell predicts a recovery. Thus the clock of TCP is the last.
 */
export const readFabric = (records: readonly FabricCellRecord[], hz: number = HZ): FabricRead => {
  const verdicts = new Map<string, Decided>();
  const pins = new Map<string, readonly string[]>();
  const decisions: Record<string, string> = {};
  for (const record of records) {
    const { name, prediction } = record.cell;
    const { verdict } = judge(record.cell, record.runs);
    decisions[name] = verdict.decision;
    // a cell with no band can only be measured: runProblems has its claims
    const decided = prediction.detects === null && verdict.decision === "measured" ? { decision: "holds", why: verdict.why } : verdict;
    verdicts.set(name, decided);
    pins.set(name, [...(record.format === CELL_RECORD_FORMAT ? [] : [`the format is ${record.format}`]), ...recordProblems(record)]);
  }
  const read = heldRead(FABRIC_CELLS.map((cell) => cell.name), verdicts, pins);
  const clocks = fabricClocks(hz);
  const runs = records.flatMap(runsOf);
  return {
    runs,
    decisions,
    problems: [
      ...read.missing.map((name) => `${name}: no record`),
      ...read.extra.map((name) => `${name}: not a cell of the fabric`),
      ...read.cells.filter((cell) => !cell.held).map((cell) => `${cell.name}: ${cell.decision}, ${cell.why}`),
      ...runs.flatMap(({ cell, run, finding }) => (finding === null ? [] : [`${cell}, run ${run}: ${finding}`])),
      ...records.flatMap(({ cell, runs: each }) => counted(each).flatMap((run) => runProblems(cell, run, clocks))),
      ...orderProblems(runs),
    ],
  };
};
