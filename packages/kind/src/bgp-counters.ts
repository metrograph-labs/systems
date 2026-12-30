import type { TrafficPolicy } from "./bgp.ts";
import { BGP_PORT } from "./bgp.ts";
import { devOf, grownOf, snmpOf, softnetOf, unresolvedOf } from "./drops.ts";

/**
 * This module reads the evidence of a lost connection in the lab of a VIP over BGP (`bgp-lab.ts`). A failed connection tells
 * only that no answer came. Two reads tell where its packets went:
 *
 * - The counters of each network namespace, before and after a run. They are of the queues of nfnetlink, conntrack, the
 *   devices, the neighbors and TCP. The syncs of kube-proxy have one too.
 * - Each SYN, SYN-ACK and reset at each hop. A NAT changes the addresses of a packet, and it keeps the sequence number. Thus
 *   the number of the first SYN names a connection at each hop.
 *
 * This file starts nothing.
 */

/** The counters of one network namespace, by their names. */
export type Counters = Readonly<Record<string, number>>;

/** These counters of `/proc/net/snmp` and `/proc/net/netstat` tell of a lost, refused or repeated packet. */
const LOSS = /Drop|Overflow|Fail|Discard|Err|Filter|Abort|NoRoute|PAWS|Retrans|Challenge|Reject|Prune|Csum|Unknown/;

/** These counters of conntrack are the usual work of the table, thus they tell of no loss. */
const USUAL = new Set(["cpu", "found", "insert"]);

/** This function gives the counters of each queue of `/proc/net/netfilter/nfnetlink_queue`: the packets that wait, the two drops, and the packets that it saw. */
export const nfqueueOf = (text: string): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const line of text.split("\n")) {
    const fields = line.trim().split(/\s+/).map(Number);
    if (fields.length < 8 || fields.some(Number.isNaN)) continue;
    const queue = `nfqueue.${fields[0]}`;
    out[`${queue}.waiting`] = fields[2]!;
    out[`${queue}.dropped`] = fields[5]!;
    out[`${queue}.user-dropped`] = fields[6]!;
    out[`${queue}.seen`] = fields[7]!;
  }
  return out;
};

/** This function gives the counters of `conntrack -S`, each one as a sum over the processors. */
export const conntrackStatsOf = (text: string): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const [, name, value] of text.matchAll(/(\w+)=(\d+)/g)) if (!USUAL.has(name!)) out[`conntrack.${name}`] = (out[`conntrack.${name}`] ?? 0) + Number(value);
  return out;
};

const FILES = ["snmp", "netstat", "dev", "softnet_stat", "arp", "netfilter/nfnetlink_queue"] as const;

/**
 * The shell script that prints each source of the counters of a namespace, below a line with its name. A source with no answer
 * prints the word `absent`: the client and the router have no `conntrack` and no kube-proxy.
 */
export const COUNTERS_SCRIPT: string = [
  ...FILES.map((file) => `echo "@@ ${file}"; cat /proc/net/${file} 2>/dev/null || echo absent`),
  'echo "@@ conntrack"; conntrack -S 2>/dev/null || echo absent',
  // kube-proxy gives its counters on the loopback address of its node
  'echo "@@ kube-proxy"; curl -s -m 2 http://127.0.0.1:10249/metrics 2>/dev/null | grep "^kubeproxy_sync_proxy_rules_duration_seconds_count" || echo absent',
  "true",
].join("\n");

/** The end of the name of a mark: the source of the counters gave no answer. */
const ABSENT = ".absent";

