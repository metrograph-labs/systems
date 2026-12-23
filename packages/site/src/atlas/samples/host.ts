/**
 * The records of a sample host and of a sample cluster, as the text of the commands. A person wrote them for this page,
 * and no real host has them. The names of the cluster are the default names of kind. The addresses are of the
 * documentation ranges and of private ranges.
 */
import type { HostTexts } from "../real.ts";

type Json = Readonly<Record<string, unknown>>;

const UP = ["BROADCAST", "MULTICAST", "UP", "LOWER_UP"];
const at = (local: string, prefixlen: number): Json => ({ family: "inet", local, prefixlen, scope: "global" });
const queues = (count: number): Json => ({ num_tx_queues: count, num_rx_queues: count });
const pci = (parentdev: string): Json => ({ parentbus: "pci", parentdev });
const kind = (info_kind: string, info_data: Json = {}): Json => ({ linkinfo: { info_kind, info_data } });

const LINKS: readonly Json[] = [
  { ifindex: 1, ifname: "lo", flags: ["LOOPBACK", "UP", "LOWER_UP"], mtu: 65536, qdisc: "noqueue", operstate: "UNKNOWN", link_type: "loopback", ...queues(1), addr_info: [{ family: "inet", local: "127.0.0.1", prefixlen: 8, scope: "host" }] },
  { ifindex: 2, ifname: "eno1", flags: ["NO-CARRIER", "BROADCAST", "MULTICAST", "UP"], mtu: 1500, qdisc: "mq", operstate: "DOWN", link_type: "ether", ...queues(4), ...pci("0000:05:00.0"), addr_info: [] },
  { ifindex: 3, ifname: "enp65s0f0", flags: [...UP, "SLAVE"], mtu: 1500, qdisc: "mq", master: "bond0", operstate: "UP", link_type: "ether", linkinfo: { info_slave_kind: "bond" }, ...queues(64), ...pci("0000:41:00.0"), addr_info: [] },
  { ifindex: 4, ifname: "enp65s0f1", flags: [...UP, "SLAVE"], mtu: 1500, qdisc: "mq", master: "bond0", operstate: "UP", link_type: "ether", linkinfo: { info_slave_kind: "bond" }, ...queues(64), ...pci("0000:41:00.1"), vfinfo_list: [{ vf: 0 }, { vf: 1 }], addr_info: [] },
  { ifindex: 5, ifname: "enp65s0f1v0", flags: UP, mtu: 1500, qdisc: "mq", operstate: "UP", link_type: "ether", ...queues(4), ...pci("0000:41:01.0"), addr_info: [at("10.30.0.10", 24)] },
  { ifindex: 6, ifname: "bond0", flags: [...UP, "MASTER"], mtu: 1500, qdisc: "noqueue", master: "br0", operstate: "UP", link_type: "ether", ...kind("bond", { mode: "802.3ad" }), ...queues(16), addr_info: [] },
  { ifindex: 7, ifname: "bond0.20", link: "bond0", flags: UP, mtu: 1500, qdisc: "noqueue", operstate: "UP", link_type: "ether", ...kind("vlan", { protocol: "802.1Q", id: 20 }), ...queues(1), addr_info: [at("10.20.0.10", 24)] },
  { ifindex: 8, ifname: "br0", flags: UP, mtu: 1500, qdisc: "noqueue", operstate: "UP", link_type: "ether", ...kind("bridge"), ...queues(1), addr_info: [at("192.0.2.10", 24)] },
  { ifindex: 9, ifname: "tap0", flags: UP, mtu: 1500, qdisc: "fq_codel", master: "br0", operstate: "UP", link_type: "ether", ...kind("tun", { type: "tap" }), ...queues(1), addr_info: [] },
  { ifindex: 10, ifname: "br1", flags: UP, mtu: 1500, qdisc: "noqueue", operstate: "UP", link_type: "ether", ...kind("bridge"), ...queues(1), addr_info: [at("172.18.0.1", 16)] },
  { ifindex: 12, link_index: 11, ifname: "veth1a2b", flags: UP, mtu: 1500, qdisc: "noqueue", master: "br1", operstate: "UP", link_type: "ether", link_netnsid: 0, ...kind("veth"), ...queues(4), addr_info: [] },
  { ifindex: 13, ifname: "wg0", flags: ["POINTOPOINT", "NOARP", "UP", "LOWER_UP"], mtu: 1420, qdisc: "noqueue", operstate: "UNKNOWN", link_type: "none", ...kind("wireguard"), ...queues(1), addr_info: [at("10.99.0.1", 24)] },
  { ifindex: 14, ifname: "dummy0", flags: ["BROADCAST", "NOARP"], mtu: 1500, qdisc: "noop", operstate: "DOWN", link_type: "ether", ...kind("dummy"), ...queues(1), addr_info: [] },
];

