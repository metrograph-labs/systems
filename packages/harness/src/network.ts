import type { Fabric, Topology } from "./cell.ts";
import { DAEMONS, EQUAL_COST_SYSCTLS, FABRIC_CLIENT, FABRIC_DEVICE, FABRIC_TARGET, FRR_IMAGE, ROUTERS, frrConf, type Router } from "./fabric.ts";

/**
 * A network is a topology as a graph: its nodes, its links, and one address at each end of a link. Thus a law can read
 * the paths of a lab. A chain of hops cannot name two paths, and a network can.
 *
 * - A node is a host or a router. Only a router sends the packets of other nodes on.
 * - A link has a name and two ends. A fault goes on the egress of one end of one named link.
 * - `networkPaths` gives each path between two nodes, and `networkRoute` gives the path that the static routes take.
 * - `networkReach` gives the pairs of hosts that reach each other under a fault.
 *
 * `networkOfTopology` gives the network of a `Topology`: a chain, or the leaves and the spines of a fabric. This file has only
 * pure functions. `network-lab.ts` opens a network as a lab.
 */

/** The format of a network. */
export const NETWORK_FORMAT = "harness-network/1";

/** The kinds of a node of a network. */
export type NetworkNodeKind = "host" | "router";

/** A node of a network. */
export interface NetworkNode {
  /** The name has lower-case letters, digits and hyphens. */
  readonly name: string;
  readonly kind: NetworkNodeKind;
  /** The image of the node, pinned by digest. A lab gives an image to a node with none. */
  readonly image?: string | undefined;
  /** The program that the node starts. Without it, the node starts the program of the lab. */
  readonly command?: readonly string[] | undefined;
}

/** One end of a link: the node, the device in the node, and its address. */
export interface NetworkEnd {
  readonly node: string;
  readonly device: string;
  /** The IPv4 address with the length of its prefix, for example `192.0.2.1/30`. It is absent when Docker chooses the address. */
  readonly address?: string | undefined;
  /** The weight that BGP of this node gives to the routes from this link. The higher weight wins. */
  readonly weight?: number | undefined;
}

/** A link of a network. */
export interface NetworkLink {
  readonly name: string;
  readonly ends: readonly [NetworkEnd, NetworkEnd];
}

/** How the routers of a network learn their routes: from their configuration, or from BGP with the timers of a fabric. */
export type NetworkRouting = { readonly protocol: "static" } | { readonly protocol: "bgp"; readonly fabric: Fabric; readonly as: Readonly<Record<string, number>>; readonly ids: Readonly<Record<string, string>> };

/** A topology as a graph. */
export interface Network {
  readonly format: typeof NETWORK_FORMAT;
  readonly name: string;
  readonly nodes: readonly NetworkNode[];
  readonly links: readonly NetworkLink[];
  readonly routing: NetworkRouting;
}

/** The kinds of the faults of a link, in the order of the documentation. */
export const LINK_FAULTS = ["loss", "delay", "blackhole", "mtu", "link-down", "reject", "rst"] as const;
export type LinkFaultKind = (typeof LINK_FAULTS)[number];

/**
 * A fault of a network. It goes on the egress of the end `at` of the link `link`, and `mtu` goes on the two ends:
 * - `loss` drops `percent` of the packets, by the generator of the kernel.
 * - `delay` holds each packet for `ms`, with a jitter of `jitterMs` or less.
 * - `blackhole` drops each packet with no answer.
 * - `mtu` makes the longest packet of the link `bytes` long. A router answers a longer packet with an ICMP error. A device
 *   drops a longer packet from the link with no answer. Thus the two ends get the MTU, and no path has a silent drop.
 * - `link-down` takes the device down, thus the link fails in the two directions.
 * - `reject` answers each packet with an ICMP error, and `rst` answers each segment of TCP with a reset.
 */
export type LinkFault = { readonly link: string; readonly at: string } & (
  | { readonly kind: "loss"; readonly percent: number }
  | { readonly kind: "delay"; readonly ms: number; readonly jitterMs: number }
  | { readonly kind: "mtu"; readonly bytes: number }
  | { readonly kind: "blackhole" | "link-down" | "reject" | "rst" }
);

