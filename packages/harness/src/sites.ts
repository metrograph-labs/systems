import { median } from "@mark1russell7/rigor-statistics";
import { tcpRecoveryLimit, type FabricImage, type FabricStamp } from "./fabric-tier.ts";
import type { Fabric } from "./cell.ts";
import type { Router } from "./fabric.ts";
import { DIRTY, commitProblems, imagePinProblems, type RecordCode } from "./pins.ts";
import type { Substrate } from "./substrate.ts";

/**
 * Three sites, `a`, `b` and `c`, on routed links with a real delay (layer E3). Each site has a router that speaks BGP to the
 * routers of the two other sites. The leader of each store is in site `a`, and it has one replica in `b` and one in `c`.
 * Then the direct route between `a` and `b` fails or moves, and the packets go through `c`.
 *
 * The law has these terms:
 *
 * - The time of a write is the round trip to the last replica whose reply it needs, plus the work of the disks. A write that
 *   needs one of two replies takes the shorter round trip. A write that needs the two takes the longer one.
 * - A route that moves changes that round trip, and it loses no packet. Thus no write waits longer than the new round trip.
 * - A route that fails loses each packet until the two routers move. A write that needs the reply of `b` waits until the next
 *   retransmission of TCP after the later move. A write with a sufficient count of other replies does not wait.
 *
 * The two streams of Valkey share one connection to each replica, and that link is a fourth term. A replica holds a reply while an
 * earlier reply on the connection has no acknowledgement (Nagle). Thus a reply can wait for one more round trip, and only the fastest writes have the round trip alone.
 *
 * No fault here starts a failover, because `c` connects each pair of sites. Thus the set of the lost writes is empty. The cells
 * of the failover are in docs/S3.md.
 *
 * This file holds the plan and the law as pure functions. `sites-lab.ts` opens the lab.
 */

/** The format of a record of the lab of three sites. */
export const SITES_RECORD_FORMAT = "harness-sites/1";

/** The name of a site. */
export type Site = "a" | "b" | "c";
/** A site that holds a replica. */
export type ReplicaSite = Exclude<Site, "a">;

/** The names of the sites. The leaders and the clients are in the first one. */
export const SITES: readonly Site[] = ["a", "b", "c"];

/** The address of the stores of each site. The controller of Kafka has an address of its own in site `c`. */
export const SITE_ADDRESS: Readonly<Record<Site, string>> = { a: "10.80.1.10", b: "10.80.2.10", c: "10.80.3.10" };
export const CONTROLLER_ADDRESS = "10.80.3.11";

/** The round trip of each link in ms. The three round trips of the law (40, 80 and 140 ms) are 40 ms apart or more. */
export const SITE_LINKS: Readonly<Record<"ab" | "ac" | "bc", number>> = { ab: 40, ac: 80, bc: 60 };

/**
 * The timers of the routers: BGP with a hold of 6 s, and BFD at 500 ms times 3. A router sends each packet of BFD at 75 % to
 * 100 % of its interval. Thus BFD detects a failed route 1 s to 1.5 s after the fault.
 */
export const SITES_FABRIC: Fabric = {
  keepalive: { value: 2, unit: "s" },
  hold: { value: 6, unit: "s" },
  bfd: { interval: { value: 500, unit: "ms" }, multiplier: 3 },
};

/** The interfaces of a router: eth1 and eth2 go to the two other sites, and eth3 goes to its own site. */
export const SITE_ROUTERS: Readonly<Record<Site, Router>> = {
  a: {
    name: "ra",
    as: 65001,
    id: "10.255.80.1",
    interfaces: { eth1: "10.0.80.0/31", eth2: "10.0.81.0/31", eth3: "10.80.1.1/24" },
    neighbors: [
      { address: "10.0.80.1", as: 65002 },
      { address: "10.0.81.1", as: 65003 },
    ],
    network: "10.80.1.0/24",
    remote: "10.80.2.0/24",
  },
  b: {
    name: "rb",
    as: 65002,
    id: "10.255.80.2",
    interfaces: { eth1: "10.0.80.1/31", eth2: "10.0.82.0/31", eth3: "10.80.2.1/24" },
    neighbors: [
      { address: "10.0.80.0", as: 65001 },
      { address: "10.0.82.1", as: 65003 },
    ],
    network: "10.80.2.0/24",
    remote: "10.80.1.0/24",
  },
  c: {
    name: "rc",
    as: 65003,
    id: "10.255.80.3",
    interfaces: { eth1: "10.0.81.1/31", eth2: "10.0.82.1/31", eth3: "10.80.3.1/24" },
    neighbors: [
      { address: "10.0.81.0", as: 65001 },
      { address: "10.0.82.0", as: 65002 },
    ],
    network: "10.80.3.0/24",
  },
};