const ROUTES: readonly Json[] = [
  { dst: "default", gateway: "192.0.2.1", dev: "br0", protocol: "static", flags: [] },
  ...[["192.0.2.0/24", "br0", "192.0.2.10"], ["10.20.0.0/24", "bond0.20", "10.20.0.10"], ["10.30.0.0/24", "enp65s0f1v0", "10.30.0.10"], ["172.18.0.0/16", "br1", "172.18.0.1"], ["10.99.0.0/24", "wg0", "10.99.0.1"]].map(([dst, dev, prefsrc]) => ({ dst, dev, protocol: "kernel", scope: "link", prefsrc, flags: [] })),
];

const match = (left: Json, right: unknown, op = "=="): Json => ({ match: { op, left, right } });
const payload = (protocol: string, field: string): Json => ({ payload: { protocol, field } });
const meta = (key: string): Json => ({ meta: { key } });
const chain = (table: string, name: string, base: Json = {}): Json => ({ chain: { family: "inet", table, name, ...base } });
const rule = (table: string, name: string, ...expr: Json[]): Json => ({ rule: { family: "inet", table, chain: name, expr } });
const accept: Json = { accept: null };
const states = (...names: string[]): Json => match({ ct: { key: "state" } }, names, "in");

const RULES: readonly Json[] = [
  { metainfo: { json_schema_version: 1 } },
  { table: { family: "inet", name: "filter" } },
  { table: { family: "inet", name: "nat" } },
  chain("filter", "input", { type: "filter", hook: "input", prio: 0, policy: "drop" }),
  chain("filter", "forward", { type: "filter", hook: "forward", prio: 0, policy: "drop" }),
  chain("filter", "output", { type: "filter", hook: "output", prio: 0, policy: "accept" }),
  chain("filter", "services"),
  chain("nat", "prerouting", { type: "nat", hook: "prerouting", prio: -100, policy: "accept" }),
  chain("nat", "postrouting", { type: "nat", hook: "postrouting", prio: 100, policy: "accept" }),
  rule("filter", "input", states("established", "related"), accept),
  rule("filter", "input", match(meta("iifname"), "lo"), accept),
  rule("filter", "input", match(meta("l4proto"), "icmp"), accept),
  rule("filter", "input", match(meta("l4proto"), "tcp"), { jump: { target: "services" } }),
  rule("filter", "services", match(payload("ip", "saddr"), { prefix: { addr: "10.99.0.0", len: 24 } }), match(payload("tcp", "dport"), 22), accept),
  rule("filter", "services", match(payload("tcp", "dport"), { set: [80, 443] }), accept),
  rule("filter", "forward", states("established", "related"), accept),
  rule("filter", "forward", match(meta("iifname"), "br1"), accept),
  rule("filter", "forward", match(payload("ip", "daddr"), "172.18.0.5"), match(payload("tcp", "dport"), 8080), accept),
  rule("nat", "prerouting", match(payload("ip", "daddr"), "192.0.2.10"), match(payload("tcp", "dport"), 8080), { dnat: { family: "ip", addr: "172.18.0.5", port: 8080 } }),
  rule("nat", "postrouting", match(payload("ip", "saddr"), { prefix: { addr: "172.18.0.0", len: 16 } }), match(meta("oifname"), "br1", "!="), { masquerade: null }),
];

const PCI = `Slot:	0000:05:00.0
Class:	Ethernet controller
Vendor:	Intel Corporation
Device:	I210 Gigabit Network Connection
Rev:	03
NUMANode:	0
Driver:	igb
Module:	igb

Slot:	0000:41:00.0
Class:	Ethernet controller
Vendor:	Intel Corporation
Device:	Ethernet Controller E810-XXV for SFP
Rev:	02
NUMANode:	1
Driver:	ice
Module:	ice

Slot:	0000:41:00.1
Class:	Ethernet controller
Vendor:	Intel Corporation
Device:	Ethernet Controller E810-XXV for SFP
Rev:	02
NUMANode:	1
Driver:	ice
Module:	ice

Slot:	0000:41:01.0
Class:	Ethernet controller
Vendor:	Intel Corporation
Device:	Ethernet Adaptive Virtual Function
Rev:	02
NUMANode:	1
Driver:	iavf
Module:	iavf
`;

const CARD_PATHS: ReadonlyArray<readonly [name: string, path: string, speed: number]> = [
  ["eno1", "pci0000:00/0000:00:1c.4/0000:05:00.0", -1],
  ["enp65s0f0", "pci0000:40/0000:40:01.1/0000:41:00.0", 25_000],
  ["enp65s0f1", "pci0000:40/0000:40:01.1/0000:41:00.1", 25_000],
  ["enp65s0f1v0", "pci0000:40/0000:40:01.1/0000:41:01.0", 25_000],
];