/** The control of a network applies no fault. */
export interface NetworkControl {
  readonly kind: "none";
}

/** This function gives the end of a link that is on a node, or undefined. */
export const endAt = (link: NetworkLink, node: string): NetworkEnd | undefined => link.ends.find((end) => end.node === node);

/** This function gives the end of a link that is not on a node. */
const farOf = (link: NetworkLink, node: string): NetworkEnd => (link.ends[0].node === node ? link.ends[1] : link.ends[0]);

const linksOf = (network: Network, node: string): NetworkLink[] => network.links.filter((link) => endAt(link, node) !== undefined);

/** This pattern matches the name of a part. The name goes into the name of a container and of a file. */
const NAME = /^[a-z][a-z0-9-]{0,30}$/;
const DEVICE = /^[a-z][a-z0-9]{0,14}$/;

interface Subnet {
  readonly first: number;
  readonly size: number;
  readonly address: number;
  readonly length: number;
}

/** This function reads an address with its prefix, or it gives null. */
const subnetOf = (text: string): Subnet | null => {
  const found = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(text);
  if (found === null) return null;
  const [a, b, c, d, length] = found.slice(1).map(Number) as [number, number, number, number, number];
  if ([a, b, c, d].some((part) => part > 255) || length < 8 || length > 31) return null;
  const address = ((a * 256 + b) * 256 + c) * 256 + d;
  const size = 2 ** (32 - length);
  return { first: address - (address % size), size, address, length };
};
const dottedOf = (address: number): string => [24, 16, 8, 0].map((shift) => Math.floor(address / 2 ** shift) % 256).join(".");

/** This function gives the prefix of an end of a link, for example `192.0.2.0/30`. */
export const prefixOf = (end: NetworkEnd): string => {
  const subnet = end.address === undefined ? null : subnetOf(end.address);
  if (subnet === null) throw new RangeError(`the end of a link at ${end.node} has no address with a prefix`);
  return `${dottedOf(subnet.first)}/${subnet.length}`;
};

/** This function gives the address of an end with no prefix. */
export const addressOf = (end: NetworkEnd): string => {
  if (end.address === undefined) throw new RangeError(`the end of a link at ${end.node} has no address`);
  return end.address.split("/")[0]!;
};

const twice = <T>(values: readonly T[]): T[] => [...new Set(values.filter((value, index) => values.indexOf(value) !== index))];

/** This function gives each problem of a network. An empty list means that a law can read it. */
export const networkProblems = (network: Network): string[] => {
  const out: string[] = [];
  const names = new Set(network.nodes.map((node) => node.name));
  if (network.format !== NETWORK_FORMAT) out.push(`the format is ${String(network.format)}, not ${NETWORK_FORMAT}`);
  for (const name of [network.name, ...names, ...network.links.map((link) => link.name)]) if (!NAME.test(name)) out.push(`the name ${JSON.stringify(name)} is not lower-case letters, digits and hyphens`);
  for (const name of twice(network.nodes.map((node) => node.name))) out.push(`two nodes have the name ${name}`);
  for (const name of twice(network.links.map((link) => link.name))) out.push(`two links have the name ${name}`);
  const ends = network.links.flatMap((link) => [...link.ends]);
  for (const device of twice(ends.map((end) => `${end.node}:${end.device}`))) out.push(`two links use the device ${device}`);
  for (const address of twice(ends.flatMap((end) => (end.address === undefined ? [] : [addressOf(end)])))) out.push(`two ends have the address ${address}`);
  const subnets: Array<{ readonly link: string; readonly subnet: Subnet }> = [];
  for (const { name, ends: [a, b] } of network.links) {
    for (const end of [a, b]) {
      if (!names.has(end.node)) out.push(`the link ${name} names the unknown node ${end.node}`);
      if (!DEVICE.test(end.device)) out.push(`the link ${name} has the device ${JSON.stringify(end.device)}`);
    }
    if (a.node === b.node) out.push(`the link ${name} joins ${a.node} to itself`);
    if (a.address === undefined && b.address === undefined) continue;
    const [one, two] = [a, b].map((end) => (end.address === undefined ? null : subnetOf(end.address)));
    if (one === null || two === null || one === undefined || two === undefined) out.push(`the link ${name} has the addresses ${String(a.address)} and ${String(b.address)}, not two IPv4 addresses with a prefix from 8 to 31`);
    else if (one.first !== two.first || one.length !== two.length) out.push(`the two ends of the link ${name} are not in one subnet`);
    else {
      for (const { link, subnet } of subnets) if (one.first < subnet.first + subnet.size && subnet.first < one.first + one.size) out.push(`the links ${link} and ${name} overlap`);
      subnets.push({ link: name, subnet: one });
    }
  }
  const [start] = network.nodes;
  if (start !== undefined && out.length === 0) {
    const seen = new Set([start.name]);
    for (const node of seen) for (const link of linksOf(network, node)) seen.add(farOf(link, node).node);
    for (const name of names) if (!seen.has(name)) out.push(`no path joins ${name} to ${start.name}`);
  }
  if (network.routing.protocol === "bgp") {
    const { as, ids } = network.routing;
    for (const node of network.nodes) if (node.kind === "router" && (as[node.name] === undefined || ids[node.name] === undefined)) out.push(`the router ${node.name} has no AS number or no id`);
  }
  return out;
};

