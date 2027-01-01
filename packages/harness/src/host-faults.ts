import type { Quantity } from "@mark1russell7/quantity";
import { valueIn } from "@mark1russell7/quantity";
import type { ImageSource, Topology } from "./cell.ts";
import type { FaultOptions, NetworkFault } from "./lab.ts";

/**
 * This module holds the faults of a host and of its local network, as data. A host fault acts below or beside the path of a
 * connection. It is at the link, the address, the lease, the routes of IPv6 or the clock of the client. It can also be at a server beside the target.
 * The functions here are pure. They give the problems of the data, the sequence of the starts and ends, and the commands.
 * `labActs` starts the commands (`Lab.applyFault`).
 */

/** These are the forms of a lease that is not good. `silent` is a server that stopped. `no-router` is a lease with an address only. `dead-router` names a router that no host is. */
export const LEASE_FAULTS = ["silent", "no-router", "dead-router"] as const;
export type LeaseFault = (typeof LEASE_FAULTS)[number];

/** These are the faults of IPv6: a client with no route to the target, and a false router whose notice the client takes. */
export const IPV6_FAULTS = ["no-route", "false-router"] as const;
export type Ipv6Fault = (typeof IPV6_FAULTS)[number];

/**
 * A radio fault is one of these:
 *
 * - `weak`: the client hears the access point with a lower signal, in dBm.
 * - `busy`: the access point tells that its channel is in use, as a share from 0 to 1.
 * - `refused`: the access point has a different passphrase, thus it refuses the client.
 */
export type RadioFault = { readonly form: "weak"; readonly signal: number } | { readonly form: "busy"; readonly use: number } | { readonly form: "refused" };

/** A radio part is the access point of a client. The two have the passphrase, and the signal is the one of a good link, in dBm. */
export interface RadioPart {
  readonly ssid: string;
  readonly passphrase: string;
  readonly signal: number;
}

/**
 * A host fault is one of these:
 *
 * - `link-down`: the link of the client goes down. The kernel then removes each route of the link.
 * - `address-conflict`: a sibling on the network of the client takes the address of the client, and it tells its neighbors.
 * - `sibling`: a network fault at a sibling (`Lab.fault`). The path of the client to the target has no fault.
 * - `sibling-netem`: a setting of tc netem on the egress of a sibling, for example `delay 500ms`.
 * - `lease`: the DHCP server of the client stops, or gives a bad lease. The client starts its interface again.
 * - `ipv6`: a client with no route of IPv6, or with the route of a false router. IPv4 continues.
 * - `clock`: the wall clock of each client process moves by an offset. The clock of the machine does not move.
 * - `radio`: a fault of the Wi-Fi link of the client (`RadioFault`).
 */
export type HostFault =
  | { readonly kind: "link-down" }
  | { readonly kind: "address-conflict"; readonly sibling: string }
  | { readonly kind: "sibling"; readonly sibling: string; readonly fault: NetworkFault; readonly options?: FaultOptions }
  | { readonly kind: "sibling-netem"; readonly sibling: string; readonly netem: string }
  | { readonly kind: "lease"; readonly form: LeaseFault }
  | { readonly kind: "ipv6"; readonly form: Ipv6Fault }
  | { readonly kind: "clock"; readonly offset: Quantity }
  | { readonly kind: "radio"; readonly fault: RadioFault };

/** This name is the kind of a host fault. */
export type HostFaultKind = HostFault["kind"];

/** A timed fault is a host fault with its start and its end, from the start of `playFaults`. */
export interface TimedFault {
  readonly fault: HostFault;
  readonly start: Quantity;
  readonly end: Quantity;
}

/** A sibling part is a server beside the path, by its name. It is on the network of the client or on the network of the target. */
export interface SiblingPart {
  readonly name: string;
  readonly side: "client" | "target";
  readonly image: string | ImageSource;
  readonly command: readonly string[];
  /** This text is the log line that tells that the sibling serves. */
  readonly ready: string;
}

