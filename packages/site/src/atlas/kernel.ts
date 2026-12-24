/**
 * One packet in the kernel of a host. The rules, the routes and the packet are records. The walk of
 * `@mark1russell7/automata` gives each rule that the packet meets, and this file puts the walk on the parts of the stack.
 * The steps have no time here: no law of this repository gives the time of a rule.
 */
import { CONNTRACK_PRIORITY, chooseRoute, netfilterPath, storedChanges, type NetfilterChain, type NetfilterHook, type NetfilterHost, type NetfilterPacket, type NetfilterPath, type NetfilterVisit, type Route } from "@mark1russell7/automata";
import type { PartFact } from "./part.ts";
import { readRuleset, ruleText, verdictText, type Ruleset } from "./read/nft.ts";
import { KUBE_RULES, ROUTER_RULES, SERVER_RULES } from "./samples/rulesets.ts";
import type { Scene, SceneLink, SceneNode } from "./scene.ts";
import { inSequence, type Step, type Story } from "./story.ts";

/** An address that a reader can choose, with its name. */
export interface NamedAddress {
  readonly label: string;
  readonly address: string;
}

/** A host of the page: its rules, its routes, its addresses and the peers that a reader can choose. */
export interface KernelHost {
  readonly id: string;
  readonly label: string;
  readonly rules: Ruleset;
  readonly routes: readonly Route[];
  readonly addresses: readonly string[];
  readonly peers: readonly NamedAddress[];
}

const NO_RULES: Ruleset = { chains: [], unknown: [] };

/** The sample hosts, by their id. */
export const HOSTS: readonly KernelHost[] = [
  {
    id: "server",
    label: "A server",
    rules: readRuleset(SERVER_RULES),
    addresses: ["192.0.2.10"],
    routes: [
      { prefix: "192.0.2.0", length: 24, device: "eth0" },
      { prefix: "0.0.0.0", length: 0, device: "eth0", via: "192.0.2.1" },
    ],
    peers: [
      { label: "The server", address: "192.0.2.10" },
      { label: "A client", address: "203.0.113.7" },
      { label: "A blocked client", address: "198.51.100.9" },
    ],
  },
  {
    id: "router",
    label: "A router",
    rules: readRuleset(ROUTER_RULES),
    addresses: ["203.0.113.2", "192.168.1.1"],
    routes: [
      { prefix: "192.168.1.0", length: 24, device: "lan0" },
      { prefix: "203.0.113.0", length: 24, device: "wan0" },
      { prefix: "0.0.0.0", length: 0, device: "wan0", via: "203.0.113.1" },
    ],
    peers: [
      { label: "The router, outside", address: "203.0.113.2" },
      { label: "A host inside", address: "192.168.1.20" },
      { label: "The web server inside", address: "192.168.1.10" },
      { label: "A host outside", address: "198.51.100.9" },
    ],
  },
  {
    id: "node",
    label: "A Kubernetes node",
    rules: readRuleset(KUBE_RULES),
    addresses: ["10.0.0.1"],
    routes: [
      { prefix: "10.0.0.0", length: 24, device: "eth0" },
      { prefix: "10.244.0.0", length: 24, device: "cni0" },
      { prefix: "10.244.1.0", length: 24, device: "eth0", via: "10.0.0.2" },
      { prefix: "0.0.0.0", length: 0, device: "eth0", via: "10.0.0.254" },
    ],
    peers: [
      { label: "The Service", address: "10.96.0.80" },
      { label: "A Service with no pod", address: "10.96.0.90" },
      { label: "A pod on this node", address: "10.244.0.9" },
      { label: "A client outside", address: "192.0.2.7" },
    ],
  },
  { id: "plain", label: "A host with no rules", rules: NO_RULES, addresses: ["192.0.2.10"], routes: [{ prefix: "192.0.2.0", length: 24, device: "eth0" }], peers: [{ label: "This host", address: "192.0.2.10" }, { label: "A neighbour", address: "192.0.2.20" }, { label: "A host with no route", address: "203.0.113.7" }] },
];