/** This function gives each problem of a fault for a network. */
export const linkFaultProblems = (network: Network, fault: LinkFault | NetworkControl): string[] => {
  if (fault.kind === "none") return [];
  if (!LINK_FAULTS.includes(fault.kind)) return [`a network does not apply the kind ${String((fault as { kind: unknown }).kind)}. It applies ${LINK_FAULTS.join(", ")} and the control none`];
  const link = network.links.find((each) => each.name === fault.link);
  if (link === undefined) return [`the network has no link ${fault.link}`];
  const out = endAt(link, fault.at) === undefined ? [`the link ${fault.link} has no end at ${fault.at}`] : [];
  if (fault.kind === "loss" && !(fault.percent > 0 && fault.percent <= 100)) out.push(`the loss is ${fault.percent} %, not more than 0 and 100 or less`);
  if (fault.kind === "delay" && !(fault.ms > 0 && fault.jitterMs >= 0 && fault.jitterMs <= fault.ms)) out.push(`the delay is ${fault.ms} ms with a jitter of ${fault.jitterMs} ms: the delay is more than 0, and its jitter is not longer`);
  // IPv4 needs 68 bytes, and the devices of a lab have 1500
  if (fault.kind === "mtu" && !(Number.isInteger(fault.bytes) && fault.bytes >= 68 && fault.bytes < 1500)) out.push(`the MTU is ${fault.bytes}, not a whole number from 68 to 1499`);
  return out;
};

/**
 * This function gives each path between two nodes, as the names of its links in their sequence. A path goes through
 * routers only, and through no node two times. The shortest path is the first one. Paths of one length keep the
 * order of the links.
 */
export const networkPaths = (network: Network, from: string, to: string): string[][] => {
  const kinds = new Map(network.nodes.map((node) => [node.name, node.kind]));
  const out: string[][] = [];
  const walk = (node: string, seen: ReadonlySet<string>, path: readonly string[]): void => {
    if (node === to) {
      out.push([...path]);
      return;
    }
    if (node !== from && kinds.get(node) !== "router") return;
    for (const link of linksOf(network, node)) {
      const next = farOf(link, node).node;
      if (!seen.has(next)) walk(next, new Set([...seen, next]), [...path, link.name]);
    }
  };
  if (from !== to) walk(from, new Set([from]), []);
  return out.sort((a, b) => a.length - b.length);
};

/** A static route: the prefix of a far link, and the address of the next node on the way to it. */
export interface NetworkRoute {
  readonly prefix: string;
  readonly via: string;
  readonly device: string;
}

/**
 * This function gives the links on the way from each node to each link, from a search by breadth. The search starts at
 * the far link. Thus each node on a way takes the rest of the same way, and the routes have no loop.
 */
