import { CELL_RECORD_FORMAT, type Cell, type KernelRecord, type Manifest, type ProbeEvent, type Run, type RunRoute } from "@mark1russell7/harness";
import type { FabricCellRecord } from "./fabric-clocks.ts";
import { FABRIC_CELLS } from "./fabric.ts";

/** These are the times of the records, in seconds. A test changes one of them to give a fault. */
export interface FabricTimes {
  /** The moves of the two leaves after the silence, with the hold timer alone. */
  readonly bgp: readonly [number, number];
  /** The moves of the two leaves after the silence, with BFD. */
  readonly bfd: readonly [number, number];
  /** The first reply after the send of the request, with the hold timer alone. */
  readonly bgpRecovery: number;
  /** The first reply after the send of the request, with BFD. */
  readonly bfdRecovery: number;
}

const TIMES: FabricTimes = { bgp: [5.2, 5.3], bfd: [0.6, 0.64], bgpRecovery: 6.55, bfdRecovery: 0.81 };
const RUNS = 4;
const NETNS = 4_026_532_201;
const LOCAL = "10.1.0.2:45678";
const REMOTE = "10.2.0.2:6379";
/** The time of the fault, on the monotonic clock, in ns. */
const FAULT = 5_000_000_000;
/** The client sends its request 1 ms after the fault, in ns. */
const SEND = FAULT + 1_000_000;
const DIGEST = `sha256:${"a".repeat(64)}`;

const PINNED = {
  target: { image: `redis:7@${DIGEST}` },
  harness: { version: "0.1.0", build: { tag: "loom-harness:0123456789ab", bases: [], locks: {}, versions: {} } },
  client: { image: `client:1@${DIGEST}` },
} as unknown as Manifest;

const kernel = (ev: string, seconds: number, more: Partial<KernelRecord> = {}): KernelRecord => ({ ev, mono: SEND + seconds * 1e9, cpu: 0, netns: NETNS, cookie: 11, src: LOCAL, dst: REMOTE, ...more });

/** This function gives the routes of the two leaves that move to spine2, each at its time in seconds after `from`. */
export const moveRoutes = (from: number, moves: readonly [number, number]): readonly RunRoute[] =>
  [
    { leaf: "leaf1", prefix: "10.2.0.0/24" },
    { leaf: "leaf2", prefix: "10.1.0.0/24" },
  ].map((route, at) => ({ ...route, t: from + moves[at]! * 1e9, deleted: false, via: "10.0.0.1", dev: "eth2" }));

/** The retransmissions of the client: the timer doubles from 0.2 s, and each one before `until` got no reply. */
const ladder = (until: number): readonly KernelRecord[] => [0.201, 0.605, 1.41, 3.03].filter((at) => at < until).map((at) => kernel("retrans", at, { why: "rto" }));

const recovery = (seconds: number): Pick<Run, "events" | "kernel"> => ({
  events: [
    { ev: "sent", t: SEND },
    { ev: "data", t: SEND + seconds * 1e9 + 1e5, n: 7 },
  ],
  kernel: [...ladder(seconds), kernel("rx", seconds)],
});

const timeout = (seconds: number, sent: readonly ProbeEvent[]): Pick<Run, "events" | "kernel"> => ({
  events: [...sent, { ev: "error", t: SEND + seconds * 1e9 + 1e5, errno: "ETIMEDOUT" }],
  kernel: [...(sent.length === 0 ? [kernel("probe", 5, { what: "keepalive" })] : ladder(3)), kernel("error", seconds, { err: 110 })],
});

const stream = (cell: Cell): Pick<Run, "events" | "kernel"> => {
  const requests = Array.from({ length: cell.probe.count ?? 0 }, (_, at) => SEND + at * 1e7);
  const pairs = requests.flatMap((t) => [
    { ev: "sent", t },
    { ev: "data", t: t + 2e5, n: 7 },
    { ev: "replied", t: t + 2e5 },
  ]);
  return { events: [...pairs, { ev: "done", t: requests.at(-1)! + 1e7, requests: requests.length }], kernel: [] };
};

/** This function gives what the client and the routers did in one run of a cell, for the times of the records. */
const partsOf = (cell: Cell, times: FabricTimes): Pick<Run, "events" | "kernel"> & { readonly routes?: readonly RunRoute[]; readonly heal?: number } => {
  if (cell.fault === "silence") {
    const bfd = cell.topology?.fabric?.bfd != null;
    const moves = bfd ? times.bfd : times.bgp;
    return { ...recovery(bfd ? times.bfdRecovery : times.bgpRecovery), routes: moveRoutes(FAULT, moves), heal: FAULT + Math.max(...moves) * 1e9 };
  }
  if (cell.fault === "none") return stream(cell);
  if (cell.fault === "stall") return { ...recovery(1.65), heal: SEND + 1e9 };
  // the idle client gives up at the end of its keepalive probes, and the other at the end of its retransmissions
  return cell.probe.mode === "idle" ? timeout(11.2, []) : timeout(3.4, [{ ev: "sent", t: SEND }]);
};

const runOf = (cell: Cell, at: number, times: FabricTimes): Run => {
  const { events, kernel: records, routes = [], heal } = partsOf(cell, times);
  const sessions = { leaf1: 2, leaf2: 2 };
  return {
    environment: at < RUNS / 2 ? 0 : 1,
    index: at % (RUNS / 2),
    events: [{ ev: "connected", t: FAULT - 3e6, local: LOCAL, remote: REMOTE }, { ev: "sent", t: FAULT - 2e6 }, { ev: "ready", t: FAULT - 1e6 }, ...events],
    fault: cell.fault === "none" ? null : { t0: FAULT, t1: FAULT + 5e5 },
    ...(heal === undefined ? {} : { heal: { t0: heal, t1: heal } }),
    kernel: [{ ...kernel("rx", 0), mono: FAULT - 1e6 }, ...records],
    netns: NETNS,
    targetNetns: NETNS + 1,
    lost: 0,
    steal: 0,
    fabric: { routes, established: { before: sessions, after: sessions } },
  };
};

/** This function gives a record of each cell of the fabric, with four counted samples in two labs. The default times obey the prediction. */
export const fabricRecords = (times: Partial<FabricTimes> = {}): readonly FabricCellRecord[] =>
  FABRIC_CELLS.map((cell) => ({
    format: CELL_RECORD_FORMAT,
    code: { commit: "0123456789abcdef0123456789abcdef01234567", dirty: false },
    cell,
    manifests: [PINNED],
    runs: Array.from({ length: RUNS }, (_, at) => runOf(cell, at, { ...TIMES, ...times })),
  }));
