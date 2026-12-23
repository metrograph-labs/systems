import { setTimeout as sleep } from "node:timers/promises";
import { binomialInterval } from "@mark1russell7/rigor-statistics";
import type { StartedTestContainer } from "testcontainers";
import type { Fabric } from "./cell.ts";
import {
  FABRIC_SINK_SCRIPT,
  FABRIC_STREAM_IMAGE,
  FABRIC_STREAM_PORT,
  FABRIC_TIER_TIMERS,
  fabricRecordProblems,
  type FabricImage,
  type FabricPinnable,
  type FabricStamp,
} from "./fabric-tier.ts";
import { FABRIC_CLIENT, FABRIC_TARGET, FRR_IMAGE, ROUTERS, openFabric, type FabricLab, type LeafSessions, type Spine } from "./fabric.ts";
import { buildRecordOf, harnessImage, shippedSource } from "./image.ts";
import { STOP, containers, output } from "./lab.ts";
import type { RecordCode } from "./pins.ts";
import { substrateHere, type Substrate } from "./substrate.ts";

/**
 * The path tier fails one path of an equal-cost set, on the routed fabric of `fabric.ts` (layer E3). Each leaf holds a route
 * through spine1 and a route through spine2 at the same cost. A hash of the five numbers of a flow picks one path. Then spine1
 * drops each packet that it forwards, and it still speaks BGP. Thus no detector sees the fault and each route stays.
 *
 * The law: a flow stops when its request or its reply goes through the failed path, and each other flow stays healthy.
 *
 * - The path of each flow is known before the fault. The kernel of each leaf gives it for the five numbers of the flow,
 *   with the same function that forwards the packet (`ip route get`).
 * - The share of the flows comes from the seeds and from the order of the paths in each leaf. The hash of the kernel puts the
 *   lower address first, thus a flow and its reply have one hash. The hash picks a place in the list of the paths.
 *   - Two leaves with one seed pick the same place. With one order in the two lists, a flow and its reply have one spine, and
 *     the share is 1/2. With two orders, each flow has the two spines, and the share is 1: one failed path stops each flow.
 *   - Two leaves with a seed of their own pick two times, thus the share is 3/4. Real routers have a seed of their own.
 * - The first run of this lab found the second case. BGP gives no order to the paths of a set, thus the record holds the two
 *   lists of the kernel.
 * - A connection keeps its five numbers, thus it does not leave the failed path. A client that connects again gets a new port,
 *   and the new port picks again. Thus some of the new connections succeed at once.
 *
 * The tier needs Docker, containerlab and sudo on a Linux host. Thus it operates only in CI, in the workflow `fabric.yml`.
 */

/** The format of a record of the path tier. */
export const PATH_RECORD_FORMAT = "harness-path/1";

/** The timers of the path tier: the timers of the fabric tier, with two paths at the same cost. */
export const PATH_TIER_FABRIC: Fabric = { ...FABRIC_TIER_TIMERS, equalCost: true };

/** The count of the equal paths between the two leaves. */
export const PATHS = 2;
/** The count of the flows of a run. */
export const FLOWS = 128;
/** Each flow sends one line in each interval of this length in ms. */
export const FLOW_INTERVAL_MS = 100;
/** The flows operate for this time in ms before the fault. */
const LEAD_MS = 2_000;
/** The fault lasts for this time in ms, plus the time of the commands. */
const FAULT_MS = 6_000;
/** Each flow connects again this time in ms after the start of the flows. The path is failed at that time. */
const REDIAL_MS = 3_000;
/** A new connection fails after this time in ms: two retransmissions of its SYN, each on the same path. */
const DIAL_LIMIT_MS = 3_000;
/**
 * The program of the client stops after this time in ms. The retransmission timer of TCP doubles from 200 ms. Its first
 * firing after 6.3 s comes 12.6 s after the stop, or 14.2 s with one eighth for the timer wheel.
 */
const END_MS = 18_000;
/** A healthy flow has no interval between two lines that is longer than this time in ms. */
export const HEALTHY_MS = 1_000;
/** The interval of a flow that stops is not shorter than the fault less this time in ms: two intervals of the flow. */
const EDGE_MS = 2 * FLOW_INTERVAL_MS;
/** The count of the flows that stop is in the central interval of this level, thus chance gives one false fail in 10,000 runs. */
const SHARE_LEVEL = 0.9999;
/** The first port of the client in the first run. Each run has 1,000 ports of its own. */
const FIRST_PORT = 20_000;
/** The ports of the new connections of a run start this count after its first port. */
const REDIAL_PORTS = 500;