const towards = (network: Network, goal: NetworkLink): ReadonlyMap<string, NetworkLink> => {
  const kinds = new Map(network.nodes.map((node) => [node.name, node.kind]));
  const next = new Map<string, NetworkLink>();
  const queue = goal.ends.map((end) => end.node);
  const seen = new Set(queue);
  for (const node of queue) {
    if (kinds.get(node) !== "router") continue;
    for (const link of linksOf(network, node)) {
      const far = farOf(link, node).node;
      if (seen.has(far)) continue;
      seen.add(far);
      next.set(far, link);
      queue.push(far);
    }
  }
  return next;
};

/** This function gives the static routes of a node: one for each link that the node does not touch and that it can reach. */
export const staticRoutes = (network: Network, node: string): NetworkRoute[] =>
  network.links.flatMap((goal) => {
    if (endAt(goal, node) !== undefined) return [];
    const link = towards(network, goal).get(node);
    return link === undefined ? [] : [{ prefix: prefixOf(goal.ends[0]), via: addressOf(farOf(link, node)), device: endAt(link, node)!.device }];
  });

/** This function gives the path of a packet from a host to another host by the static routes, as link names, or null. */
export const networkRoute = (network: Network, from: string, to: string): string[] | null => {
  const [goal] = linksOf(network, to);
  if (goal === undefined || from === to) return null;
  const next = towards(network, goal);
  const path: string[] = [];
  let at = from;
  while (endAt(goal, at) === undefined) {
    const link = next.get(at);
    if (link === undefined) return null;
    path.push(link.name);
    at = farOf(link, at).node;
  }
  return at === to ? path : [...path, goal.name];
};

/** This function gives true when a packet cannot leave `node` on `link` under a fault. */
const stops = (fault: LinkFault | NetworkControl, link: string, node: string): boolean => {
  if (fault.kind === "none" || fault.link !== link) return false;
  if (fault.kind === "link-down") return true;
  if (fault.at !== node) return false;
  // an ICMP echo is not TCP, thus a reset does not stop it
  return fault.kind === "blackhole" || fault.kind === "reject" || (fault.kind === "loss" && fault.percent === 100);
};

/** This function gives true when each link of a path lets a packet through, in the direction from `from`. */
const passes = (network: Network, path: readonly string[], from: string, fault: LinkFault | NetworkControl): boolean => {
  let node = from;
  for (const name of path) {
    if (stops(fault, name, node)) return false;
    node = farOf(network.links.find((link) => link.name === name)!, node).node;
  }
  return true;
};

/** The reach of a network: for each host, the names of the hosts that answer its ICMP echo, in the order of the nodes. */
export type NetworkReach = Readonly<Record<string, readonly string[]>>;

/**
 * This function gives the law of a network: the hosts that answer each host under a fault. A request and its reply each
 * need a path that lets them through.
 *
 * With static routes, each direction has one path, and a fault on it stops the pair. With BGP, `moved` tells that the
 * routers left the faulted link. Then one other path is sufficient. Before that, a pair with two paths can go through
 * the two of them, thus the law gives only the paths by the static routes.
 */
export const networkReach = (network: Network, fault: LinkFault | NetworkControl = { kind: "none" }, options: { readonly moved?: boolean } = {}): NetworkReach => {
  const hosts = network.nodes.filter((node) => node.kind === "host").map((node) => node.name);
  const goes = (from: string, to: string): boolean => {
    if (options.moved === true && network.routing.protocol === "bgp") return networkPaths(network, from, to).some((path) => passes(network, path, from, fault));
    const path = networkRoute(network, from, to);
    return path !== null && passes(network, path, from, fault);
  };
  return Object.fromEntries(hosts.map((from) => [from, hosts.filter((to) => to !== from && goes(from, to) && goes(to, from))]));
};