/** This function gives a sample host by its id. An unknown id throws a `RangeError`. */
export const hostById = (id: string): KernelHost => {
  const host = HOSTS.find((each) => each.id === id);
  if (host === undefined) throw new RangeError(`no sample host has the id ${id}`);
  return host;
};

export interface KernelSettings {
  readonly host: string;
  readonly from: NetfilterHost["from"];
  readonly source: string;
  readonly destination: string;
  readonly protocol: "tcp" | "udp" | "icmp";
  readonly port: number;
  readonly state: "new" | "established";
  /** the random draw, from 0 to 1 */
  readonly draw: number;
}

export const KERNEL_DEFAULTS: KernelSettings = { host: "server", from: "wire", source: "203.0.113.7", destination: "192.0.2.10", protocol: "tcp", port: 443, state: "new", draw: 0 };

const kube: Partial<KernelSettings> = { host: "node", source: "192.0.2.7", destination: "10.96.0.80", port: 80 };
export const KERNEL_PRESETS: ReadonlyArray<{ readonly id: string; readonly label: string; readonly settings: Partial<KernelSettings> }> = [
  { id: "accept", label: "A request to a server", settings: {} },
  { id: "policy", label: "A port with no rule", settings: { port: 5432 } },
  { id: "blocked", label: "A blocked client", settings: { source: "198.51.100.9" } },
  { id: "masquerade", label: "Out through a router", settings: { host: "router", source: "192.168.1.20", destination: "198.51.100.9" } },
  { id: "forward", label: "A port forward", settings: { host: "router", source: "198.51.100.9", destination: "203.0.113.2", port: 8443 } },
  { id: "service", label: "To a Kubernetes Service", settings: kube },
  { id: "later", label: "A later packet of it", settings: { ...kube, state: "established" } },
  { id: "send", label: "A program sends", settings: { from: "program", source: "192.0.2.10", destination: "203.0.113.7" } },
];

/** The device that a packet from the wire comes in on: the device of the route back to its source. */
const deviceTo = (host: KernelHost, address: string): string | undefined => chooseRoute(host.routes, address)?.device;

const packetOf = (settings: KernelSettings, host: KernelHost): NetfilterPacket => {
  const { protocol, source, destination, port, state, draw, from } = settings;
  const inward = from === "wire" ? deviceTo(host, source) : undefined;
  return { protocol, source, destination, state, draw, ...(protocol === "icmp" ? {} : { sourcePort: 40_000, destinationPort: port }), ...(inward === undefined ? {} : { in: inward }) };
};

/** This function walks the packet of the settings through the rules of its host. A later packet gets the changes that conntrack holds from the first one. */
export const kernelPath = (settings: KernelSettings, host: KernelHost = hostById(settings.host)): NetfilterPath => {
  const packet = packetOf(settings, host);
  const base: NetfilterHost = { from: settings.from, routes: host.routes, addresses: host.addresses };
  if (settings.state === "new") return netfilterPath(host.rules.chains, packet, base);
  const first: NetfilterPacket = { ...packet, state: "new" };
  return netfilterPath(host.rules.chains, packet, { ...base, stored: storedChanges(first, netfilterPath(host.rules.chains, first, base)) });
};

const HOOKS: readonly NetfilterHook[] = ["prerouting", "input", "forward", "output", "postrouting"];
const PAGE = { text: "The settings of this page" };

const link = (from: string, to: string, kind: SceneLink["kind"] = "call"): SceneLink => ({ from, to, kind });