/** The device of the direct route in the routers of `a` and `b`, and the device of the route through `c`. */
export const DIRECT_DEVICE = "eth1";
export const DETOUR_DEVICE = "eth2";

/** The delay in ms of each device of a router: half of the round trip of its link, because each end delays what it sends. */
export const siteDelays = (site: Site): Readonly<Record<string, number>> => {
  const { ab, ac, bc } = SITE_LINKS;
  const trips = { a: [ab, ac], b: [ab, bc], c: [ac, bc] }[site];
  return { eth1: trips[0]! / 2, eth2: trips[1]! / 2 };
};

/** This function gives the topology file of containerlab: a router and a host for each site, and the triangle of the links. */
export const sitesTopology = (lab: string, dir: string, images: { readonly router: string; readonly host: string }): string => {
  const routers = SITES.flatMap((site) => {
    const { name } = SITE_ROUTERS[site];
    return [
      `    ${name}:`,
      "      kind: linux",
      `      image: ${images.router}`,
      "      binds:",
      `        - ${dir}/${name}.conf:/etc/frr/frr.conf`,
      `        - ${dir}/daemons:/etc/frr/daemons`,
      "      sysctls:",
      "        net.ipv4.ip_forward: 1",
      "        net.ipv4.conf.all.rp_filter: 0",
      "        net.ipv4.conf.default.rp_filter: 0",
    ];
  });
  const hosts = SITES.flatMap((site) => [`    ${site}:`, "      kind: linux", `      image: ${images.host}`]);
  const links = [["ra:eth1", "rb:eth1"], ["ra:eth2", "rc:eth1"], ["rb:eth2", "rc:eth2"], ...SITES.map((site) => [`${SITE_ROUTERS[site].name}:eth3`, `${site}:eth1`])];
  return [
    `name: ${lab}`,
    "mgmt:",
    `  network: clab-${lab}`,
    "  ipv4-subnet: auto",
    "topology:",
    "  nodes:",
    ...routers,
    ...hosts,
    "  links:",
    ...links.flatMap(([a, b]) => [`    - endpoints: ["${a}", "${b}"]`, "      mtu: 1500"]),
    "",
  ].join("\n");
};

/** The replies that a write needs: a count of the replies of some replicas. */
export interface AckSet {
  readonly of: readonly ReplicaSite[];
  readonly count: number;
}

/** The name of each stream of writes. */
export type StoreStream = "etcd" | "valkey-wait-1" | "valkey-wait-2" | "postgres-first-b" | "postgres-any-1" | "kafka-acks-all";

/**
 * The replies that each stream needs. The pairs of Valkey and of PostgreSQL have one store and two rules, thus a difference in
 * a pair comes from the rule alone.
 *
 * - etcd commits an entry on a quorum of three members: the leader and the first follower that answers.
 * - `WAIT n` of Valkey returns after the replies of n replicas.
 * - `FIRST 1 (b)` of PostgreSQL waits for `b`, and `ANY 1 (b, c)` waits for the first of the two.
 * - `acks=all` of Kafka waits for each in-sync replica. The set does not shrink here: that needs a lag of 30 s.
 */
export const STORE_ACKS: Readonly<Record<StoreStream, AckSet>> = {
  etcd: { of: ["b", "c"], count: 1 },
  "valkey-wait-1": { of: ["b", "c"], count: 1 },
  "valkey-wait-2": { of: ["b", "c"], count: 2 },
  "postgres-first-b": { of: ["b"], count: 1 },
  "postgres-any-1": { of: ["b", "c"], count: 1 },
  "kafka-acks-all": { of: ["b", "c"], count: 2 },
};