/** The seeds of the hash of the two leaves: `one` is one seed in the two leaves, and `own` is a seed for each leaf. */
export type PathSeeds = "one" | "own";

/** The seed of each leaf, for each kind. A fixed seed gives each flow the same path in each run. */
export const PATH_SEEDS: Readonly<Record<PathSeeds, Readonly<Record<"leaf1" | "leaf2", number>>>> = {
  one: { leaf1: 7_919, leaf2: 7_919 },
  own: { leaf1: 7_919, leaf2: 104_729 },
};

/** The sysctl of the seed. Linux has it from 6.11. */
const SEED_SYSCTL = "net.ipv4.fib_multipath_hash_seed";

/** The spines in the list of the paths of each leaf, in the order of the kernel. */
export type PathOrder = Readonly<Record<"leaf1" | "leaf2", readonly Spine[]>>;

/** This function tells if a failed spine has the same place in the lists of the two leaves. */
export const samePlace = (order: PathOrder, failed: Spine): boolean => order.leaf1.indexOf(failed) === order.leaf2.indexOf(failed);

/**
 * This function gives the share of the flows that a failed path stops, from the count of the equal paths. With a seed for each
 * leaf, the two picks are independent. With one seed, the two leaves pick the same place in their lists. Thus the share is
 * one place when the failed path has the same place in the two lists, and two places when it has not.
 */
export const hitShare = (paths: number, seeds: PathSeeds, same: boolean): number => (seeds === "own" ? 1 - (1 - 1 / paths) ** 2 : (same ? 1 : 2) / paths);

/** The two paths of a flow: the spine of its request and the spine of its reply. */
export interface FlowPath {
  readonly port: number;
  readonly request: Spine;
  readonly reply: Spine;
}

/** This function tells if a flow goes through a failed spine, in one direction or in the two. */
export const hitBy = (path: FlowPath, failed: Spine): boolean => path.request === failed || path.reply === failed;

/**
 * This function gives the spine of each line of a batch of `ip -o route get`, in the order of the lines. The device eth1 of
 * a leaf goes to spine1, and eth2 goes to spine2. It throws an `Error` for a line with another device.
 */
export const spinesOf = (text: string): Spine[] =>
  text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const device = /\sdev (\S+)/.exec(line)?.[1];
      if (device === "eth1") return "spine1";
      if (device === "eth2") return "spine2";
      throw new Error(`the route goes through no spine: ${line}`);
    });

/** This function gives the spines of a route with equal paths, in the order of the kernel, from `ip -o route show`. */
export const orderOf = (text: string): Spine[] =>
  [...text.matchAll(/\sdev (eth[12])(?=\s|$)/g)].map((found) => (found[1] === "eth1" ? "spine1" : "spine2"));

/** This function gives the queries of the route of each flow, one for each port, as the input of `ip -batch`. */
export const routeQueries = (direction: "request" | "reply", ports: readonly number[]): string =>
  ports
    .map((port) =>
      direction === "request"
        ? `route get ${FABRIC_TARGET} from ${FABRIC_CLIENT} iif eth3 ipproto tcp sport ${port} dport ${FABRIC_STREAM_PORT}`
        : `route get ${FABRIC_CLIENT} from ${FABRIC_TARGET} iif eth3 ipproto tcp sport ${FABRIC_STREAM_PORT} dport ${port}`,
    )
    .join("\n");

/**
 * The program of the client. It opens each flow from a port of its own, and it writes a numbered line on each flow in each
 * interval. Later it connects again from a new port for each flow. At its end it prints one JSON line. For each flow, the
 * line has the count of the lines that came back and the longest interval between two of them. Each time is CLOCK_MONOTONIC in ns.
 */
