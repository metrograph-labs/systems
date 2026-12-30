import { describe, expect, it } from "vitest";
import type { HopPacket, PathConnection } from "./bgp-counters.ts";
import { COUNTERS_SCRIPT, PACKETS_ABSENT, READER_ENDED, READ_FAILED, conntrackStatsOf, countersOf, growthOf, hopPacketOf, hopsOf, nfqueueOf, pathLack, pathsOf, workerOf } from "./bgp-counters.ts";
import { stallOf, sweepFlows } from "./bgp-lab.ts";

const TEXT = [
  "@@ snmp",
  "Ip: Forwarding DefaultTTL InReceives InDiscards OutNoRoutes",
  "Ip: 1 64 900 2 3",
  "Tcp: RtoAlgorithm ActiveOpens RetransSegs",
  "Tcp: 1 40 5",
  "@@ netstat",
  "TcpExt: SyncookiesSent ListenOverflows ListenDrops IPReversePathFilter",
  "TcpExt: 0 1 2 7",
  "@@ dev",
  "Inter-|   Receive                                                |  Transmit",
  " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed",
  "  eth1: 100 10 0 4 0 0 0 0 200 20 0 6 0 0 0 0",
  "@@ softnet_stat",
  "00000010 00000001 00000002",
  "00000010 00000000 00000001",
  "@@ arp",
  "IP address       HW type     Flags       HW address            Mask     Device",
  "10.91.1.1        0x1         0x0         00:00:00:00:00:00     *        eth1",
  "@@ netfilter/nfnetlink_queue",
  "  100  12345     1 2   256     8     9     4321  1",
  "@@ conntrack",
  "cpu=0   \tfound=9 invalid=1 insert=0 insert_failed=2 drop=3 early_drop=0 error=0 search_restart=0 clash_resolve=1 chaintoolong=0",
  "cpu=1   \tfound=9 invalid=1 insert=0 insert_failed=5 drop=0 early_drop=0 error=0 search_restart=0 clash_resolve=0 chaintoolong=0",
  "@@ kube-proxy",
  'kubeproxy_sync_proxy_rules_duration_seconds_count{ip_family="IPv4"} 17',
  "",
].join("\n");

describe("the counters of a network namespace", () => {
  it("reads each source of the script, with the sum of the processors", () => {
    expect(countersOf(TEXT)).toMatchObject({
      "Ip.InDiscards": 2,
      "Ip.OutNoRoutes": 3,
      "Tcp.RetransSegs": 5,
      "TcpExt.ListenOverflows": 1,
      "TcpExt.ListenDrops": 2,
      "TcpExt.IPReversePathFilter": 7,
      "eth1.rx-drops": 4,
      "eth1.tx-drops": 6,
      "backlog.dropped": 1,
      "backlog.squeezed": 3,
      "neighbors.unresolved": 1,
      "nfqueue.100.waiting": 1,
      "nfqueue.100.dropped": 8,
      "nfqueue.100.user-dropped": 9,
      "nfqueue.100.seen": 4321,
      "conntrack.insert_failed": 7,
      "conntrack.drop": 3,
      "conntrack.invalid": 2,
      "conntrack.clash_resolve": 1,
      "kube-proxy.syncs": 17,
    });
  });

  it("leaves out the counters of the usual work", () => {
    const names = Object.keys(countersOf(TEXT));
    for (const name of ["Ip.InReceives", "Tcp.ActiveOpens", "conntrack.found", "conntrack.cpu"]) expect(names).not.toContain(name);
  });

  it("reads a namespace with no queue, no conntrack tool and no kube-proxy", () => {
    expect(nfqueueOf("")).toEqual({});
    expect(conntrackStatsOf("")).toEqual({});
    expect(countersOf("@@ conntrack\n@@ kube-proxy\n")).toEqual({ "neighbors.unresolved": 0 });
  });

  it("tells a source with no answer from a source with no counter", () => {
    const text = "@@ netfilter/nfnetlink_queue\n@@ conntrack\nabsent\n@@ kube-proxy\nabsent\n";
    const read = countersOf(text);
    expect(read).toEqual({ "neighbors.unresolved": 0, "conntrack.absent": 1, "kube-proxy.absent": 1 });
    // the mark does not go away as a counter that did not grow
    expect(growthOf({ client: read }, { client: read })).toEqual({ client: { "conntrack.absent": 1, "kube-proxy.absent": 1 } });
    expect(growthOf({ client: {} }, { client: { [READER_ENDED]: 1 } })).toEqual({ client: { [READER_ENDED]: 1 } });
    expect(growthOf({ client: {} }, { client: { [PACKETS_ABSENT]: 2 } })).toEqual({ client: { [PACKETS_ABSENT]: 2 } });
    // a failed read does not hide that the packets are not complete
    expect(growthOf({ client: { a: 1 } }, { client: { [READ_FAILED]: 1, [READER_ENDED]: 1 } })).toEqual({ client: { [READ_FAILED]: 1, [READER_ENDED]: 1 } });
  });

  it("asks for each source that it reads", () => {
    for (const [, source] of TEXT.matchAll(/^@@ (\S+)$/gm)) expect(COUNTERS_SCRIPT).toContain(`echo "@@ ${source}"`);
  });

  it("gives only the counters that grew, and only the places with one", () => {
    const before = { client: { a: 1 }, router: { a: 1, b: 2 }, gone: { a: 1 } };
    expect(growthOf(before, { client: { a: 1 }, router: { a: 4, b: 2 }, fresh: { a: 9 } })).toEqual({ router: { a: 3 } });
  });

  it("tells of a place whose read failed, because no growth is known there", () => {
    const failed = { [READ_FAILED]: 1 };
    expect(growthOf({ client: { a: 1 }, router: failed, pod: failed }, { client: failed, router: { a: 4 }, pod: failed })).toEqual({ client: failed, router: failed, pod: failed });
  });
});