const SYS = [
  ...CARD_PATHS.map(([name, path]) => `lrwxrwxrwx 1 root root 0 Jan  1 00:00 ${name} -> ../../devices/${path}/net/${name}`),
  ...LINKS.map((link) => String(link["ifname"]))
    .filter((name) => CARD_PATHS.every(([card]) => card !== name))
    .map((name) => `lrwxrwxrwx 1 root root 0 Jan  1 00:00 ${name} -> ../../devices/virtual/net/${name}`),
  "/sys/class/net/enp65s0f1v0/device/physfn",
  ...CARD_PATHS.map(([name, , speed]) => `/sys/class/net/${name}/speed:${speed}`),
].join("\n");

const feature = (active: boolean, fixed = false): Json => ({ active, fixed, requested: active });
const card = (ifname: string, combined: number, most: number, ring: number, segments = true): string =>
  [
    [{ ifname, "combined-max": most, combined }],
    [{ ifname, "rx-max": 8160, "tx-max": 8160, rx: ring, tx: ring }],
    [{ ifname, "rx-checksumming": feature(true), "tx-checksumming": feature(true), "tcp-segmentation-offload": feature(segments), "receive-hashing": feature(true) }],
  ]
    .map((value) => JSON.stringify(value))
    .join("\n");

/** The outputs of the commands on the sample host. */
export const SAMPLE_HOST: Required<HostTexts> = {
  links: JSON.stringify(LINKS),
  routes: JSON.stringify(ROUTES),
  rules: JSON.stringify({ nftables: RULES }),
  pci: PCI,
  sys: SYS,
  cards: [card("eno1", 4, 4, 256), card("enp65s0f0", 16, 64, 2048), card("enp65s0f1", 8, 64, 2048), card("enp65s0f1v0", 4, 16, 512, false)].join("\n"),
};

// ---------------------------------------------------------------------------------------------
// the cluster
// ---------------------------------------------------------------------------------------------

const ready = (yes: boolean): Json => ({ conditions: [{ type: "Ready", status: yes ? "True" : "False" }] });
const clusterNode = (name: string, address: string, podCIDR: string): Json => ({ kind: "Node", metadata: { name }, spec: { podCIDR }, status: { addresses: [{ type: "InternalIP", address }, { type: "Hostname", address: name }], ...ready(true) } });
const pod = (namespace: string, name: string, nodeName: string, podIP: string, isReady = true, hostNetwork = false): Json => ({ kind: "Pod", metadata: { namespace, name }, spec: { nodeName, ...(hostNetwork ? { hostNetwork } : {}) }, status: { phase: "Running", podIP, ...ready(isReady) } });
const service = (namespace: string, name: string, clusterIP: string): Json => ({ kind: "Service", metadata: { namespace, name }, spec: { type: "ClusterIP", clusterIP } });
const slice = (namespace: string, name: string, endpoints: ReadonlyArray<readonly [pod: string, address: string, ready: boolean]>): Json => ({
  kind: "EndpointSlice",
  metadata: { namespace, name: `${name}-abcde`, labels: { "kubernetes.io/service-name": name } },
  endpoints: endpoints.map(([target, address, isReady]) => ({ addresses: [address], conditions: { ready: isReady, serving: isReady, terminating: false }, targetRef: { kind: "Pod", namespace, name: target } })),
});

/** The output of `kubectl get` on the sample cluster: three nodes of kind, with one pod that is not ready. */
export const SAMPLE_CLUSTER: string = JSON.stringify({
  apiVersion: "v1",
  kind: "List",
  items: [
    clusterNode("kind-control-plane", "172.18.0.2", "10.244.0.0/24"),
    clusterNode("kind-worker", "172.18.0.3", "10.244.1.0/24"),
    clusterNode("kind-worker2", "172.18.0.4", "10.244.2.0/24"),
    pod("default", "web-0", "kind-worker", "10.244.1.5"),
    pod("default", "web-1", "kind-worker2", "10.244.2.7"),
    pod("default", "web-2", "kind-worker2", "10.244.2.8", false),
    pod("default", "client", "kind-worker", "10.244.1.6"),
    pod("kube-system", "coredns-a", "kind-control-plane", "10.244.0.3"),
    pod("kube-system", "coredns-b", "kind-control-plane", "10.244.0.4"),
    ...["control-plane", "worker", "worker2"].map((name, index) => pod("kube-system", `kube-proxy-${index}`, `kind-${name}`, `172.18.0.${index + 2}`, true, true)),
    service("default", "web", "10.96.12.34"),
    service("kube-system", "kube-dns", "10.96.0.10"),
    slice("default", "web", [
      ["web-0", "10.244.1.5", true],
      ["web-1", "10.244.2.7", true],
      ["web-2", "10.244.2.8", false],
    ]),
    slice("kube-system", "kube-dns", [
      ["coredns-a", "10.244.0.3", true],
      ["coredns-b", "10.244.0.4", true],
    ]),
  ],
});