/** These are the parts that the hosts of a topology have for a host fault. A lab starts a part only when the topology names it. */
export interface HostParts {
  readonly siblings?: readonly SiblingPart[];
  /** With this part, the client gets its address and its default route from a DHCP server. The address stays the address that Docker gave. */
  readonly dhcp?: { readonly lease: Quantity };
  /** With `true`, each network also has a prefix of IPv6, and each host has two addresses. Each hop must be a router. */
  readonly ipv6?: true;
  /** With `true`, each client process starts with the library of a false clock, at an offset of 0. */
  readonly clock?: true;
  /** With this part, the client also has a virtual radio, and it joins an access point. The path to the target stays on the wire. The module `mac80211_hwsim` must be on the machine. */
  readonly radio?: RadioPart;
}

/** This function gives the seconds of a time, or NaN for a quantity that is not a time. */
const seconds = (time: Quantity): number => {
  try {
    return valueIn(time, "s");
  } catch {
    return Number.NaN;
  }
};

/** This function gives the part of the client that a fault changes. Two faults that change one part cannot overlap. */
const partOf = (fault: HostFault): string => {
  switch (fault.kind) {
    // the end of an address conflict sends a packet from the client, thus it needs the link and the address
    case "address-conflict":
    case "link-down":
    case "lease":
    case "ipv6":
      return "the network of the client";
    case "sibling":
    case "sibling-netem":
      return `the sibling ${fault.sibling} (${fault.kind})`;
    case "clock":
      return "the clock of the client";
    case "radio":
      return "the radio of the client";
  }
};

/** This function tells if a number is a signal that the module can give: a whole number of dBm from -100 to -1. */
const isSignal = (dbm: number): boolean => Number.isInteger(dbm) && dbm >= -100 && dbm <= -1;