export const PATH_FLOWS_SCRIPT: string = String.raw`import { connect } from "node:net";
const [host, portText, firstText, countText, redialPortText, intervalText, redialText, limitText, endText] = process.argv.slice(2);
const [port, first, count, redialPort, interval, redialAt, limit, end] = [portText, firstText, countText, redialPortText, intervalText, redialText, limitText, endText].map(Number);
const now = () => Number(process.hrtime.bigint());
const origin = now();
const flows = Array.from({ length: count }, (_, index) => {
  const flow = { port: first + index, echoes: 0, last: null, from: null, to: null, longest: 0, error: null };
  const socket = connect({ host, port, localPort: flow.port, noDelay: true });
  socket.on("data", (chunk) => {
    const t = now();
    if (flow.last !== null && t - flow.last > flow.longest) Object.assign(flow, { longest: t - flow.last, from: flow.last, to: t });
    flow.last = t;
    flow.echoes += chunk.toString("utf8").split("\n").length - 1;
  });
  socket.on("error", (error) => { flow.error ??= error.code; });
  return { flow, socket };
});
let seq = 0;
const tick = setInterval(() => {
  for (const { socket } of flows) if (socket.writable) socket.write(seq + "\n");
  seq += 1;
}, interval);
const redials = [];
setTimeout(() => {
  for (let index = 0; index < count; index += 1) {
    const redial = { port: redialPort + index, start: now(), connected: null, error: null };
    redials.push(redial);
    const socket = connect({ host, port, localPort: redial.port });
    const stop = setTimeout(() => { redial.error ??= "limit"; socket.destroy(); }, limit);
    socket.on("connect", () => { clearTimeout(stop); redial.connected = now(); socket.destroy(); });
    socket.on("error", (error) => { clearTimeout(stop); redial.error ??= error.code; });
  }
}, redialAt);
setTimeout(() => {
  clearInterval(tick);
  const answer = { origin, end: now(), flows: flows.map(({ flow }) => flow), redials };
  process.stdout.write(JSON.stringify(answer) + "\n", () => process.exit(0));
}, end);
`;

/** What the program of the client saw on one flow. Each time is CLOCK_MONOTONIC in ns. */
export interface FlowReading {
  readonly port: number;
  /** The count of the lines that came back. */
  readonly echoes: number;
  readonly last: number | null;
  /** The longest interval between two lines that came back, with its start and its end. */
  readonly longest: number;
  readonly from: number | null;
  readonly to: number | null;
  readonly error: string | null;
}

/** What the program of the client saw on one new connection. Each time is CLOCK_MONOTONIC in ns. */
export interface RedialReading {
  readonly port: number;
  readonly start: number;
  readonly connected: number | null;
  readonly error: string | null;
}

/** The answer of the program of the client. */
export interface FlowsReading {
  readonly origin: number;
  readonly end: number;
  readonly flows: readonly FlowReading[];
  readonly redials: readonly RedialReading[];
}

/** One flow of a record: its path, and what its client saw. Each time is in ms from the start of the flows. */
export interface PathFlow extends FlowPath {
  readonly echoes: number;
  /** The longest interval between two lines that came back, in ms. */
  readonly longestMs: number;
  /** The start and the end of that interval. */
  readonly from: number | null;
  readonly to: number | null;
  readonly error: string | null;
}

/** One new connection of a record, from a new port at the time of the fault: its path, and if it connected. */
export interface PathRedial extends FlowPath {
  readonly start: number;
  /** The time in ms from the start of the redial to the connection, or null. */
  readonly connectedMs: number | null;
}

/** The record of one run of the path tier. Each time is in ms from the start of the flows. */
export interface PathRecord extends FabricPinnable {
  readonly format: typeof PATH_RECORD_FORMAT;
  /** `path` fails the path through spine1. `none` is the control. */
  readonly fault: "path" | "none";
  readonly at: string;
  readonly code: RecordCode;
  readonly substrate: Substrate;
  readonly image: FabricImage;
  readonly containerlab: string;
  /** The seeds of the two leaves, or null when the kernel has no sysctl for a seed. Then the two leaves have one random seed. */
  readonly seeds: PathSeeds | null;
  readonly order: PathOrder;
  readonly failed: FabricStamp | null;
  readonly healed: FabricStamp | null;
  /** The count of the packets that the failed path dropped, before it healed. */
  readonly drops: number | null;
  readonly flows: readonly PathFlow[];
  readonly redials: readonly PathRedial[];
  /** The count of the changes of the route of a leaf to its far network in the run. */
  readonly routeChanges: number;
  readonly sessions: { readonly before: Readonly<Record<string, LeafSessions>>; readonly after: Readonly<Record<string, LeafSessions>> };
}

