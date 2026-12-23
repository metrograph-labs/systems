/**
 * A host or a cluster from its records, as scenes of the atlas. The records come from the output of commands that a person
 * gives (`./read/`), and the scenes have the same parts as the samples. This module is pure, and it keeps nothing.
 */
import { chooseRoute, type NetfilterChain, type NetfilterVerdict } from "@mark1russell7/automata";
import type { KernelHost, NamedAddress } from "./kernel.ts";
import type { PartFact, Source } from "./part.ts";
import { readCluster, type Cluster, type ClusterEndpoint } from "./read/cluster.ts";
import { featuresOf, readCardSettings, readLinks, readPci, readRoutes, readSysNet, type CardSettings, type HostLink, type HostRoutes, type PciCard, type SysDevice } from "./read/host.ts";
import { jsonValues } from "./read/json.ts";
import { readRuleset, type Ruleset } from "./read/nft.ts";
import type { NicFeatures } from "./records/nics.ts";
import type { Scene, SceneLink, SceneNode } from "./scene.ts";
import { inSequence, type Step, type Story } from "./story.ts";

// ---------------------------------------------------------------------------------------------
// the records
// ---------------------------------------------------------------------------------------------

/** The inputs of a host: the command, and what its output adds. */
export const HOST_INPUTS = [
  { id: "links", label: "The devices", command: "ip -d -j address" },
  { id: "routes", label: "The routes", command: "ip -j route" },
  { id: "rules", label: "The rules", command: "sudo nft -j list ruleset" },
  { id: "pci", label: "The cards", command: "lspci -D -vmmk" },
  { id: "sys", label: "The files of the kernel", command: "ls -l /sys/class/net; ls -d /sys/class/net/*/queues/* /sys/class/net/*/device/physfn; grep -sH . /sys/class/net/*/speed" },
  { id: "cards", label: "The settings of each card", command: "ethtool --json -l eth0; ethtool --json -g eth0; ethtool --json -k eth0" },
] as const;

export type HostInput = (typeof HOST_INPUTS)[number]["id"];
export type HostTexts = Partial<Readonly<Record<HostInput, string>>>;