/** The parts of the stack, on the lines of the drawing, and the links between them. */
const NODES: readonly string[] = ["program", "epoll", "socket", "tcp", "prerouting", "routes", "forward", "postrouting", "neighbour", "conntrack", "nat", "ruleset", "input", "output", "driver", "xdp", "gro", "tc-ingress", "tc-egress", "qdisc", "gso", "nic"];
const LINKS: readonly SceneLink[] = [
  link("nic", "driver", "bus"),
  link("driver", "xdp"),
  link("xdp", "gro"),
  link("gro", "tc-ingress"),
  link("tc-ingress", "prerouting"),
  link("prerouting", "conntrack", "lookup"),
  link("prerouting", "nat", "lookup"),
  link("prerouting", "routes"),
  link("routes", "input"),
  link("routes", "forward"),
  link("routes", "output"),
  link("forward", "postrouting"),
  link("output", "conntrack", "lookup"),
  link("output", "nat", "lookup"),
  link("output", "postrouting"),
  link("postrouting", "nat", "lookup"),
  link("postrouting", "neighbour"),
  link("neighbour", "tc-egress"),
  link("tc-egress", "qdisc"),
  link("qdisc", "gso"),
  link("gso", "driver"),
  link("input", "tcp"),
  link("tcp", "routes", "lookup"),
  link("tcp", "socket"),
  link("socket", "epoll"),
  link("epoll", "program"),
  link("program", "socket"),
];

const endpointText = (address: string, port: number | undefined): string => (port === undefined ? address : `${address}, port ${port}`);

/** This function gives the steps of one hook: conntrack, each rule, and each change of an address. */
const hookSteps = (hook: NetfilterHook, visits: readonly NetfilterVisit[], before: NetfilterPacket, after: NetfilterPacket): Step[] => {
  const steps: Step[] = [];
  const at = (label: string, more: Partial<Step> = {}): void => {
    steps.push({ token: "packet", from: hook, to: hook, label, takes: 0, ...more });
  };
  let asked = hook !== "prerouting" && hook !== "output";
  const ask = (): void => {
    if (asked) return;
    asked = true;
    at("Conntrack looks for the connection of the packet.", { to: "conntrack", verdict: after.state });
  };
  let now = before;
  const change = (next: NetfilterPacket, by: string): void => {
    const target = next.destination !== now.destination || next.destinationPort !== now.destinationPort;
    if (target) at(`${by} a new destination: ${endpointText(next.destination, next.destinationPort)}.`, { to: "nat" });
    if (next.source !== now.source || next.sourcePort !== now.sourcePort) at(`${by} a new source: ${endpointText(next.source, next.sourcePort)}.`, { to: "nat" });
    now = next;
  };
  for (const visit of visits) {
    if (visit.priority >= CONNTRACK_PRIORITY) ask();
    const { chain, rule, verdict, matched } = visit;
    const nat = verdict !== null && ["dnat", "snat", "masquerade", "redirect"].includes(verdict.kind);
    // a rule after the place of NAT sees the change that conntrack holds
    if (!nat) change(visit.packet, "Conntrack writes");
    const name = `${chain.table}, ${chain.name}`;
    const label = rule === null ? `${name}: no rule gave a verdict, thus the policy` : `${name}, rule ${rule + 1}: ${ruleText(chain.rules[rule]!)}`;
    at(label, { verdict: matched === false ? "no match" : verdict === null ? "goes on" : matched === "unknown" || verdict.kind === "unknown" ? "not known" : verdictText(verdict) });
    if (nat) change(visit.packet, "NAT writes");
  }
  ask();
  change(after, "Conntrack writes");
  return steps;
};