/** This function gives a router of a network as the box that `frrConf` writes the configuration of. */
export const routerOf = (network: Network, name: string): Router => {
  const { routing } = network;
  if (routing.protocol !== "bgp") throw new RangeError(`the routes of ${network.name} are static, thus ${name} has no AS number`);
  const kinds = new Map(network.nodes.map((node) => [node.name, node.kind]));
  const links = linksOf(network, name);
  const near = (link: NetworkLink): NetworkEnd => endAt(link, name)!;
  const behind = links.filter((link) => kinds.get(farOf(link, name).node) === "host").map((link) => prefixOf(near(link)));
  return {
    name,
    as: routing.as[name]!,
    id: routing.ids[name]!,
    interfaces: Object.fromEntries(links.map((link) => [near(link).device, near(link).address!])),
    neighbors: links
      .filter((link) => kinds.get(farOf(link, name).node) === "router")
      .map((link) => ({ address: addressOf(farOf(link, name)), as: routing.as[farOf(link, name).node]!, ...(near(link).weight === undefined ? {} : { weight: near(link).weight! }) })),
    ...(behind[0] === undefined ? {} : { network: behind[0] }),
    ...(behind.length > 1 ? { networks: behind.slice(1) } : {}),
  };
};

/** This function gives the configuration of FRRouting for a router of a network. */
export const networkFrrConf = (network: Network, name: string): string => {
  if (network.routing.protocol === "bgp") return frrConf(routerOf(network, name), network.routing.fabric);
  return [
    "frr defaults traditional",
    `hostname ${name}`,
    "ip forwarding",
    "!",
    ...linksOf(network, name).flatMap((link) => [`interface ${endAt(link, name)!.device}`, ` ip address ${endAt(link, name)!.address!}`, "!"]),
    ...staticRoutes(network, name).map((route) => `ip route ${route.prefix} ${route.via}`),
    "",
  ].join("\n");
};

/** This function gives the commands that set the addresses and the routes of a host. Each one can operate again after a `link-down`. */
export const hostCommands = (network: Network, name: string): string[][] => [
  ...linksOf(network, name).flatMap((link) => {
    const { device, address } = endAt(link, name)!;
    return [
      ["ip", "addr", "replace", address!, "dev", device],
      ["ip", "link", "set", device, "up"],
    ];
  }),
  ...staticRoutes(network, name).map((route) => ["ip", "route", "replace", route.prefix, "via", route.via, "dev", route.device]),
];

/** The images and the folder of the files of a lab. */
export interface NetworkFiles {
  /** The folder with one `<router>.conf` for each router, and `daemons`. */
  readonly dir: string;
  /** The image and the folders of a host with no image of its own. */
  readonly host: { readonly image: string };
}

/** This function gives the sysctls of each router of a network. A fabric with equal cost also divides its flows by their ports. */
export const networkSysctls = ({ routing }: Network): Readonly<Record<string, string>> => ({
  "net.ipv4.ip_forward": "1",
  "net.ipv4.conf.all.rp_filter": "0",
  "net.ipv4.conf.default.rp_filter": "0",
  ...(routing.protocol === "bgp" && routing.fabric.equalCost === true ? Object.fromEntries(EQUAL_COST_SYSCTLS.map((line) => line.trim().split(": ") as [string, string])) : {}),
});

/** This function gives the topology file of containerlab for a network. Each link has the MTU of a Docker network. */
export const networkTopology = (lab: string, network: Network, { dir, host }: NetworkFiles): string => {
  const nodes = network.nodes.flatMap((node) =>
    node.kind === "router"
      ? [
          `    ${node.name}:`,
          "      kind: linux",
          `      image: ${node.image ?? FRR_IMAGE}`,
          "      binds:",
          `        - ${dir}/${node.name}.conf:/etc/frr/frr.conf`,
          `        - ${dir}/daemons:/etc/frr/daemons`,
          "      sysctls:",
          ...Object.entries(networkSysctls(network)).map(([key, value]) => `        ${key}: ${value}`),
        ]
      : [
          `    ${node.name}:`,
          "      kind: linux",
          `      image: ${node.image ?? host.image}`,
          ...(node.command === undefined ? [] : [`      cmd: ${JSON.stringify(node.command.join(" "))}`]),
          "      binds:",
          `        - ${dir}/files:/opt/network:ro`,
        ],
  );
  return [
    `name: ${lab}`,
    "mgmt:",
    `  network: clab-${lab}`,
    "  ipv4-subnet: auto",
    "topology:",
    "  nodes:",
    ...nodes,
    "  links:",
    ...network.links.flatMap(({ ends: [a, b] }) => [`    - endpoints: ["${a.node}:${a.device}", "${b.node}:${b.device}"]`, "      mtu: 1500"]),
    "",
  ].join("\n");
};