/** This function reads the text of `COUNTERS_SCRIPT`. A source with no answer has the mark `<source>.absent` and no counter. */
export const countersOf = (text: string): Record<string, number> => {
  const parts = new Map(text.split(/^@@ /m).slice(1).map((part): [string, string] => [part.slice(0, part.indexOf("\n")), part.slice(part.indexOf("\n") + 1)]));
  const out: Record<string, number> = {};
  for (const [name, part] of parts)
    if (part.trim() === "absent") {
      out[`${name}${ABSENT}`] = 1;
      parts.delete(name);
    }
  const of = (name: string): string => parts.get(name) ?? "";
  for (const [file, protocols] of [["snmp", ["Ip", "Icmp", "Tcp"]], ["netstat", ["TcpExt", "IpExt"]]] as const)
    for (const protocol of protocols) for (const [name, value] of Object.entries(snmpOf(of(file), protocol))) if (LOSS.test(name)) out[`${protocol}.${name}`] = value;
  for (const [device, drops] of Object.entries(devOf(of("dev")))) {
    out[`${device}.rx-drops`] = drops.rx;
    out[`${device}.tx-drops`] = drops.tx;
  }
  const softnet = of("softnet_stat");
  if (softnet !== "") {
    const { dropped, squeezed } = softnetOf(softnet);
    out["backlog.dropped"] = dropped;
    out["backlog.squeezed"] = squeezed;
  }
  out["neighbors.unresolved"] = unresolvedOf(of("arp"));
  Object.assign(out, nfqueueOf(of("netfilter/nfnetlink_queue")), conntrackStatsOf(of("conntrack")));
  const syncs = /count\S*\s+(\d+)/.exec(of("kube-proxy"));
  if (syncs !== null) out["kube-proxy.syncs"] = Number(syncs[1]);
  return out;
};

/** The one counter of a place whose read failed. No growth is known there, which is different from a growth of zero. */
export const READ_FAILED = "read.failed";

/** The mark of a place whose reader of the packets ended. The packets of that place are not complete. */
export const READER_ENDED = "reader.ended";

/** The mark at the client with the count of the failed connections that have no packet at a hop. Their packets came too late. */
export const PACKETS_ABSENT = "packets.absent";

/** This function gives the marks of a read. A mark tells of the read, and it does not grow. */
const marksOf = (counters: Counters): Counters => Object.fromEntries(Object.entries(counters).filter(([name]) => name === READER_ENDED || name.endsWith(ABSENT)));

/**
 * This function gives the growth of the counters of each place from one read to the next. A place with no growth is not in it.
 * A place with a failed read has the counter `READ_FAILED` in place of a growth. The marks of the two reads stay as they are.
 */
export const growthOf = (before: Readonly<Record<string, Counters>>, after: Readonly<Record<string, Counters>>): Record<string, Record<string, number>> => {
  const out: Record<string, Record<string, number>> = {};
  for (const [place, counters] of Object.entries(after)) {
    const first = before[place] ?? {};
    const failed = READ_FAILED in counters || READ_FAILED in first;
    const grown = { ...(failed ? { [READ_FAILED]: 1 } : grownOf(first, counters)), ...marksOf(first), ...marksOf(counters) };
    if (Object.keys(grown).length > 0) out[place] = grown;
  }
  return out;
};

/**
 * The reader of a hop, for Python. It prints each SYN and each reset of the port of the lab on each device of its namespace.
 * A line has the monotonic time in ns, the device, the direction, the two ends, the flags, the sequence and the acknowledgment.
 * The kernel filters the packets, thus the reader is awake for some packets each second.
 */
export const HOP_SCRIPT: string = `import ctypes, socket, struct, time
P = ${BGP_PORT}
code = [(0x30,0,0,0),(0x74,0,0,4),(0x15,0,10,4),(0x30,0,0,9),(0x15,0,8,6),(0xb1,0,0,0),(0x48,0,0,2),(0x15,2,0,P),(0x48,0,0,0),(0x15,0,3,P),(0x50,0,0,13),(0x45,0,1,6),(0x06,0,0,96),(0x06,0,0,0)]
prog = ctypes.create_string_buffer(b"".join(struct.pack("HBBI", *line) for line in code))
s = socket.socket(socket.AF_PACKET, socket.SOCK_DGRAM, socket.htons(3))
s.setsockopt(socket.SOL_SOCKET, 26, struct.pack("HL", len(code), ctypes.addressof(prog)))
print("ready", flush=True)
while True:
    ip, at = s.recvfrom(96)
    t = time.monotonic_ns()
    tcp = ip[(ip[0] & 15) * 4:]
    sport, dport, seq, ack, _, flags = struct.unpack("!HHIIBB", tcp[:14])
    print(t, at[0], "out" if at[2] == 4 else "in", f"{socket.inet_ntoa(ip[12:16])}:{sport}", f"{socket.inet_ntoa(ip[16:20])}:{dport}", flags, seq, ack, flush=True)
`;