/** This function gives the sentence of the end of the packet. */
const headlineOf = (path: NetfilterPath): string => {
  const visits = path.hooks.flatMap((each) => each.visits);
  const rules = visits.filter((visit) => visit.rule !== null).length;
  const met = `The packet meets ${rules} ${rules === 1 ? "rule" : "rules"} in ${path.hooks.length} ${path.hooks.length === 1 ? "hook" : "hooks"}.`;
  const last = visits.at(-1);
  const where = path.hooks.at(-1)?.hook ?? "output";
  if (path.end === "program") return `${met} It gets to the program.`;
  if (path.end === "wire") return `${met} It leaves on ${path.packet.out ?? "a device"} to ${endpointText(path.packet.destination, path.packet.destinationPort)}, from ${path.packet.source}.`;
  if (path.end === "no route") return `${met} The kernel has no route to ${path.packet.destination}.`;
  if (path.end === "uncertain") return `${met} A rule of the hook ${where} has an expression that this page does not know, thus the end is not known.`;
  return `${met} ${last?.rule === null ? `The policy of the chain ${last.chain.name}` : `A rule of the chain ${last?.chain.name ?? ""}`} drops it in the hook ${where}.`;
};

const step = (from: string, to: string, label: string, more: Partial<Step> = {}): Step => ({ token: "packet", from, to, label, takes: 0, ...more });

/** The scene, the story and the walk of the settings. */
export interface KernelView {
  readonly scene: Scene;
  readonly story: Story;
  readonly path: NetfilterPath;
}

/** This function gives the scene and the story of one packet. Another host than a sample host can come from the records of a real one. */
export const kernelOf = (settings: KernelSettings, host: KernelHost = hostById(settings.host)): KernelView => {
  const path = kernelPath(settings, host);
  const steps: Step[] = [];
  const inward = settings.from === "wire";
  if (inward) {
    steps.push(
      step("nic", "driver", "NAPI takes the frame from the ring."),
      step("driver", "xdp", "No XDP program is on this device.", { verdict: "pass" }),
      step("xdp", "gro", "GRO joins it with the frames of its flow."),
      step("gro", "tc-ingress", "tc has no filter on this device.", { verdict: "pass" }),
      step("tc-ingress", "prerouting", "The packet enters the IP layer."),
    );
  } else {
    steps.push(
      step("program", "socket", "The program writes to its socket.", { token: "call" }),
      step("socket", "tcp", `${settings.protocol === "tcp" ? "TCP makes a segment" : "The kernel makes a packet"} for ${endpointText(settings.destination, settings.protocol === "icmp" ? undefined : settings.port)}.`),
      step("tcp", "routes", "The kernel looks for the route of the destination."),
    );
    if (path.hooks.length > 0) steps.push(step("routes", "output", "The packet goes to the hook output."));
  }
  let before = packetOf(settings, host);
  path.hooks.forEach(({ hook, visits, packet }, index) => {
    steps.push(...hookSteps(hook, visits, before, packet));
    const next = path.hooks[index + 1]?.hook;
    if (hook === "prerouting" && (next !== undefined || path.end === "no route")) steps.push(step("prerouting", "routes", `The kernel looks for the route to ${packet.destination}.`, path.end === "no route" ? { verdict: "no route" } : {}));
    if (hook === "output" && packet.destination !== before.destination) steps.push(step("output", "routes", "The destination is new, thus the kernel looks for a route again."), step("routes", "output", "The packet goes on."));
    if (next === "input" || next === "forward") steps.push(step("routes", next, next === "input" ? "The address is of this host." : `The packet goes on to ${path.hooks[index + 1]!.packet.out ?? "a device"}.`));
    if (next === "postrouting") steps.push(step(hook, next, "The packet leaves the host."));
    before = packet;
  });
  if (path.end === "wire") {
    const via = chooseRoute(host.routes, path.packet.destination)?.via;
    steps.push(
      step("postrouting", "neighbour", `The kernel looks for the MAC address of ${via ?? path.packet.destination}.`),
      step("neighbour", "tc-egress", "tc has no filter on this device.", { verdict: "pass" }),
      step("tc-egress", "qdisc", "The packet waits in the queue of the device."),
      step("qdisc", "gso", "GSO cuts a large packet into frames."),
      step("gso", "driver", "The driver writes the descriptors."),
      step("driver", "nic", "The card reads the frame and sends it."),
    );
  }
  if (path.end === "program") {
    if (inward) steps.push(step("input", "tcp", `${settings.protocol === "tcp" ? "TCP" : "The kernel"} looks for the socket.`), step("tcp", "socket", "The data goes into the receive buffer."));
    if (inward) steps.push(step("socket", "epoll", "The socket goes into the ready list.", { token: "call" }), step("epoll", "program", "epoll_wait returns, and the program reads.", { token: "call" }));
  }

  const walked = new Set<string>(path.hooks.map((each) => each.hook));
  const touched = new Set(steps.flatMap((each) => [each.from, each.to]));
  const last = path.hooks.at(-1)?.hook;
  const stateOf = (id: string): string | undefined => {
    if (HOOKS.some((hook) => hook === id)) return !walked.has(id) ? "idle" : id === last && path.end === "drop" ? "drop" : id === last && path.end === "uncertain" ? "uncertain" : "up";
    if (id === "routes") return path.end === "no route" ? "none" : "found";
    if (id === "ruleset") return host.rules.chains.length === 0 ? "none" : "up";
    if (id === "xdp" || id === "tc-ingress" || id === "tc-egress") return "none";
    if (id === "epoll") return touched.has(id) ? "ready" : "waits";
    return ["conntrack", "nat", "neighbour", "gro", "gso"].includes(id) && !touched.has(id) ? "idle" : undefined;
  };
  const counts = (id: string): PartFact[] => {
    if (id === "ruleset") return [{ label: "Rules of this host", value: `${host.rules.chains.reduce((sum, chain) => sum + chain.rules.length, 0)} in ${host.rules.chains.length} chains`, source: PAGE }];
    if (id === "routes") return [{ label: "Routes of this host", value: String(host.routes.length), source: PAGE }];
    const chains = host.rules.chains.filter((chain) => chain.base?.hook === id);
    return chains.length === 0 ? [] : [{ label: "Base chains", value: chains.map((chain) => `${chain.table} ${chain.name}, priority ${chain.base!.priority}`).join(". "), source: PAGE }];
  };
  const nodes = NODES.map((id): SceneNode => {
    const state = stateOf(id);
    return { id, part: id, ...(state === undefined ? {} : { state }), facts: counts(id) };
  });
  return { scene: { id: "kernel", title: `One packet in the kernel of ${host.label.toLowerCase()}`, kind: "sample", nodes, links: LINKS }, story: { headline: headlineOf(path), hops: inSequence(steps) }, path };
};