export interface HostRecords {
  readonly links: readonly HostLink[];
  readonly routes: HostRoutes;
  readonly rules: Ruleset;
  readonly pci: readonly PciCard[];
  readonly sys: ReadonlyMap<string, SysDevice>;
  readonly cards: ReadonlyMap<string, CardSettings>;
  /** what a reader did not understand, in plain words */
  readonly problems: readonly string[];
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** This function reads the outputs of one host. An output with a fault gives a problem, and the other outputs stay. */
export const readHost = (texts: HostTexts): HostRecords => {
  const problems: string[] = [];
  const read = <T>(id: HostInput, reader: (text: string) => T, none: T): T => {
    const text = texts[id] ?? "";
    if (text.trim() === "") return none;
    try {
      return reader(text);
    } catch (error) {
      problems.push(`${HOST_INPUTS.find((each) => each.id === id)!.label}: ${messageOf(error)}`);
      return none;
    }
  };
  const links = read("links", readLinks, []);
  const routes = read("routes", readRoutes, { routes: [], left: [] });
  const rules = read("rules", (text) => readRuleset(jsonValues(text)[0]), { chains: [], unknown: [] });
  const [pci, sys, cards] = [read("pci", readPci, []), read("sys", readSysNet, new Map<string, SysDevice>()), read("cards", readCardSettings, new Map<string, CardSettings>())];
  if (links.some((link) => link.vague && sys.get(link.name) === undefined)) problems.push("The devices: the output has no details, thus the kind of a device is not known. Add -d to the command.");
  problems.push(...routes.left);
  if (rules.unknown.length > 0) problems.push(`The rules: ${rules.unknown.length} expressions are not known. A walk that needs one of them has no sure end.`);
  return { links, routes, rules, pci, sys, cards, problems };
};

// ---------------------------------------------------------------------------------------------
// the parts of a host
// ---------------------------------------------------------------------------------------------

const from = (text: string): Source => ({ text });
const fact = (label: string, value: string, command: string): PartFact => ({ label, value, source: from(command) });

const KINDS: Readonly<Record<string, string>> = {
  veth: "veth",
  bridge: "bridge",
  bond: "bond",
  team: "bond",
  tun: "tun",
  macvlan: "macvlan",
  macvtap: "macvlan",
  ipvlan: "ipvlan",
  ipvtap: "ipvlan",
  vlan: "vlan",
  ...Object.fromEntries(["vxlan", "geneve", "gre", "gretap", "ip6gre", "ip6gretap", "ipip", "sit", "ip6tnl", "wireguard", "vti", "vti6", "xfrm"].map((kind) => [kind, "tunnel"])),
};

/** A card of a host with its records from all the outputs. */
export interface HostCard {
  readonly link: HostLink;
  readonly bus: string;
  readonly isFunction: boolean;
  readonly driver?: string;
  readonly pci?: PciCard;
  readonly settings?: CardSettings;
  readonly speed?: number;
  /** the queues that the card uses. Without a record, the count is not known */
  readonly queues?: { readonly rx: number; readonly tx: number };
  readonly features: NicFeatures;
}

/** This function joins the outputs for each device that has hardware below it. The PCI slot joins a device and its card. */
export const cardsOf = (host: HostRecords): HostCard[] =>
  host.links.flatMap((link): HostCard[] => {
    const sys = host.sys.get(link.name);
    const bus = sys?.bus ?? link.bus;
    if (link.loopback || link.kind !== "" || sys?.virtual === true || (bus === undefined && sys?.virtual === undefined)) return [];
    const slot = sys?.slot ?? link.slot;
    const pci = slot === undefined ? undefined : host.pci.find((card) => card.slot === slot);
    const settings = host.cards.get(link.name);
    const rx = settings?.rx ?? sys?.rx ?? link.queues?.rx;
    const tx = settings?.tx ?? sys?.tx ?? link.queues?.tx;
    const queues = rx === undefined || tx === undefined ? undefined : { rx, tx };
    const driver = pci?.driver ?? (bus === "virtio" ? "virtio_net" : undefined);
    return [
      {
        link,
        bus: bus ?? "not known",
        isFunction: sys?.isFunction === true || /virtual function/i.test(pci?.model ?? ""),
        features: featuresOf(settings, queues),
        ...(driver === undefined ? {} : { driver }),
        ...(pci === undefined ? {} : { pci }),
        ...(settings === undefined ? {} : { settings }),
        ...(sys?.speed === undefined ? {} : { speed: sys.speed }),
        ...(queues === undefined ? {} : { queues }),
      },
    ];
  });

const stateOf = (link: HostLink): string => (!link.up ? "down" : link.carrier ? "up" : "no-carrier");
/** A driver has no state for a link that is down: it does not see packets then. */
const driverState = (link: HostLink): string => (link.up && link.carrier ? "up" : "idle");

const deviceNode = (link: HostLink, card: HostCard | undefined): SceneNode => {
  const part = link.loopback ? "loopback" : card !== undefined ? (card.driver === "virtio_net" ? "virtio-net" : "driver") : (KINDS[link.kind] ?? "kernel-device");
  const state = part === "driver" ? driverState(link) : part === "loopback" ? (link.up ? "up" : "down") : stateOf(link);
  const command = HOST_INPUTS[0].command;
  return {
    id: `device ${link.name}`,
    part,
    label: link.name,
    state,
    facts: [
      ...(link.addresses.length === 0 ? [] : [fact("Its addresses", link.addresses.map(({ address, length }) => `${address}/${length}`).join(", "), command)]),
      ...(link.kind === "" ? [] : [fact("Its kind", link.kind, command)]),
      ...(link.mtu === undefined ? [] : [fact("MTU", link.mtu.toLocaleString("en-US"), command)]),
      ...(link.qdisc === undefined ? [] : [fact("Its queue discipline", link.qdisc, command)]),
      ...(link.elsewhere ? [fact("Its other end", "in another network namespace", command)] : []),
      ...(card?.driver === undefined ? [] : [fact("Its driver", card.driver, HOST_INPUTS[3].command)]),
    ],
  };
};

const cardNode = ({ link, pci, bus, speed, isFunction, queues, features }: HostCard): SceneNode => ({
  id: `card ${link.name}`,
  part: isFunction ? "vf" : "nic",
  label: link.name,
  state: isFunction ? "up" : stateOf(link),
  facts: [
    ...(pci?.model === undefined ? [] : [fact("Model", [pci.vendor, pci.model].filter((each) => each !== undefined).join(", "), HOST_INPUTS[3].command)]),
    fact("Its place", pci === undefined ? `the bus ${bus}` : `the PCI slot ${pci.slot}${pci.numa === undefined || pci.numa < 0 ? "" : `, on the NUMA node ${pci.numa}`}`, pci === undefined ? HOST_INPUTS[4].command : HOST_INPUTS[3].command),
    ...(speed === undefined ? [] : [fact("Speed of the link", speed >= 1000 ? `${speed / 1000} Gb/s` : `${speed} Mb/s`, HOST_INPUTS[4].command)]),
    ...(queues === undefined ? [] : [fact("Its queues", features.queues, HOST_INPUTS[5].command)]),
    ...(link.functions === 0 ? [] : [fact("Its virtual functions", String(link.functions), HOST_INPUTS[0].command)]),
  ],
});

/** The largest count of marks of one kind in a scene. More marks are too small to read. */
export const MOST_MARKS = 24;
/** The largest count of marks for the queues of one direction. A mark can be a group of queues. */
const MOST_QUEUES = 4;

export interface View {
  readonly scene: Scene;
  readonly story: Story;
}

const step = (token: Step["token"], start: string, to: string, label: string, verdict?: string): Step => ({ token, from: start, to, label, takes: 0, ...(verdict === undefined ? {} : { verdict }) });

const ROUTES = "routes";
const routesNode = (host: HostRecords): SceneNode => ({
  id: ROUTES,
  part: "routes",
  state: host.routes.routes.length === 0 ? "none" : "found",
  facts: [fact("Routes of this host", String(host.routes.routes.length), HOST_INPUTS[1].command)],
});

/** This function gives the devices that a device sends its frames to: its parent, or its ports. */
const belowOf = (link: HostLink, all: readonly HostLink[]): HostLink[] => all.filter((each) => each !== link && (each.name === link.parent || each.master === link.name));

/**
 * This function gives the line of each device. A device is one line below the lowest device above it, and the cards are on
 * the last line. In a line, a device is near the device above it. The keys are in the sequence of the drawing.
 */
const rowsOf = (links: readonly HostLink[], isCard: (link: HostLink) => boolean): ReadonlyMap<HostLink, number> => {
  const rows = new Map(links.map((link) => [link, 0]));
  // a pass moves each device below its holders. A loop of devices is an error, and the count of the passes ends it
  for (let pass = 0; pass < links.length; pass++) {
    let moved = false;
    for (const link of links) {
      for (const below of belowOf(link, links)) {
        if (rows.get(below)! > rows.get(link)!) continue;
        rows.set(below, rows.get(link)! + 1);
        moved = true;
      }
    }
    if (!moved) break;
  }
  const last = Math.max(0, ...rows.values());
  for (const link of links) if (isCard(link)) rows.set(link, last);
  const inOrder: HostLink[] = [];
  for (const row of [...new Set(rows.values())].sort((a, b) => a - b)) {
    const holder = (link: HostLink): number => {
      const place = inOrder.findIndex((above) => belowOf(above, links).includes(link));
      return place < 0 ? links.length : place;
    };
    const line = links.filter((link) => rows.get(link) === row);
    // on the first line, a device with a device below it comes first
    const places = new Map(line.map((link) => [link, row === 0 ? (belowOf(link, links).length > 0 ? 0 : 1) : holder(link)]));
    inOrder.push(...line.sort((a, b) => places.get(a)! - places.get(b)!));
  }
  return new Map(inOrder.map((link) => [link, rows.get(link)!]));
};

/** The devices of a host from the routes down to the cards. A device with a route or with an address joins the routes. */
export const devicesView = (host: HostRecords): View => {
  const cards = new Map(cardsOf(host).map((card) => [card.link.name, card]));
  // a card and a device below another one come first, thus a host with many pods keeps them
  const weight = (link: HostLink): number => (cards.has(link.name) ? 0 : link.kind === "veth" ? 2 : 1);
  const kept = [...host.links].sort((a, b) => weight(a) - weight(b)).slice(0, MOST_MARKS);
  const rows = rowsOf(kept, (link) => cards.has(link.name));
  const shown = [...rows.keys()];
  const names = new Set(shown.map((link) => link.name));
  const cardNodes = shown.flatMap((link) => (cards.has(link.name) && deviceNode(link, cards.get(link.name)).part !== "virtio-net" ? [cardNode(cards.get(link.name)!)] : []));
  const nodes: SceneNode[] = [routesNode(host), ...shown.map((link) => ({ ...deviceNode(link, cards.get(link.name)), row: rows.get(link)! })), ...cardNodes];
  const joins: SceneLink[] = [];
  const join = (start: string, to: string, kind: SceneLink["kind"], cut = false): void => {
    if (!joins.some((each) => (each.from === start && each.to === to) || (each.from === to && each.to === start))) joins.push({ from: start, to, kind, ...(cut ? { cut } : {}) });
  };
  for (const link of shown) {
    const id = `device ${link.name}`;
    if (link.addresses.length > 0 || host.routes.routes.some((route) => route.device === link.name)) join(ROUTES, id, "lookup");
    if (link.master !== undefined && names.has(link.master)) join(`device ${link.master}`, id, "call", !link.up);
    if (link.parent !== undefined && names.has(link.parent)) join(id, `device ${link.parent}`, "call");
  }
  for (const node of cardNodes) join(`device ${node.label!}`, node.id, "bus");

  // the way out: the device of the default route, and then each device below it that operates
  const route = [chooseRoute(host.routes.routes, "203.0.113.7"), chooseRoute(host.routes.routes, "2001:db8::7")].find((each) => each !== null);
  const steps: Step[] = [];
  const way: string[] = [];
  let device = shown.find((link) => link.name === route?.device);
  let last = ROUTES;
  while (device !== undefined && !way.includes(device.name)) {
    const { name, parent } = device;
    way.push(name);
    steps.push(step("packet", last, `device ${name}`, last === ROUTES ? `The default route names the device ${name}.` : `The packet goes to ${name}.`));
    last = `device ${name}`;
    const below = shown.filter((link) => link.master === name);
    // a bridge sends to one of its ports, and only a port with a card, a bond or a VLAN can lead outside
    device = shown.find((link) => link.name === parent) ?? below.filter((link) => link.up && link.carrier).sort((a, b) => weight(a) - weight(b))[0];
  }
  if (cardNodes.some((node) => node.id === `card ${way.at(-1) ?? ""}`)) steps.push(step("descriptor", last, `card ${way.at(-1)!}`, "The card sends the frame."));
  const left = host.links.length - shown.length;
  const count = `${host.links.length} ${host.links.length === 1 ? "device" : "devices"} and ${cards.size} ${cards.size === 1 ? "card" : "cards"}`;
  return {
    scene: { id: "real-devices", title: `A host with ${count}`, kind: "host", nodes, links: joins },
    story: {
      headline: `${way.length === 0 ? `This host has ${count}, and no default route.` : `A packet to the outside goes through ${way.join(", ")}.`}${left === 0 ? "" : ` The drawing leaves out ${left} devices.`}`,
      hops: inSequence(steps.length > 0 ? steps : [step("call", ROUTES, ROUTES, "The kernel looks for a default route.", "no route")]),
    },
  };
};

/** This function divides a count of queues into marks: one mark for each queue, or one for each group of them. */
const queueMarks = (count: number): Array<{ readonly from: number; readonly to: number }> => {
  const size = Math.ceil(count / MOST_QUEUES);
  return Array.from({ length: Math.ceil(count / Math.max(1, size)) }, (_, index) => ({ from: index * size, to: Math.min(count, (index + 1) * size) - 1 }));
};

/** One card of a host with each of its queues. */
export const cardView = (card: HostCard): View => {
  const { link, queues, settings } = card;
  const virtio = card.driver === "virtio_net";
  const [driver, hardware] = [`device ${link.name}`, virtio ? "virtqueue" : `card ${link.name}`];
  const rings = (["rx", "tx"] as const).flatMap((side): SceneNode[] =>
    queueMarks(queues?.[side] ?? 0).map(({ from: first, to: last }) => {
      const size = side === "rx" ? settings?.rxRing : settings?.txRing;
      return {
        id: `${side} ${first}`,
        part: `${side}-ring`,
        label: `${side.toUpperCase()} ${first === last ? first : `${first} to ${last}`}`,
        side: side === "rx" ? ("a" as const) : ("b" as const),
        row: 1,
        ...(size === undefined ? {} : { facts: [fact("Its descriptors", size.toLocaleString("en-US"), HOST_INPUTS[5].command)] }),
      };
    }),
  );
  const nodes: SceneNode[] = [
    { id: "qdisc", part: "qdisc", label: link.qdisc ?? "Qdisc" },
    deviceNode(link, card),
    ...rings,
    ...(virtio ? [{ id: hardware, part: "virtqueue", label: "Virtqueues" }] : [cardNode(card), { id: "cable", part: "cable", label: "The link", ...(link.up && !link.carrier ? { state: "cut" } : {}) }]),
  ];
  const links: SceneLink[] = [
    { from: "qdisc", to: driver, kind: "call" },
    ...rings.flatMap((ring): SceneLink[] => [{ from: driver, to: ring.id, kind: "memory" }, { from: ring.id, to: hardware, kind: "bus" }]),
    ...(rings.length === 0 ? [{ from: driver, to: hardware, kind: "bus" as const }] : []),
    ...(virtio ? [] : [{ from: hardware, to: "cable", kind: "wire" as const, ...(link.up && !link.carrier ? { cut: true } : {}) }]),
  ];
  const has = (id: string): boolean => rings.some((ring) => ring.id === id);
  const steps: Step[] = [
    step("packet", "qdisc", driver, "The queue gives the packet to the driver."),
    ...(has("tx 0") ? [step("descriptor", driver, "tx 0", "The driver writes a descriptor into the first transmit ring."), step("descriptor", "tx 0", hardware, "The device reads the frame.")] : []),
    ...(virtio ? [] : link.up && !link.carrier ? [step("symbols", hardware, "cable", "The link has no carrier.", "lost")] : [step("symbols", hardware, "cable", "The card sends the frame."), step("symbols", "cable", hardware, "A frame comes back.")]),
    ...(has("rx 0") && link.carrier ? [step("descriptor", hardware, "rx 0", queues!.rx > 1 ? "RSS puts the flow on one receive ring." : "The device writes the frame into the receive ring."), step("packet", "rx 0", driver, "NAPI takes the frame from the ring.")] : []),
  ];
  return {
    scene: { id: `real-card-${link.name}`, title: `The card ${link.name}`, kind: "host", nodes, links },
    story: { headline: queues === undefined ? `The records do not tell the queues of ${link.name}.` : `${link.name} has ${queues.rx} receive ${queues.rx === 1 ? "queue" : "queues"} and ${queues.tx} transmit ${queues.tx === 1 ? "queue" : "queues"}.`, hops: inSequence(steps) },
  };
};

const HOOK_ORDER = ["prerouting", "input", "forward", "output", "postrouting"] as const;
const chainId = (chain: Pick<NetfilterChain, "family" | "table" | "name">): string => `chain ${chain.family} ${chain.table} ${chain.name}`;

/** This function gives the chains that the rules of a chain can go to. */
const targetsOf = (chain: NetfilterChain): string[] => {
  const verdicts = chain.rules.flatMap((rule) => rule.statements).flatMap((statement): NetfilterVerdict[] => (statement.kind === "verdict" ? [statement.verdict] : statement.kind === "map" ? statement.entries.map(([, verdict]) => verdict) : []));
  return [...new Set(verdicts.flatMap((verdict) => (verdict.kind === "jump" || verdict.kind === "goto" ? [chainId({ ...chain, name: verdict.chain })] : [])))];
};

/** Each chain of a host. A base chain is on its hook, and a line goes to each chain that it can jump to. `null` is a host with no chain. */
export const chainsView = (host: HostRecords): View | null => {
  const { chains } = host.rules;
  if (chains.length === 0) return null;
  const placed = chains.filter((chain) => chain.base !== undefined && HOOK_ORDER.some((hook) => hook === chain.base!.hook));
  const rank = (chain: NetfilterChain): number => HOOK_ORDER.findIndex((hook) => hook === chain.base?.hook);
  const inOrder = [...placed].sort((a, b) => rank(a) - rank(b) || a.base!.priority - b.base!.priority);
  const others = chains.filter((chain) => !placed.includes(chain));
  const shown = [...inOrder, ...others].slice(0, MOST_MARKS * 2);
  const node = (chain: NetfilterChain): SceneNode => ({
    id: chainId(chain),
    part: placed.includes(chain) ? chain.base!.hook : "chain",
    label: chain.name,
    row: placed.includes(chain) ? (chain.base!.hook === "prerouting" ? 0 : chain.base!.hook === "postrouting" ? 3 : 2) : 4,
    ...(placed.includes(chain) ? {} : { state: chain.rules.length === 0 ? "none" : "up" }),
    facts: [
      fact("Its table", `${chain.family} ${chain.table}`, HOST_INPUTS[2].command),
      fact("Its rules", String(chain.rules.length), HOST_INPUTS[2].command),
      ...(chain.base === undefined ? [] : [fact("Its hook, priority and policy", `${chain.base.hook}, ${chain.base.priority}, ${chain.base.policy}`, HOST_INPUTS[2].command)]),
    ],
  });
  const ids = new Set(shown.map(chainId));
  const links: SceneLink[] = [];
  const on = (hook: string): string[] => inOrder.filter((chain) => chain.base!.hook === hook).map(chainId).filter((id) => ids.has(id));
  const line = (stops: readonly string[]): void => {
    stops.slice(1).forEach((to, index) => {
      const start = stops[index]!;
      if (!links.some((each) => each.from === start && each.to === to)) links.push({ from: start, to, kind: "call" });
    });
  };
  const forward = [...on("prerouting"), ROUTES, ...on("forward"), ...on("postrouting")];
  line(forward);
  line([ROUTES, ...on("input")]);
  line([...on("output"), ROUTES]);
  for (const chain of shown) for (const to of targetsOf(chain)) if (ids.has(to) && to !== chainId(chain)) links.push({ from: chainId(chain), to, kind: "lookup" });
  const steps = forward.slice(1).map((to, index): Step => {
    const chain = shown.find((each) => chainId(each) === to);
    return step("packet", forward[index]!, to, chain === undefined ? "The kernel looks for the route." : `The chain ${chain.name} is on the hook ${chain.base!.hook}, with the priority ${chain.base!.priority}.`);
  });
  const left = chains.length - shown.length;
  return {
    scene: { id: "real-chains", title: `The ${chains.length} chains of a host`, kind: "host", nodes: [{ ...routesNode(host), row: 1 }, ...shown.map(node)], links },
    story: {
      headline: `This host has ${placed.length} base ${placed.length === 1 ? "chain" : "chains"} on the hooks. A packet that it forwards meets ${forward.length - 1} of them.${left === 0 ? "" : ` The drawing leaves out ${left} chains.`}`,
      hops: inSequence(steps.length > 0 ? steps : [step("call", ROUTES, ROUTES, "The kernel looks for the route.")]),
    },
  };
};

/** This function gives a host for the walk of a packet (`./kernel.ts`): its rules, its routes and the addresses to select. */
export const kernelHostOf = (host: HostRecords, more: readonly string[] = []): KernelHost => {
  const all = host.links.filter((link) => !link.loopback).flatMap((link) => link.addresses.map(({ address }) => ({ label: `This host, ${link.name}`, address })));
  // one packet has one family, thus the list has IPv4 addresses when the host has one
  const v4 = all.filter(({ address }) => !address.includes(":"));
  const six = v4.length === 0 && all.length > 0;
  const own = six ? all : v4;
  const gateways = [...new Set(host.routes.routes.flatMap(({ via }) => (via === undefined || via.includes(":") !== six ? [] : [via])))];
  const outside: NamedAddress[] = (six ? ["2001:db8::7", "2001:db8:1::9"] : ["203.0.113.7", "198.51.100.9"]).map((address, index) => ({ label: index === 0 ? "A host outside" : "A second host outside", address }));
  const peers = [...own.slice(0, 1), outside[0]!, ...own.slice(1), outside[1]!, ...gateways.map((address) => ({ label: "A gateway", address })), ...more.map((address) => ({ label: "Your address", address }))];
  return { id: "own", label: "This host", rules: host.rules, routes: host.routes.routes, addresses: own.map(({ address }) => address), peers: peers.filter((peer, index) => peers.findIndex((each) => each.address === peer.address) === index) };
};

// ---------------------------------------------------------------------------------------------
// a cluster
// ---------------------------------------------------------------------------------------------

export const CLUSTER_COMMAND = "kubectl get nodes,pods,services,endpointslices -A -o json";

/** This function reads the output of a cluster. An output with a fault gives a problem and an empty cluster. */
export const readClusterText = (text: string): { readonly cluster: Cluster; readonly problems: readonly string[] } => {
  const none: Cluster = { nodes: [], pods: [], services: [], endpoints: [] };
  if (text.trim() === "") return { cluster: none, problems: [] };
  try {
    return { cluster: readCluster(text), problems: [] };
  } catch (error) {
    return { cluster: none, problems: [`The cluster: ${messageOf(error)}`] };
  }
};

/** This function gives the namespaces of a cluster. The namespaces of the system are at the end. */
export const spacesOf = (cluster: Cluster): string[] => {
  const spaces = [...new Set([...cluster.pods, ...cluster.services].map((each) => each.space))].sort();
  const system = (space: string): boolean => space.startsWith("kube-") || space.endsWith("-system") || space === "local-path-storage";
  return [...spaces.filter((space) => !system(space)), ...spaces.filter(system)];
};

const serviceState = (endpoints: readonly ClusterEndpoint[]): string => {
  const ready = endpoints.filter((each) => each.ready).length;
  return ready === 0 ? "empty" : ready < endpoints.length ? "changed" : "up";
};

/** The Services, the pods and the nodes of one namespace. A line from a Service to a pod that is not ready is cut. `null` is a namespace with nothing to draw. */
export const clusterView = (cluster: Cluster, space: string): View | null => {
  const pods = cluster.pods.filter((pod) => pod.space === space);
  const shown = pods.slice(0, MOST_MARKS);
  const services = cluster.services.filter((service) => service.space === space).slice(0, MOST_MARKS);
  if (shown.length + services.length === 0) return null;
  const endpointsOf = (service: string): ClusterEndpoint[] => cluster.endpoints.filter((each) => each.space === space && each.service === service);
  const nodes: SceneNode[] = [
    ...cluster.nodes.map((node): SceneNode => ({ id: `node ${node.name}`, part: "kubelet", label: node.name, state: node.ready ? "up" : "down", facts: [...(node.address === undefined ? [] : [fact("Its address", node.address, CLUSTER_COMMAND)]), ...(node.pods === undefined ? [] : [fact("The addresses of its pods", node.pods, CLUSTER_COMMAND)])] })),
    ...shown.map((pod): SceneNode => ({ id: `pod ${pod.name}`, part: "pod", label: pod.name, row: 1, state: pod.ready ? "ready" : "unready", facts: [fact("Its phase", pod.phase, CLUSTER_COMMAND), ...(pod.address === undefined ? [] : [fact(pod.hostNetwork ? "Its address, of the node" : "The address of this pod", pod.address, CLUSTER_COMMAND)])] })),
    ...services.map((service): SceneNode => {
      const endpoints = endpointsOf(service.name);
      return { id: `service ${service.name}`, part: "endpoint-slice", label: service.name, state: serviceState(endpoints), facts: [fact("Its kind", service.kind, CLUSTER_COMMAND), ...(service.address === undefined ? [] : [fact("The address of the Service", service.address, CLUSTER_COMMAND)]), fact("Its endpoints", `${endpoints.filter((each) => each.ready).length} ready of ${endpoints.length}`, CLUSTER_COMMAND)] };
    }),
  ];
  const drawn = new Set(nodes.map((node) => node.id));
  const joined = services.flatMap((service) => endpointsOf(service.name).map((endpoint) => ({ service, endpoint, pod: `pod ${endpoint.pod ?? ""}` }))).filter(({ pod }) => drawn.has(pod));
  const links: SceneLink[] = [
    ...shown.filter((pod) => drawn.has(`node ${pod.node ?? ""}`)).map((pod): SceneLink => ({ from: `pod ${pod.name}`, to: `node ${pod.node!}`, kind: "call" })),
    ...joined.map(({ service, endpoint, pod }): SceneLink => ({ from: `service ${service.name}`, to: pod, kind: "lookup", ...(endpoint.ready ? {} : { cut: true }) })),
  ];
  const steps = joined.map(({ service, endpoint, pod }): Step => step("call", `service ${service.name}`, pod, endpoint.ready ? `The rules can send a connection of ${service.name} to this pod.` : endpoint.terminating ? "The pod stops, thus a new connection does not go to it." : "The pod is not ready, thus no connection goes to it.", endpoint.ready ? "ready" : "not ready"));
  const first = nodes.at(-1)!.id;
  const left = pods.length - shown.length;
  const unready = pods.filter((pod) => !pod.ready).length;
  return {
    scene: { id: `real-cluster-${space}`, title: `The namespace ${space}`, kind: "host", nodes, links },
    story: {
      headline: `The namespace ${space} has ${services.length} ${services.length === 1 ? "Service" : "Services"} and ${pods.length} ${pods.length === 1 ? "pod" : "pods"}, and ${unready === 0 ? "each pod is ready" : `${unready} ${unready === 1 ? "is" : "are"} not ready`}.${left === 0 ? "" : ` The drawing leaves out ${left} pods.`}`,
      hops: inSequence(steps.length > 0 ? steps : [step("call", first, first, "No Service of this namespace has an endpoint.")]),
    },
  };
};