/** One packet at one hop. */
export interface HopPacket {
  /** The time on the monotonic clock in ns. */
  readonly t: number;
  /** The namespace, for example `router`. */
  readonly place: string;
  readonly device: string;
  readonly way: "in" | "out";
  readonly from: string;
  readonly to: string;
  readonly kind: "SYN" | "SYN-ACK" | "RST";
  /** The sequence number of the first SYN of the connection, or null for a reset. */
  readonly start: number | null;
}

/** This function reads one line of `HOP_SCRIPT`, or gives null for a different line. */
export const hopPacketOf = (place: string, line: string): HopPacket | null => {
  const fields = line.trim().split(" ");
  const [t, device, way, from, to, flags, seq, ack] = fields;
  if (fields.length !== 8 || (way !== "in" && way !== "out")) return null;
  const bits = Number(flags);
  const kind = (bits & 4) !== 0 ? "RST" : (bits & 16) !== 0 ? "SYN-ACK" : "SYN";
  const start = kind === "RST" ? null : kind === "SYN" ? Number(seq) : (Number(ack) + 2 ** 32 - 1) % 2 ** 32;
  return { t: Number(t), place, device: device!, way, from: from!, to: to!, kind, start };
};

/**
 * This function gives the packets of one connection at each hop, in the order of their times. The connection starts with the
 * first SYN from its port at the client, at the instant `t` in ns or later. A reset has no number of the first SYN, thus its
 * two ends name it.
 *
 * Each reader reads the clock after it wakes. Thus a packet can have an earlier time at a worker than at the client, and only
 * the instant `t` is a limit.
 */
export const hopsOf = (packets: readonly HopPacket[], port: number, t: number): HopPacket[] => {
  // the client reads its clock before the connect
  const first = packets.filter((packet) => packet.place === "client" && packet.kind === "SYN" && packet.from.endsWith(`:${port}`) && packet.t >= t).sort((a, b) => a.t - b.t)[0];
  if (first === undefined) return [];
  const own = packets.filter((packet) => packet.start === first.start && packet.t >= t);
  const ends = new Set(own.map((packet) => [packet.from, packet.to].sort().join(" ")));
  return packets.filter((packet) => packet.t >= t && (packet.start === first.start || (packet.kind === "RST" && ends.has([packet.from, packet.to].sort().join(" "))))).sort((a, b) => a.t - b.t);
};

/** This function gives the worker that got the first SYN of a connection from the router, or null when no worker got one. */
export const workerOf = (hops: readonly HopPacket[]): string | null => hops.find((hop) => hop.place.startsWith("worker-") && hop.way === "in" && hop.device === "eth1" && hop.kind === "SYN")?.place ?? null;

/** One connection of the check before a run: the worker that got it, the pod that answered, and the result. */
export interface PathConnection {
  readonly worker: string | null;
  readonly pod: string | null;
  readonly ok: boolean;
}

/** This function gives the paths of new connections: a worker and a pod. With the policy `Local`, a worker sends only to its own pod. */
export const pathsOf = (policy: TrafficPolicy): ReadonlyArray<readonly [worker: string, pod: string]> =>
  ["1", "2"].flatMap((worker) => ["1", "2"].filter((pod) => policy === "Cluster" || pod === worker).map((pod) => [`worker-${worker}`, `web-${pod}`] as const));

/**
 * This function gives the lack of the paths, or null when each path has `count` good connections in a row at its end. A
 * connection with no answer starts the row again of each path that it can have. A connection on a path that is not a path of
 * the policy starts each row again. The rules of a worker are then of a different policy.
 */
export const pathLack = (connections: readonly PathConnection[], policy: TrafficPolicy, count: number): string | null => {
  const paths = pathsOf(policy).map(([worker, pod]) => ({ worker, pod, row: 0 }));
  for (const { worker, pod, ok } of connections) {
    const own = paths.filter((path) => (worker === null || path.worker === worker) && (pod === null || path.pod === pod));
    if (ok && own.length === 1) own[0]!.row += 1;
    else for (const path of ok || own.length === 0 ? paths : own) path.row = 0;
  }
  const short = paths.filter((path) => path.row < count);
  return short.length === 0 ? null : short.map((path) => `${path.row} of ${count} connections in a row through ${path.worker} to ${path.pod}`).join(", ");
};