describe("the packets of a connection at each hop", () => {
  const CLIENT = "10.90.0.2:40000";
  const VIP = "10.92.0.1:8080";
  /** A SYN that the worker sends to a pod of the other worker: a NAT changes the two ends, and the number stays. */
  const lines: ReadonlyArray<readonly [string, string]> = [
    ["client", `10 eth1 out ${CLIENT} ${VIP} 2 4294967295 0`],
    ["router", `11 eth3 in ${CLIENT} ${VIP} 2 4294967295 0`],
    ["worker-1", `12 eth0 out 172.18.0.3:55555 10.244.2.2:8080 2 4294967295 0`],
    ["worker-1", `13 eth0 in 10.244.2.2:8080 172.18.0.3:55555 18 77 0`],
    ["worker-1", `14 eth0 out 172.18.0.3:55555 10.244.2.2:8080 4 9 0`],
    // a different connection
    ["worker-1", `15 eth0 out 172.18.0.3:44444 10.244.2.2:8080 2 5 0`],
    ["client", `16 eth1 out 10.90.0.2:40002 ${VIP} 2 6 0`],
  ];
  const packets = lines.map(([place, line]) => hopPacketOf(place, line)).filter((packet): packet is HopPacket => packet !== null);

  it("follows the number of the first SYN through a NAT, and a reset by its two ends", () => {
    expect(hopsOf(packets, 40_000, 0).map(({ place, way, kind }) => `${place} ${way} ${kind}`)).toEqual([
      "client out SYN",
      "router in SYN",
      "worker-1 out SYN",
      "worker-1 in SYN-ACK",
      "worker-1 out RST",
    ]);
  });

  it("keeps a packet of a worker with an earlier time than the SYN at the client, because each reader reads the clock after it wakes", () => {
    const early = hopPacketOf("worker-1", "9 eth1 in 10.90.0.2:40000 10.92.0.1:8080 2 7 0")!;
    const client = hopPacketOf("client", "10 eth1 out 10.90.0.2:40000 10.92.0.1:8080 2 7 0")!;
    expect(hopsOf([client, early], 40_000, 8)).toEqual([early, client]);
    expect(workerOf(hopsOf([client, early], 40_000, 8))).toBe("worker-1");
  });

  it("gives nothing for a port with no SYN at the client, or with a SYN before the start", () => {
    expect(hopsOf(packets, 4_000, 0)).toEqual([]);
    expect(hopsOf(packets, 40_000, 11)).toEqual([]);
  });

  it("refuses a line that is not a packet", () => {
    expect(hopPacketOf("client", "ready")).toBeNull();
    expect(hopPacketOf("client", "1 eth1 up a b 2 3 4")).toBeNull();
  });
});