/** The file `daemons` of each router of a network. A static route needs only the daemons that FRRouting always starts. */
export const NETWORK_DAEMONS: string = DAEMONS;

/** This function gives the arguments of iptables for a fault that answers each packet, without the action. */
const answers = (network: Network, at: string, kind: "reject" | "rst", device: string): string[] => {
  const chain = network.nodes.find((node) => node.name === at)?.kind === "router" ? "FORWARD" : "OUTPUT";
  return kind === "rst" ? [chain, "-o", device, "-p", "tcp", "-j", "REJECT", "--reject-with", "tcp-reset"] : [chain, "-o", device, "-j", "REJECT"];
};

/**
 * This function gives the nodes that get the commands of a fault, with `fault.at` as the first one. The MTU is a value of
 * the full link, thus its fault goes to the two ends. Each other fault goes to one end.
 */
export const linkFaultNodes = (network: Network, fault: LinkFault): string[] => {
  const ends = network.links.find((link) => link.name === fault.link)!.ends.map((end) => end.node);
  return fault.kind === "mtu" ? [fault.at, ...ends.filter((node) => node !== fault.at)] : [fault.at];
};

/**
 * This function gives the commands that apply a fault (`on`) or that clear it (`off`), for the network namespace of the
 * node `fault.at`. `linkFaultNodes` gives each node that needs its commands. A device that goes down loses its routes. Thus the clear of a `link-down` sets the routes of a host again.
 */
export const linkFaultCommands = (network: Network, fault: LinkFault | NetworkControl, state: "on" | "off"): string[][] => {
  if (fault.kind === "none") return [];
  const { device } = endAt(network.links.find((link) => link.name === fault.link)!, fault.at)!;
  const netem = (...words: string[]): string[][] => [state === "on" ? ["tc", "qdisc", "replace", "dev", device, "root", "netem", ...words] : ["tc", "qdisc", "del", "dev", device, "root"]];
  switch (fault.kind) {
    case "loss":
      return netem("loss", `${fault.percent}%`);
    case "blackhole":
      return netem("loss", "100%");
    case "delay":
      return netem("delay", `${fault.ms}ms`, ...(fault.jitterMs === 0 ? [] : [`${fault.jitterMs}ms`]));
    case "mtu":
      return [["ip", "link", "set", device, "mtu", state === "on" ? String(fault.bytes) : "1500"]];
    case "link-down":
      if (state === "on") return [["ip", "link", "set", device, "down"]];
      return network.nodes.find((node) => node.name === fault.at)?.kind === "host" ? hostCommands(network, fault.at) : [["ip", "link", "set", device, "up"]];
    case "reject":
    case "rst":
      return [["iptables", state === "on" ? "-I" : "-D", ...answers(network, fault.at, fault.kind, device)]];
  }
};

/** The counters of the device of a fault, and the state of the device. */
export interface LinkCounters {
  readonly up: boolean;
  readonly mtu: number;
  /** The count of the packets that the device sent. */
  readonly sent: number;
  /** The packets that the queue of netem saw and dropped, or null when the device has no netem. */
  readonly netem: { readonly packets: number; readonly drops: number } | null;
  /** The packets that a rule of `reject` or `rst` answered. */
  readonly answered: number;
  /** The packets of the node that were too long for the next device and that no router can divide (`IpFragFails`). */
  readonly tooLong: number;
}

/** The outputs of the four commands that read the counters of a device. */
export interface LinkCounterTexts {
  /** The output of `ip -s -j link show dev DEVICE`. */
  readonly link: string;
  /** The output of `tc -s -j qdisc show dev DEVICE`. */
  readonly qdisc: string;
  /** The output of `iptables-save -c -t filter`. */
  readonly rules: string;
  /** The text of `/proc/net/snmp`. */
  readonly snmp: string;
}