/** This function gives the problems of an access point. Its name and its passphrase go into two files of settings, thus a quote or a new line is not possible. */
const radioProblems = ({ ssid, passphrase, signal }: RadioPart): string[] => [
  ...(/^[\w.-]{1,32}$/.test(ssid) ? [] : ["the name of the access point is not 1 to 32 letters, digits, dots or lines"]),
  ...(/^[!#-~]{8,63}$/.test(passphrase) ? [] : ["the passphrase of the access point is not 8 to 63 characters with no space and no quote"]),
  ...(isSignal(signal) ? [] : ["the signal of the access point is not a whole number from -100 to -1 dBm"]),
];

/** This function gives the problems of one host fault for the parts of a topology. */
export const hostFaultProblems = (fault: HostFault, topology: Topology): string[] => {
  const parts = topology.host ?? {};
  const siblings = parts.siblings ?? [];
  switch (fault.kind) {
    case "link-down":
      return [];
    case "address-conflict":
    case "sibling":
    case "sibling-netem": {
      const sibling = siblings.find((each) => each.name === fault.sibling);
      if (sibling === undefined) return [`${fault.kind}: the topology has no sibling ${fault.sibling}`];
      if (fault.kind === "address-conflict" && sibling.side !== "client" && topology.hops.length > 0)
        return [`address-conflict: the sibling ${fault.sibling} is not on the network of the client`];
      return fault.kind === "sibling-netem" && fault.netem.trim() === "" ? ["sibling-netem: the setting of netem is empty"] : [];
    }
    case "lease":
      if (parts.dhcp === undefined) return ["lease: the topology has no DHCP server (host.dhcp)"];
      return fault.form !== "silent" && topology.hops.length === 0 ? [`lease: the form ${fault.form} needs a hop, because the target is on the network of the client`] : [];
    case "ipv6":
      if (parts.ipv6 !== true) return ["ipv6: the topology has no IPv6 (host.ipv6)"];
      return fault.form === "false-router" && topology.hops.length === 0 ? ["ipv6: a false router needs a hop, because the target is on the network of the client"] : [];
    case "clock":
      return [
        ...(parts.clock === true ? [] : ["clock: the topology has no false clock (host.clock)"]),
        ...(Number.isFinite(seconds(fault.offset)) && seconds(fault.offset) !== 0 ? [] : ["clock: the offset is not a time other than 0"]),
      ];
    case "radio": {
      if (parts.radio === undefined) return ["radio: the topology has no access point (host.radio)"];
      const { fault: radio } = fault;
      if (radio.form === "weak") return isSignal(radio.signal) && radio.signal < parts.radio.signal ? [] : ["radio: the weak signal is not a whole number of dBm from -100 to below the good signal"];
      return radio.form === "busy" && !(radio.use > 0 && radio.use <= 1) ? ["radio: the use of the channel is not above 0 and at most 1"] : [];
    }
  }
};

/**
 * This function gives the problems of the host parts and the host faults of a topology. An empty list means that a lab
 * can open the topology and play its faults. Two faults of one part cannot overlap, because the end of one of them repairs both.
 */
export const hostProblems = (topology: Topology): string[] => {
  const parts = topology.host ?? {};
  const names = (parts.siblings ?? []).map((sibling) => sibling.name);
  const faults = topology.faults ?? [];
  const times = faults.map(({ fault, start, end }) => ({ part: partOf(fault), kind: fault.kind, start: seconds(start), end: seconds(end) }));
  return [
    ...(new Set(names).size === names.length ? [] : ["two siblings have the same name"]),
    ...(topology.fabric !== undefined && (topology.host !== undefined || faults.length > 0) ? ["a fabric has no host parts and no host faults: its hosts are the hosts of a network"] : []),
    ...(parts.dhcp !== undefined && !(seconds(parts.dhcp.lease) >= 120) ? ["the lease of the DHCP server is shorter than 120 s, the least lease of dnsmasq"] : []),
    ...(parts.ipv6 === true ? topology.hops.filter((hop) => hop.kind === "proxy").map((hop) => `the hop ${hop.name} is a proxy, and IPv6 needs routers`) : []),
    ...(parts.radio === undefined ? [] : radioProblems(parts.radio)),
    ...faults.flatMap(({ fault }) => hostFaultProblems(fault, topology)),
    ...times.flatMap(({ kind, start, end }) => (start >= 0 && end > start ? [] : [`${kind}: the start and the end are not two times in sequence`])),
    ...times.flatMap((first, at) =>
      times.slice(at + 1).flatMap((second) => (first.part === second.part && first.start < second.end && second.start < first.end ? [`${first.kind} and ${second.kind} change ${first.part} at the same time`] : [])),
    ),
  ];
};

/** A fault edge is the start (`on`) or the end (`off`) of a host fault. */
export interface FaultEdge {
  /** This count is the seconds from the start of the play. */
  readonly at: number;
  readonly state: "on" | "off";
  readonly fault: HostFault;
}

/** This function gives the starts and the ends of timed faults in sequence. At one instant, each end comes before a start. */
export const faultEdges = (faults: readonly TimedFault[]): FaultEdge[] =>
  faults
    .flatMap(({ fault, start, end }): FaultEdge[] => [
      { at: seconds(start), state: "on", fault },
      { at: seconds(end), state: "off", fault },
    ])
    .sort((first, second) => first.at - second.at || (first.state === second.state ? 0 : first.state === "off" ? -1 : 1));

/** This function gives the nanoseconds of the offset of a clock fault. */
export const clockOffset = (offset: Quantity): bigint => BigInt(Math.round(valueIn(offset, "ms"))) * 1_000_000n;

/** This function gives the script that writes an offset into the file of a false clock in place. The write is one write of 8 bytes, and it does not cut the file. */
export const clockWrite = (path: string, offset: bigint): string[] => {
  const bytes = new DataView(new ArrayBuffer(8));
  bytes.setBigInt64(0, offset, true);
  const octal = Array.from({ length: 8 }, (_, at) => `\\${bytes.getUint8(at).toString(8).padStart(3, "0")}`).join("");
  return ["sh", "-c", `printf '${octal}' 1<>${path}`];
};

/** These are the texts of the addresses and the routes of a device, from `ip` in its one-line form. */
export interface NetworkState {
  /** The output of `ip -4 route show dev DEVICE`. */
  readonly routes: string;
  /** The output of `ip -6 -o addr show dev DEVICE scope global`. */
  readonly addresses6: string;
  /** The output of `ip -6 route show dev DEVICE`. */
  readonly routes6: string;
}

/** This function gives the lines of the routes that a command set. The kernel makes its own routes again, and a router notice brings its own route. */
const setRoutes = (text: string): string[][] =>
  text
    .split("\n")
    .map((line) => line.trim().split(/\s+/).filter((word) => word !== "" && word !== "linkdown"))
    .filter((words) => words.length > 0 && !/ proto (kernel|ra)\b/.test(` ${words.join(" ")}`));

/**
 * This function gives the commands that put a link up again with its addresses and its routes. The kernel keeps the
 * addresses of IPv4 of a link that goes down. It removes each route of the link, and each address of IPv6.
 */
export const linkUpCommands = (device: string, state: NetworkState): string[][] => [
  ["ip", "link", "set", "dev", device, "up"],
  ...setRoutes(state.routes).map((words) => ["ip", "-4", "route", "replace", ...words, "dev", device]),
  ...[...state.addresses6.matchAll(/\binet6 (\S+)/g)].map((found) => ["ip", "-6", "addr", "replace", found[1]!, "dev", device, "nodad"]),
  ...setRoutes(state.routes6).map((words) => ["ip", "-6", "route", "replace", ...words, "dev", device]),
];

/** This prefix holds the addresses of IPv6 of a lab: a unique local prefix, with one /64 for each network of the chain. */
export const IPV6_PREFIX = "fd5e:a6b1:0";

/** This function gives the prefix of a network of the chain. Network 0 is the network of the client. */
export const ipv6Network = (network: number): string => `${IPV6_PREFIX}:${network.toString(16)}::/64`;

/** This function gives the address of the element before a network (`near`), of the element after it (`far`), or of a sibling by its number. */
export const ipv6Address = (network: number, end: "near" | "far" | number): string =>
  `${IPV6_PREFIX}:${network.toString(16)}::${end === "near" ? "1" : end === "far" ? "2" : (end + 16).toString(16)}`;

/** This number is the metric of the default route that the lab gives to the client. A router notice gives a route with the metric 1024, thus the client prefers a notice. */
export const IPV6_METRIC = 2048;

/** This function gives the commands that give a device of a namespace its address of IPv6. Docker sets IPv6 off in the namespace of a container on a network of IPv4. */
export const ipv6AddressCommands = (device: string, address: string): string[][] => [
  ["sysctl", "-q", "-w", "net.ipv6.conf.all.disable_ipv6=0", `net.ipv6.conf.${device}.disable_ipv6=0`],
  ["ip", "-6", "addr", "replace", `${address}/64`, "dev", device, "nodad"],
];

/** This function gives the default route of a host behind the first or the last router of a chain, by the address of that router. */
export const ipv6HostRoute = (device: string, via: string): string[] => ["default", "via", via, "dev", device, "metric", String(IPV6_METRIC)];

/** This function gives the route of a router of the chain to each network that it is not on. Router `at` joins network `at` and network `at + 1`. */
export const ipv6RouterRoutes = (at: number, networks: number): string[][] =>
  Array.from({ length: networks }, (_, network) => network)
    .filter((network) => network !== at && network !== at + 1)
    .map((network) => ["ip", "-6", "route", "replace", ipv6Network(network), "via", network < at ? ipv6Address(at, "near") : ipv6Address(at + 1, "far")]);

/** This function gives the router of a lease of the DHCP server: the good router, no router, or an address with no host. A silent server has no lease. */
export const leaseRouter = (form: Exclude<LeaseFault, "silent"> | "good", router: string, dead: string): string => (form === "good" ? router : form === "no-router" ? "none" : dead);

/**
 * This function gives an address of a subnet of IPv4 that no host has: the last address before the broadcast address. Docker
 * gives the addresses of a new network from the first one.
 */
export const deadAddress = (subnet: string): string => {
  const [network, length] = subnet.split("/");
  const parts = (network ?? "").split(".").map(Number);
  const bits = Number(length);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255) || !Number.isInteger(bits) || bits < 1 || bits > 28)
    throw new RangeError(`deadAddress: ${subnet} is not a subnet of IPv4 with 14 hosts or more.`);
  const base = parts.reduce((sum, part) => sum * 256 + part, 0);
  const size = 2 ** (32 - bits);
  const last = Math.floor(base / size) * size + size - 2;
  return [24, 16, 8, 0].map((shift) => Math.floor(last / 2 ** shift) % 256).join(".");
};