describe("the sweep of the old flows before a run", () => {
  const flow = (state: string, port: number, pod: string): string =>
    `tcp      6 262 ${state} src=10.90.0.2 dst=10.92.0.1 sport=${port} dport=8080 src=${pod} dst=10.90.0.2 sport=8080 dport=${port} [ASSURED] mark=0 use=1`;
  /** A worker whose table loses its flows to the VIP at the command `conntrack -D`. */
  const worker = (table: string[], deletes = true) => {
    const commands: string[] = [];
    const exec = async (command: readonly string[]): Promise<string> => {
      commands.push(command.join(" "));
      if (command[0] === "conntrack") return `${table.join("\n")}\nconntrack v1.4.8 (conntrack-tools): ${table.length} flow entries have been shown.\n`;
      const count = deletes ? table.splice(0).length : 0;
      return `conntrack v1.4.8 (conntrack-tools): ${count} flow entries have been deleted.\n`;
    };
    return { commands, exec };
  };

  it("deletes the flows, and has no lack only when a read finds none", async () => {
    // the pod 10.244.1.4 is gone, and the flow of the port 48022 goes to the new pod
    const { commands, exec } = worker([flow("ESTABLISHED", 48_020, "10.244.1.4"), flow("ESTABLISHED", 48_022, "10.244.1.6")]);
    expect(await sweepFlows(exec, ["10.244.1.6:8080"])).toEqual({ stale: 1, lack: "2 flows, 1 of them to a pod that is gone, and the lab deleted 2" });
    expect(await sweepFlows(exec, ["10.244.1.6:8080"])).toEqual({ stale: 0, lack: null });
    expect(commands).toEqual(["conntrack -L -p tcp", "sh -c conntrack -D -p tcp -d 10.92.0.1 --dport 8080 2>&1 || true", "conntrack -L -p tcp"]);
  });

  it("keeps the lack when the command deletes nothing", async () => {
    const { exec } = worker([flow("ESTABLISHED", 48_020, "10.244.1.4")], false);
    for (let at = 0; at < 2; at += 1) expect((await sweepFlows(exec, [])).lack).toBe("1 flows, 1 of them to a pod that is gone, and the lab deleted 0");
  });
});

describe("the stall of the runner", () => {
  it("is the longest time between two starts, in each order of the lines", () => {
    expect(stallOf([{ t: 100 }, { t: 0 }, { t: 50 }, { t: 400.26 }])).toBe(300.3);
    expect(stallOf([])).toBe(0);
  });
});

describe("the check of the paths before a run", () => {
  const good = (worker: string, pod: string, count = 10): PathConnection[] => Array.from({ length: count }, () => ({ worker, pod, ok: true }));
  const local = [...good("worker-1", "web-1"), ...good("worker-2", "web-2")];
  const cluster = [...local, ...good("worker-1", "web-2"), ...good("worker-2", "web-1")];

  it("has two paths with the policy Local, and four with the policy Cluster", () => {
    expect(pathsOf("Local")).toEqual([["worker-1", "web-1"], ["worker-2", "web-2"]]);
    expect(pathsOf("Cluster")).toHaveLength(4);
  });

  it("needs each path to have the count of connections in a row", () => {
    expect(pathLack(local, "Local", 10)).toBeNull();
    expect(pathLack(cluster, "Cluster", 10)).toBeNull();
    expect(pathLack(local, "Cluster", 10)).toBe("0 of 10 connections in a row through worker-1 to web-2, 0 of 10 connections in a row through worker-2 to web-1");
    expect(pathLack(local.slice(1), "Local", 10)).toBe("9 of 10 connections in a row through worker-1 to web-1");
    expect(pathLack([], "Local", 1)).not.toBeNull();
  });

  it("starts the rows again of each path that a lost connection can have", () => {
    const lost = (worker: string | null): PathConnection => ({ worker, pod: null, ok: false });
    expect(pathLack([...cluster, lost("worker-1")], "Cluster", 10)).toBe("0 of 10 connections in a row through worker-1 to web-1, 0 of 10 connections in a row through worker-1 to web-2");
    expect(pathLack([...cluster, lost(null)], "Cluster", 10)?.split(", ")).toHaveLength(4);
    // a late answer names its pod
    expect(pathLack([...cluster, { worker: "worker-1", pod: "web-2", ok: false }], "Cluster", 10)).toBe("0 of 10 connections in a row through worker-1 to web-2");
    expect(pathLack([lost("worker-1"), ...cluster], "Cluster", 10)).toBeNull();
  });

  it("starts each row again when a worker sends to a pod that the policy does not permit", () => {
    expect(pathLack([...cluster, ...good("worker-1", "web-2", 1)], "Local", 10)?.split(", ")).toHaveLength(2);
  });

  it("reads the worker from the first SYN that comes from the router", () => {
    const hop = (place: string, line: string): HopPacket => hopPacketOf(place, line)!;
    const out = hop("worker-1", "1 eth0 out a:1 b:8080 2 5 0");
    const into = hop("worker-2", "2 eth0 in a:1 b:8080 2 5 0");
    const first = hop("worker-1", "3 eth1 in a:1 b:8080 2 5 0");
    expect(workerOf([out, into, first])).toBe("worker-1");
    expect(workerOf([into])).toBeNull();
  });
});