/** The open lab of the path tier. */
export interface PathLab {
  readonly fabric: FabricLab;
  /** This container holds the program of the flows. */
  readonly client: StartedTestContainer;
  readonly code: RecordCode;
  readonly substrate: Substrate;
  readonly image: FabricImage;
  /** This method sets the seeds of the two leaves. It gives false when the kernel has no sysctl for a seed. */
  seed(seeds: PathSeeds): Promise<boolean>;
  /** This method gives the first port of the next run. */
  nextPort(): number;
  close(): Promise<void>;
}

/** This function opens the lab of the path tier: the target, the client and the routers with two paths at the same cost. */
export const openPathLab = async (options: { readonly code: RecordCode }): Promise<PathLab> => {
  const image = await harnessImage();
  const build = buildRecordOf(shippedSource("harness"));
  const { GenericContainer, Wait } = await containers();
  const opened: StartedTestContainer[] = [];
  let fabric: FabricLab | undefined;
  const close = async (): Promise<void> => {
    await fabric?.close();
    for (const container of opened.reverse()) await container.stop(STOP).catch(() => undefined);
  };
  try {
    const server = await new GenericContainer(FABRIC_STREAM_IMAGE)
      .withCopyContentToContainer([{ content: FABRIC_SINK_SCRIPT, target: "/opt/path/sink.mjs" }])
      .withCommand(["node", "/opt/path/sink.mjs", String(FABRIC_STREAM_PORT)])
      .withWaitStrategy(Wait.forLogMessage(/"ev":"ready"/))
      .start();
    opened.push(server);
    const client = await new GenericContainer(FABRIC_STREAM_IMAGE)
      .withCopyContentToContainer([{ content: PATH_FLOWS_SCRIPT, target: "/opt/path/flows.mjs" }])
      .withCommand(["tail", "-f", "/dev/null"])
      .start();
    opened.push(client);
    const admin = await new GenericContainer(image).withNetworkMode(`container:${client.getId()}`).withPrivilegedMode().start();
    opened.push(admin);
    const injector = await new GenericContainer(image)
      .withNetworkMode(`container:${server.getId()}`)
      .withAddedCapabilities("NET_ADMIN", "NET_RAW")
      .start();
    opened.push(injector);
    const open = await openFabric({ fabric: PATH_TIER_FABRIC, image, client, server, admin, injector, opened, output });
    fabric = open;
    await open.ready();
    let runs = 0;
    return {
      fabric: open,
      client,
      code: options.code,
      substrate: substrateHere("E3"),
      image: { tag: image, ...(build === undefined ? {} : { build }) },
      async seed(seeds) {
        try {
          for (const [leaf, seed] of Object.entries(PATH_SEEDS[seeds])) await open.sysctl(leaf, SEED_SYSCTL, String(seed));
          return true;
        } catch {
          return false;
        }
      },
      nextPort: () => {
        runs += 1;
        return FIRST_PORT + (runs - 1) * 1_000;
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
};

/** This function asks the two leaves for the paths of the flows of these ports. */
const pathsOf = async (fabric: FabricLab, ports: readonly number[]): Promise<FlowPath[]> => {
  const ask = async (leaf: string, direction: "request" | "reply"): Promise<Spine[]> => {
    const spines = spinesOf(await fabric.at(leaf, ["sh", "-c", `printf '%s\\n' "$1" | ip -o -batch -`, "sh", routeQueries(direction, ports)]));
    if (spines.length !== ports.length) throw new Error(`${leaf} gave ${spines.length} routes for ${ports.length} flows`);
    return spines;
  };
  const requests = await ask("leaf1", "request");
  const replies = await ask("leaf2", "reply");
  return ports.map((port, index) => ({ port, request: requests[index]!, reply: replies[index]! }));
};

/** This function reads the list of the equal paths of each leaf from its kernel. */
const orderIn = async (fabric: FabricLab): Promise<PathOrder> => {
  const list = async (leaf: string): Promise<Spine[]> => orderOf(await fabric.at(leaf, ["ip", "-o", "route", "show", ROUTERS.find((router) => router.name === leaf)!.remote!]));
  return { leaf1: await list("leaf1"), leaf2: await list("leaf2") };
};

const ms = (t: number, origin: number): number => Math.round((t - origin) / 1e3) / 1e3;

/**
 * This function joins the paths of the flows with the reading of the client. An interval that is open at the end of the
 * program counts as the longest one when it is longer than each other interval.
 */
export const pathFlowsOf = (paths: readonly FlowPath[], reading: FlowsReading): PathFlow[] =>
  paths.map((path): PathFlow => {
    const flow = reading.flows.find((each) => each.port === path.port);
    if (flow === undefined) throw new Error(`the client has no flow of the port ${path.port}`);
    const since = flow.last ?? reading.origin;
    const open = reading.end - since;
    const [from, to, longest] = open > flow.longest ? [since, null, open] : [flow.from, flow.to, flow.longest];
    return {
      ...path,
      echoes: flow.echoes,
      longestMs: ms(longest, 0),
      from: from === null ? null : ms(from, reading.origin),
      to: to === null ? null : ms(to, reading.origin),
      error: flow.error,
    };
  });

/** This function joins the paths of the new connections with the reading of the client. */
export const pathRedialsOf = (paths: readonly FlowPath[], reading: FlowsReading): PathRedial[] =>
  paths.map((path): PathRedial => {
    const redial = reading.redials.find((each) => each.port === path.port);
    if (redial === undefined) throw new Error(`the client has no new connection of the port ${path.port}`);
    return { ...path, start: ms(redial.start, reading.origin), connectedMs: redial.connected === null ? null : ms(redial.connected, redial.start) };
  });

/**
 * This function does one run: it reads the path of each flow, starts the flows, fails the path through spine1 and heals it.
 * It gives the record. With the fault `none`, it is the control.
 */
export const runPathFault = async (lab: PathLab, options: { readonly fault: "path" | "none"; readonly seeds: PathSeeds }): Promise<PathRecord> => {
  const { fabric } = lab;
  await fabric.ready();
  const seeded = await lab.seed(options.seeds);
  const at = new Date().toISOString();
  const first = lab.nextPort();
  const portsFrom = (from: number): number[] => Array.from({ length: FLOWS }, (_, index) => from + index);
  const paths = await pathsOf(fabric, portsFrom(first));
  const redialPaths = await pathsOf(fabric, portsFrom(first + REDIAL_PORTS));
  const order = await orderIn(fabric);
  const before = await fabric.bgp();
  const routesFrom = fabric.routes.length;
  const argv = [FABRIC_TARGET, FABRIC_STREAM_PORT, first, FLOWS, first + REDIAL_PORTS, FLOW_INTERVAL_MS, REDIAL_MS, DIAL_LIMIT_MS, END_MS];
  const answer = output(lab.client, ["node", "/opt/path/flows.mjs", ...argv.map(String)]);
  // a fault that fails must not leave the answer with no handler
  answer.catch(() => undefined);
  let failed: { t0: number; t1: number } | null = null;
  let healed: { t0: number; t1: number } | null = null;
  let drops: number | null = null;
  if (options.fault === "path") {
    await sleep(LEAD_MS);
    failed = await fabric.failPath();
    try {
      await sleep(FAULT_MS);
      drops = await fabric.pathDrops();
    } finally {
      healed = await fabric.healPath();
    }
  }
  const reading = JSON.parse((await answer).split("\n").at(-1)!) as FlowsReading;
  const after = await fabric.bgp();
  const stamp = (pair: { t0: number; t1: number } | null): FabricStamp | null => (pair === null ? null : { t0: ms(pair.t0, reading.origin), t1: ms(pair.t1, reading.origin) });
  return {
    format: PATH_RECORD_FORMAT,
    fault: options.fault,
    at,
    code: lab.code,
    substrate: lab.substrate,
    image: lab.image,
    frr: { image: FRR_IMAGE },
    stream: { image: FABRIC_STREAM_IMAGE },
    containerlab: fabric.manifest().containerlab,
    seeds: seeded ? options.seeds : null,
    order,
    failed: stamp(failed),
    healed: stamp(healed),
    drops,
    flows: pathFlowsOf(paths, reading),
    redials: pathRedialsOf(redialPaths, reading),
    routeChanges: fabric.routes.slice(routesFrom).filter((route) => ROUTERS.some((router) => router.name === route.leaf && router.remote === route.prefix)).length,
    sessions: { before, after },
  };
};

/** The counts of a record: the flows that the law stops, and the flows that stopped. */
export interface PathShare {
  readonly flows: number;
  readonly predicted: number;
  readonly stopped: number;
  /** The count of the new connections that connected at the time of the fault. */
  readonly escaped: number;
}

/** This function gives the counts of a record. A flow stopped when it has an interval of more than `HEALTHY_MS`. */
export const pathShareOf = (record: Pick<PathRecord, "fault" | "flows" | "redials">): PathShare => ({
  flows: record.flows.length,
  predicted: record.fault === "none" ? 0 : record.flows.filter((flow) => hitBy(flow, "spine1")).length,
  stopped: record.flows.filter((flow) => flow.longestMs > HEALTHY_MS).length,
  escaped: record.redials.filter((redial) => redial.connectedMs !== null).length,
});

/**
 * This function gives each problem of a record against the law. An empty list means that the law holds:
 *
 * - Each route and each session stays, and spine1 dropped packets.
 * - Each flow on the failed path stops for the time of the fault, and TCP starts it again after the path heals.
 * - Each other flow has no interval of more than `HEALTHY_MS`.
 * - A new connection succeeds only when its new port picks the healthy path.
 * - With one seed, a flow and its reply have the same place in the lists of the two leaves.
 * - The count of the flows on the failed path is in the interval of the binomial law of `hitShare`.
 */
export const pathRecordProblems = (record: PathRecord): string[] => {
  const problems = fabricRecordProblems(record);
  if (record.routeChanges > 0) problems.push(`${record.routeChanges} routes changed, and the fault changes no route`);
  for (const [leaf, sessions] of Object.entries(record.sessions.before)) {
    const later = record.sessions.after[leaf];
    if (later?.up !== sessions.up || later.established !== sessions.established) problems.push(`the BGP sessions of ${leaf} changed`);
  }
  const { failed, healed } = record;
  if (record.fault === "path" && (failed === null || healed === null || (record.drops ?? 0) === 0)) return [...problems, "spine1 dropped no packet"];
  const inFault = failed !== null && healed !== null;
  for (const flow of record.flows) {
    if (flow.error !== null) problems.push(`the flow ${flow.port} failed with ${flow.error}`);
    if (flow.echoes === 0) problems.push(`the flow ${flow.port} got no line`);
    if (inFault && hitBy(flow, "spine1")) {
      const least = healed.t0 - failed.t1 - EDGE_MS;
      if (flow.longestMs < least) problems.push(`the flow ${flow.port} is on the failed path, and it stopped for ${flow.longestMs} ms, not ${ms(least * 1e6, 0)} ms or more`);
      else if (flow.to === null) problems.push(`the flow ${flow.port} did not start again after the path healed`);
    } else if (flow.longestMs > HEALTHY_MS) problems.push(`the flow ${flow.port} is on a healthy path, and it stopped for ${flow.longestMs} ms`);
  }
  for (const redial of record.redials) {
    if (inFault && (redial.start < failed.t1 || redial.start + DIAL_LIMIT_MS > healed.t0)) {
      problems.push("a new connection was not in the time of the fault");
      break;
    }
    const hit = inFault && hitBy(redial, "spine1");
    if (hit === (redial.connectedMs !== null)) problems.push(`the new connection from the port ${redial.port} ${hit ? "connected through the failed path" : "did not connect on a healthy path"}`);
  }
  const { order } = record;
  // with no sysctl for a seed, the leaves of one kernel have one random seed
  const seeds = record.seeds ?? "one";
  if (order.leaf1.length !== PATHS || order.leaf2.length !== PATHS) problems.push(`a leaf does not hold ${PATHS} paths`);
  else if (seeds === "one") {
    const apart = record.flows.filter((flow) => order.leaf1.indexOf(flow.request) !== order.leaf2.indexOf(flow.reply)).length;
    if (apart > 0) problems.push(`${apart} flows have two places in the lists of the leaves, and one seed gives one place`);
  }
  if (inFault) {
    const share = hitShare(PATHS, seeds, samePlace(order, "spine1"));
    const { predicted, flows } = pathShareOf(record);
    const { low, high } = binomialInterval(flows, share, SHARE_LEVEL);
    if (predicted < low || predicted > high) problems.push(`${predicted} of ${flows} flows are on the failed path, not ${low} to ${high}`);
  }
  return problems;
};