/** This function reads the counters of a device from the outputs of its commands. */
export const linkCounters = (texts: LinkCounterTexts): LinkCounters => {
  const [link] = JSON.parse(texts.link) as Array<{ flags?: string[]; mtu?: number; stats64?: { tx?: { packets?: number } } }>;
  if (link?.mtu === undefined || link.stats64?.tx?.packets === undefined) throw new Error(`the device has no counters: ${texts.link}`);
  const netem = (JSON.parse(texts.qdisc) as Array<{ kind?: string; packets?: number; drops?: number }>).find((qdisc) => qdisc.kind === "netem");
  const answered = [...texts.rules.matchAll(/^\[(\d+):\d+\] -A (?:FORWARD|OUTPUT) .*-j REJECT/gm)].reduce((sum, found) => sum + Number(found[1]), 0);
  const [names, values] = texts.snmp.split("\n").filter((line) => line.startsWith("Ip: ")).map((line) => line.split(" "));
  const at = names?.indexOf("FragFails") ?? -1;
  if (values === undefined || at === -1) throw new Error("the node has no counter FragFails");
  return {
    up: link.flags?.includes("UP") === true,
    mtu: link.mtu,
    sent: link.stats64.tx.packets,
    netem: netem === undefined ? null : { packets: netem.packets ?? 0, drops: netem.drops ?? 0 },
    answered,
    tooLong: Number(values[at]),
  };
};

/**
 * This function gives the reason that a fault did not act on a packet, or null when it did. `before` is from before the
 * fault, and `after` is from the end of the case with the fault still there. A fault that did not act gives no read.
 */
export const idleFault = (network: Network, fault: LinkFault | NetworkControl, before: LinkCounters, after: LinkCounters): string | null => {
  switch (fault.kind) {
    case "none":
      return null;
    case "link-down":
      return after.up ? `the device of ${fault.link} at ${fault.at} is up` : null;
    case "loss":
    case "blackhole":
      return (after.netem?.drops ?? 0) > 0 ? null : `netem dropped no packet at ${fault.at}`;
    case "delay":
      return (after.netem?.packets ?? 0) > 0 ? null : `netem held no packet at ${fault.at}`;
    case "reject":
    case "rst":
      return after.answered > before.answered ? null : `the rule answered no packet at ${fault.at}`;
    case "mtu":
      if (after.mtu !== fault.bytes) return `the MTU at ${fault.at} is ${after.mtu}, not ${fault.bytes}`;
      // a host divides its own data by the MTU of its device, thus a host has no packet that is too long
      if (network.nodes.find((node) => node.name === fault.at)?.kind === "host") return after.sent > before.sent ? null : `${fault.at} sent no packet`;
      return after.tooLong > before.tooLong ? null : `no packet at ${fault.at} was longer than ${fault.bytes} bytes`;
  }
};

/** This function gives a network with one more host on a router, with a link of its own. A sibling of a lab is such a host. */
export const withHost = (network: Network, router: string, host: NetworkNode & { readonly kind: "host" }, subnet: string): Network => {
  const parsed = subnetOf(subnet);
  if (parsed === null || parsed.length > 30) throw new RangeError(`${subnet} is not a subnet with a place for two addresses`);
  const used = new Set(linksOf(network, router).map((link) => endAt(link, router)!.device));
  let port = 1;
  while (used.has(`eth${port}`)) port += 1;
  const end = (node: string, device: string, offset: number): NetworkEnd => ({ node, device, address: `${dottedOf(parsed.first + offset)}/${parsed.length}` });
  const link: NetworkLink = { name: `${router}-${host.name}`, ends: [end(router, `eth${port}`, 1), end(host.name, "eth1", 2)] };
  return { ...network, nodes: [...network.nodes, host], links: [...network.links, link] };
};