/** The names of the streams, in the order of the table. */
export const STORE_STREAMS = Object.keys(STORE_ACKS) as readonly StoreStream[];

/** This function gives the round trip in ms from site `a` to each replica, on the direct route or through `c`. */
export const siteTrips = (route: "direct" | "detour"): Readonly<Record<ReplicaSite, number>> => {
  const { ab, ac, bc } = SITE_LINKS;
  return { b: route === "direct" ? ab : ac + bc, c: ac };
};

/** This function gives the round trip that a write waits for: the k-th shortest one of its replicas, for a count of k. */
export const ackTrip = (acks: AckSet, trips: Readonly<Record<ReplicaSite, number>>): number => {
  const sorted = acks.of.map((site) => trips[site]).sort((x, y) => x - y);
  const trip = sorted[acks.count - 1];
  if (trip === undefined) throw new RangeError(`a write needs ${acks.count} replies of ${acks.of.length} replicas`);
  return trip;
};

/** This function tells if a write needs the reply of `b`: the other replicas do not give the count. */
export const needsB = (acks: AckSet): boolean => acks.of.filter((site) => site !== "b").length < acks.count;

/** The fault of a run: `fail` drops each packet of the direct link, `move` stops its BGP session, and `none` is the control. */
export type SitesFault = "fail" | "move" | "none";

/** One write of a stream. Each time is in ms from the fault. */
export interface SiteWrite {
  readonly start: number;
  /** The time from the start to the reply, or null when the client stopped before the reply. */
  readonly ms: number | null;
}

/** The writes of one stream, the errors that its client got, and the time when its client stopped. */
export interface StreamReading {
  readonly writes: readonly SiteWrite[];
  readonly errors: readonly string[];
  /** The time in ms from the fault when the client stopped, or null when its output has no such line. */
  readonly stopped: number | null;
}

/** The record of one run of the lab of three sites. Each time is in ms from the fault. */
export interface SitesRecord {
  readonly format: typeof SITES_RECORD_FORMAT;
  readonly fault: SitesFault;
  /** The time of the fault, in ISO 8601. */
  readonly at: string;
  readonly code: RecordCode;
  readonly substrate: Substrate;
  /** The image of the harness, of the routers, and of each store and client. */
  readonly images: Readonly<Record<string, FabricImage>>;
  readonly containerlab: string;
  readonly links: typeof SITE_LINKS;
  readonly faulted: FabricStamp | null;
  /** The time of the first route of each router that goes through `c`, or null. */
  readonly moved: Readonly<Record<"a" | "b", number | null>>;
  /** The count of the packets that the failed link dropped, or null with no such fault. */
  readonly drops: number | null;
  /** The round trip of an ICMP echo from site `a` before the fault, and after the routes moved. */
  readonly trips: Readonly<Record<"before" | "after", Readonly<Record<ReplicaSite, number>>>>;
  readonly streams: Readonly<Record<StoreStream, StreamReading>>;
  /** The time of the last reading of the clients. */
  readonly end: number;
  /** The memory of the host in MB, with the whole lab open. */
  readonly memory: { readonly total: number; readonly used: number };
}

/** The time in ms that a client waits between a reply and its next write. */
export const WRITE_GAP_MS = 300;
/** The work of the disks and of the programs in a write, in ms. The median of a stream is not later than its round trip plus this time. */
export const WORK_MS = 35;
/** A write that does not wait for a fault has at most this time in ms over its round trip. A stall of a failed route is longer. */
export const NO_STALL_MS = 500;
/** An echo has at most this time in ms over the sum of the delays. */
const ECHO_SLACK_MS = 10;
/** The first writes of a stream open its connections, thus the medians do not read them. */
const WARM_WRITES = 2;
/** A median reads this count of writes or more. */
const LEAST_WRITES = 4;
/** BFD moves a route in this interval in ms after a fault: two to three of its intervals, and 300 ms for the routers. */
const BFD_MOVE_MS = { least: 950, most: 1_800 };
/** A command moves the two routes in this time in ms. */
const COMMAND_MOVE_MS = 1_000;
/** The lab leaves this memory of a runner of 16 GB, in MB. */
export const MEMORY_LIMIT_MB = 12_288;