/** A row of the rules of a host: the words of the rule, and what it did with the packet. */
export interface RuleRow {
  readonly text: string;
  /** the last result for the packet. `null` tells that the packet did not meet the rule */
  readonly result: string | null;
}

/** This function gives the rules of each chain, with the result for the packet. A chain is one group of rows. */
export const ruleRows = (chains: readonly NetfilterChain[], path: NetfilterPath): Array<{ readonly chain: NetfilterChain; readonly title: string; readonly rows: readonly RuleRow[] }> => {
  const visits = path.hooks.flatMap((each) => each.visits);
  const resultOf = (chain: NetfilterChain, rule: number | null): string | null => {
    const visit = visits.findLast((each) => each.chain === chain && each.rule === rule);
    if (visit === undefined) return null;
    if (visit.matched === false) return "no match";
    return visit.verdict === null ? "goes on" : visit.matched === "unknown" || visit.verdict.kind === "unknown" ? "not known" : verdictText(visit.verdict);
  };
  return chains.map((chain) => ({
    chain,
    title: chain.base === undefined ? `${chain.table}, ${chain.name}` : `${chain.table}, ${chain.name}: the hook ${chain.base.hook}, priority ${chain.base.priority}`,
    rows: [...chain.rules.map((rule, index): RuleRow => ({ text: ruleText(rule), result: resultOf(chain, index) })), ...(chain.base === undefined ? [] : [{ text: `the policy: ${chain.base.policy}`, result: resultOf(chain, null) }])],
  }));
};