/** This function gives the leaves and the spines of a fabric as a network, from the routers of `fabric.ts`. */
const fabricNetwork = (name: string, fabric: Fabric): Network => {
  const owner = new Map(ROUTERS.flatMap((router) => Object.entries(router.interfaces).map(([device, address]) => [address.split("/")[0]!, { node: router.name, device, address }] as const)));
  const links = ROUTERS.flatMap((router): NetworkLink[] =>
    router.remote === undefined
      ? []
      : router.neighbors.map((neighbor): NetworkLink => {
          const far = owner.get(neighbor.address)!;
          const [device, address] = Object.entries(router.interfaces)[router.neighbors.indexOf(neighbor)]!;
          return { name: `${router.name}-${far.node}`, ends: [{ node: router.name, device, address, ...(neighbor.weight === undefined ? {} : { weight: neighbor.weight }) }, far] };
        }),
  );
  const side = (host: string, leaf: string, address: string): NetworkLink => {
    const device = "eth3";
    return { name: `${leaf}-${host}`, ends: [{ node: leaf, device, address: ROUTERS.find((router) => router.name === leaf)!.interfaces[device]! }, { node: host, device: FABRIC_DEVICE, address: `${address}/24` }] };
  };
  return {
    format: NETWORK_FORMAT,
    name,
    nodes: [{ name: "client", kind: "host" }, ...ROUTERS.map((router): NetworkNode => ({ name: router.name, kind: "router" })), { name: "target", kind: "host" }],
    links: [...links, side("client", "leaf1", FABRIC_CLIENT), side("target", "leaf2", FABRIC_TARGET)],
    routing: { protocol: "bgp", fabric, as: Object.fromEntries(ROUTERS.map((router) => [router.name, router.as])), ids: Object.fromEntries(ROUTERS.map((router) => [router.name, router.id])) },
  };
};

/**
 * This function gives the network of a topology, thus a law reads each topology in one form. A chain gives one link for
 * each network of Docker, with no address, because Docker chooses it. A proxy is a host: it ends each connection, and it
 * sends no packet of another node on. A fabric gives its leaves and its spines.
 */
export const networkOfTopology = (topology?: Topology): Network => {
  const name = (topology?.name ?? "direct").toLowerCase().replace(/[^a-z0-9-]/g, "-");
  if (topology?.fabric !== undefined) return fabricNetwork(name, topology.fabric);
  const chain: NetworkNode[] = [{ name: "client", kind: "host" }, ...(topology?.hops ?? []).map((hop): NetworkNode => ({ name: hop.name, kind: hop.kind === "router" ? "router" : "host" })), { name: "target", kind: "host" }];
  return {
    format: NETWORK_FORMAT,
    name,
    nodes: chain,
    links: chain.slice(1).map((node, at): NetworkLink => ({ name: `link-${at}`, ends: [{ node: chain[at]!.name, device: at === 0 ? "eth0" : "eth1" }, { node: node.name, device: "eth0" }] })),
    routing: { protocol: "static" },
  };
};

/** This function gives the link of two nodes with a subnet of two addresses. */
const joined = (name: string, a: readonly [string, string], b: readonly [string, string], third: number): NetworkLink => ({
  name,
  ends: [
    { node: a[0], device: a[1], address: `198.18.${third}.1/30` },
    { node: b[0], device: b[1], address: `198.18.${third}.2/30` },
  ],
});

/**
 * This network is the sample of a consumer that finds the cause of a network fault. It has a client, three routers in a
 * line, a target and a reference on HTTPS, and a resolver on DNS. Its six links have the addresses of RFC 2544, thus it is
 * no real network. The reference and the resolver are behind the last router with the target. A fault of the link of the
 * target stops the target only.
 */
export const DIAGNOSIS_NETWORK: Network = {
  format: NETWORK_FORMAT,
  name: "diagnosis",
  nodes: [
    { name: "client", kind: "host" },
    { name: "r1", kind: "router" },
    { name: "r2", kind: "router" },
    { name: "r3", kind: "router" },
    { name: "target", kind: "host" },
    { name: "reference", kind: "host" },
    { name: "resolver", kind: "host" },
  ],
  links: [
    joined("access", ["client", "eth1"], ["r1", "eth1"], 1),
    joined("provider", ["r1", "eth2"], ["r2", "eth1"], 2),
    joined("transit", ["r2", "eth2"], ["r3", "eth1"], 3),
    joined("to-target", ["r3", "eth2"], ["target", "eth1"], 4),
    joined("to-reference", ["r3", "eth3"], ["reference", "eth1"], 5),
    joined("to-resolver", ["r3", "eth4"], ["resolver", "eth1"], 6),
  ],
  routing: { protocol: "static" },
};