/** The lines that a client writes: each write as `sent`, and its end as `ack` or `fail`. The stamps are CLOCK_MONOTONIC in ns. */
interface ClientLine {
  readonly ev: string;
  readonly t: number;
  readonly n?: number;
}

const round = (ms: number): number => Math.round(ms * 10) / 10;

/**
 * This function reads the output of a client into the writes of a stream. Each time is in ms from an origin on the same
 * clock. A line after `done` comes from the close of the connections, thus it is no write.
 */
export const streamOf = (text: string, origin: number): StreamReading => {
  const sent = new Map<number, number>();
  const ended = new Map<number, number>();
  const errors: string[] = [];
  let stopped: number | null = null;
  for (const raw of text.split("\n")) {
    if (!raw.startsWith("{")) continue;
    const line = JSON.parse(raw) as ClientLine;
    if (line.ev === "done") {
      stopped = round((line.t - origin) / 1e6);
      break;
    }
    if (line.ev === "sent" && line.n !== undefined) sent.set(line.n, line.t);
    else if (line.ev === "ack" && line.n !== undefined) ended.set(line.n, line.t);
    else if (line.ev === "fail") errors.push(raw);
  }
  const writes = [...sent].map(([n, t]): SiteWrite => {
    const end = ended.get(n);
    return { start: round((t - origin) / 1e6), ms: end === undefined ? null : round((end - t) / 1e6) };
  });
  return { writes, errors, stopped };
};

/** The numbers of a stream: the median before the fault, the longest write after it starts, and the median after the recovery. */
export interface StreamTimes {
  readonly before: number | null;
  readonly longest: number;
  readonly after: number | null;
  /** The fastest write before the fault, and after the recovery. */
  readonly fastest: Readonly<Record<"before" | "after", number | null>>;
}

/** This function gives the time in ms when each stream has its new round trip: the recovery of TCP after the later move. */
export const settledAt = (moved: SitesRecord["moved"]): number => {
  const later = Math.max(moved.a ?? 0, moved.b ?? 0);
  return tcpRecoveryLimit(later) + 2 * siteTrips("detour").b;
};

/** This function gives the time in ms of a write. A write with no reply counts from its start to the stop of its client. */
const lasted = (record: Pick<SitesRecord, "end">, stream: StreamReading, write: SiteWrite): number => write.ms ?? (stream.stopped ?? record.end) - write.start;

/** This function gives the writes with a reply that a median reads: before the fault, or after the recovery. */
const steadyWrites = (record: Pick<SitesRecord, "moved" | "end">, stream: StreamReading, when: "before" | "after"): readonly SiteWrite[] => {
  const settled = settledAt(record.moved);
  const steady = when === "after" ? stream.writes.filter((write) => write.start > settled) : stream.writes.slice(WARM_WRITES).filter((write) => write.start + lasted(record, stream, write) < 0);
  return steady.filter((write) => write.ms !== null);
};

/** This function gives the numbers of a stream. A write with no reply counts from its start to the stop of its client. */
export const streamTimes = (record: Pick<SitesRecord, "moved" | "end">, stream: StreamReading): StreamTimes => {
  const read = (when: "before" | "after", of: (times: readonly number[]) => number): number | null => {
    const writes = steadyWrites(record, stream, when);
    return writes.length < LEAST_WRITES ? null : of(writes.map((write) => write.ms!));
  };
  const least = (times: readonly number[]): number => Math.min(...times);
  const time = (write: SiteWrite): number => lasted(record, stream, write);
  return {
    before: read("before", median),
    longest: Math.max(0, ...stream.writes.filter((write) => write.start + time(write) >= 0).map(time)),
    after: read("after", median),
    fastest: { before: read("before", least), after: read("after", least) },
  };
};

/**
 * The two streams of Valkey. They have one store, thus their replies share one connection from each replica. A replica also
 * reports its position each second on that connection.
 */
export const SHARED_LINK: readonly StoreStream[] = ["valkey-wait-1", "valkey-wait-2"];

/** This function gives each problem of the pins of a record: its commit and each of its images. */
export const sitesPinProblems = (record: Pick<SitesRecord, "code" | "images">): string[] => [
  ...commitProblems(record.code.commit),
  ...(record.code.dirty ? [DIRTY] : []),
  ...Object.entries(record.images).flatMap(([name, image]) => imagePinProblems(`the image ${name}`, image.tag, image.build)),
];

/** This function gives each problem of the routes of a record: their moves, their drops and their round trips. */
const routeProblems = (record: SitesRecord): string[] => {
  const problems: string[] = [];
  const { fault, moved, trips } = record;
  for (const site of ["a", "b"] as const) {
    const at = moved[site];
    if (fault === "none") {
      if (at !== null) problems.push(`the route of ${site} moved with no fault`);
    } else if (at === null) problems.push(`the route of ${site} did not move`);
    else if (fault === "fail" && (at < BFD_MOVE_MS.least || at > BFD_MOVE_MS.most)) {
      problems.push(`the route of ${site} moved ${at} ms after the fault, not ${BFD_MOVE_MS.least} ms to ${BFD_MOVE_MS.most} ms`);
    } else if (fault === "move" && at > COMMAND_MOVE_MS) problems.push(`the route of ${site} moved ${at} ms after the command, not ${COMMAND_MOVE_MS} ms or less`);
  }
  if (fault === "fail" && (record.drops ?? 0) === 0) problems.push("the failed link dropped no packet");
  for (const [when, route] of [["before", "direct"], ["after", fault === "none" ? "direct" : "detour"]] as const) {
    const law = siteTrips(route);
    for (const site of ["b", "c"] as const) {
      const measured = trips[when][site];
      if (measured < law[site] || measured > law[site] + ECHO_SLACK_MS) problems.push(`the round trip to ${site} ${when} the fault is ${measured} ms, not ${law[site]} ms`);
    }
  }
  return problems;
};

/** This function gives each problem of one stream against the law. */
const streamProblems = (record: SitesRecord, name: StoreStream): string[] => {
  const problems: string[] = [];
  const acks = STORE_ACKS[name];
  const stream = record.streams[name];
  const { before, longest, after, fastest } = streamTimes(record, stream);
  const first = ackTrip(acks, siteTrips("direct"));
  const last = ackTrip(acks, siteTrips(record.fault === "none" ? "direct" : "detour"));
  const shared = SHARED_LINK.includes(name);
  if (stream.errors.length > 0) problems.push(`${name}: ${stream.errors.length} writes failed, the first with ${stream.errors[0]}`);
  for (const [when, value, law] of [["before", before, first], ["after", after, last]] as const) {
    if (value === null) problems.push(`${name}: the client has less than ${LEAST_WRITES} writes ${when} the fault`);
    else {
      const most = law * (shared ? 2 : 1) + WORK_MS;
      if (value < law || value > most) problems.push(`${name}: a write takes ${value} ms ${when} the fault, not ${law} ms to ${most} ms`);
      const quick = fastest[when]!;
      if (shared && quick > law + WORK_MS) problems.push(`${name}: the fastest write takes ${quick} ms ${when} the fault, not ${law} ms to ${law + WORK_MS} ms`);
    }
  }
  const { a, b } = record.moved;
  if (record.fault === "fail" && needsB(acks)) {
    if (a === null || b === null) return problems;
    // the next write starts at most one gap and one round trip after the fault, and it waits for the later move
    const least = Math.max(a, b) - WRITE_GAP_MS - first - WORK_MS;
    const most = settledAt(record.moved);
    if (longest < least || longest > most) problems.push(`${name}: the longest write took ${longest} ms, not ${round(least)} ms to ${round(most)} ms`);
  } else if (longest > Math.max(first, last) + NO_STALL_MS) problems.push(`${name}: a write waited ${longest} ms, and it does not need the failed route`);
  return problems;
};

/** This function gives each problem of a record: against the law, and against its pins. An empty list means that the law holds. */
export const sitesRecordProblems = (record: SitesRecord): string[] => [
  ...sitesPinProblems(record),
  ...routeProblems(record),
  ...STORE_STREAMS.flatMap((name) => streamProblems(record, name)),
  ...(record.memory.used > MEMORY_LIMIT_MB ? [`the host uses ${record.memory.used} MB, not ${MEMORY_LIMIT_MB} MB or less`] : []),
];
