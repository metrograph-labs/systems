import { setTimeout as sleep } from "node:timers/promises";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { containerlabVersion, host } from "./fabric.ts";
import type { FabricImage } from "./fabric-tier.ts";
import { buildRecordOf, harnessImage, shippedSource } from "./image.ts";
import { DIRTY, commitProblems, imagePinProblems, type RecordCode } from "./pins.ts";
import { substrateHere, type Substrate } from "./substrate.ts";

/**
 * A LAN lab is a switched site on layer E3 (docs/S7.md). The site has physical hosts on one switch, and guests on the
 * hosts. Each network has a VLAN, and one router has a rule for each pair of networks. The site is data, thus a caller
 * gives its own site, and no file of this repository names it. A planned cluster loses a host or a cable in the lab
 * before a part of it exists.
 *
 * `lanReach` gives the law: the pairs of guests that reach each other under a fault. `runLanFault` applies the fault to
 * the lab and measures the same pairs with ICMP echo. The gate compares the two.
 *
 * Each part is a container of the harness image. The switch and each host have a Linux bridge with VLAN filtering, and
 * the cable between them is a trunk. The kernel is one kernel, thus a lost host is a host with each port down.
 */

/** A network of a site: one VLAN, one subnet, and the address of the router in it. */
export interface LanNetwork {
  readonly name: string;
  /** The VLAN id on the trunks, from 1 to 4094. */
  readonly vlan: number;
  /** The address of the router with the length of the prefix, for example `192.0.2.1/24`. */
  readonly router: string;
}

/** A guest of a site: a machine with one address. A physical machine with no virtual machines is a host with one guest. */
export interface LanGuest {
  readonly name: string;
  /** The physical host that holds the guest. */
  readonly host: string;
  readonly network: string;
  /** The IPv4 address, with no prefix. */
  readonly address: string;
}

/** A rule of the router: a guest of the network `from` can open a connection to a guest of the network `to`. The answers come back. */
export interface LanRule {
  readonly from: string;
  readonly to: string;
}

/** A switched site as data. The router refuses each pair of networks with no rule. */
export interface Lan {
  readonly networks: readonly LanNetwork[];
  readonly guests: readonly LanGuest[];
  readonly allow: readonly LanRule[];
}

/** The name of the router. A fault can name it as a host. */
export const LAN_ROUTER = "router";
const SWITCH = "switch";

/** The kinds of the faults of a LAN lab. */
export type LanFaultKind = "node-loss" | "partition";

/** Each kind of the faults of a LAN lab, in the order of the documentation. */
export const LAN_FAULTS: readonly LanFaultKind[] = ["node-loss", "partition"];

/**
 * A fault of a LAN lab. `node-loss` takes each port of a host down, thus its guests lose each other too. `partition` cuts
 * the cable between a host and the switch, thus the guests of the host keep their own network inside the host.
 */
export interface LanFault {
  readonly kind: LanFaultKind;
  /** The name of a host, or `LAN_ROUTER`. */
  readonly host: string;
}

/** The control of a LAN lab applies no fault. */
export interface LanControl {
  readonly kind: "none";
}

/** This function gives the names of the hosts of a site, in the order of their first guests. */
export const lanHosts = (lan: Lan): string[] => [...new Set(lan.guests.map((guest) => guest.host))];

/** This pattern matches the name of a part. The name goes into the name of a container and of a file. */
const NAME = /^[a-z][a-z0-9-]{0,30}$/;

/** This function gives an IPv4 address as a number, or null for another text. */
const ipv4 = (text: string): number | null => {
  const parts = text.split(".");
  if (parts.length !== 4 || !parts.every((part) => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255)) return null;
  return parts.reduce((sum, part) => sum * 256 + Number(part), 0);
};

/** A subnet as numbers: its first address and the count of its addresses. */
interface Subnet {
  readonly first: number;
  readonly size: number;
  readonly router: number;
}

/** This function reads the address of a router with its prefix, or it gives null. A prefix is from 8 to 30. */
const subnetOf = (text: string): Subnet | null => {
  const [address = "", length = "", ...rest] = text.split("/");
  const router = ipv4(address);
  if (router === null || rest.length > 0 || !/^\d{1,2}$/.test(length) || Number(length) < 8 || Number(length) > 30) return null;
  const size = 2 ** (32 - Number(length));
  return { first: router - (router % size), size, router };
};

/** This function gives true for an address that a machine of the subnet can have: not the first address and not the last. */
const holds = (subnet: Subnet, address: number): boolean => address > subnet.first && address < subnet.first + subnet.size - 1;

/** This function gives each value that a list has two times or more. */
const twice = <T>(values: readonly T[]): T[] => [...new Set(values.filter((value, index) => values.indexOf(value) !== index))];

/** This function gives each problem of a site. A lab does not open a site with a problem. */
export const lanProblems = (lan: Lan): string[] => {
  const out: string[] = [];
  const hosts = lanHosts(lan);
  const names = [...hosts, ...lan.guests.map((guest) => guest.name)];
  if (lan.guests.length < 2) out.push("a site has two guests or more");
  for (const name of [...names, ...lan.networks.map((network) => network.name)]) if (!NAME.test(name)) out.push(`the name ${JSON.stringify(name)} is not lower-case letters, digits and hyphens`);
  for (const name of names) if (name === LAN_ROUTER || name === SWITCH) out.push(`the name ${name} belongs to a part of the lab`);
  for (const name of twice(names)) out.push(`two parts have the name ${name}`);
  for (const name of twice(lan.networks.map((network) => network.name))) out.push(`two networks have the name ${name}`);
  for (const vlan of twice(lan.networks.map((network) => network.vlan))) out.push(`two networks have the VLAN ${vlan}`);
  for (const address of twice([...lan.guests.map((guest) => guest.address), ...lan.networks.map((network) => network.router.split("/")[0]!)])) out.push(`two parts have the address ${address}`);
  const subnets = new Map<string, Subnet>();
  for (const { name, vlan, router } of lan.networks) {
    if (!Number.isInteger(vlan) || vlan < 1 || vlan > 4094) out.push(`the network ${name} has the VLAN ${vlan}, not 1 to 4094`);
    const subnet = subnetOf(router);
    if (subnet === null || !holds(subnet, subnet.router)) out.push(`the network ${name} has the router ${router}, not an address of a machine with a prefix from 8 to 30`);
    else {
      for (const [other, each] of subnets) if (subnet.first < each.first + each.size && each.first < subnet.first + subnet.size) out.push(`the networks ${other} and ${name} overlap`);
      subnets.set(name, subnet);
    }
  }
  const known = new Set(lan.networks.map((network) => network.name));
  for (const guest of lan.guests) {
    if (!known.has(guest.network)) out.push(`the guest ${guest.name} is in the unknown network ${guest.network}`);
    const address = ipv4(guest.address);
    const subnet = subnets.get(guest.network);
    if (address === null) out.push(`the guest ${guest.name} has the address ${guest.address}, not an IPv4 address`);
    else if (subnet !== undefined && !holds(subnet, address)) out.push(`the address ${guest.address} of ${guest.name} is not in the network ${guest.network}`);
  }
  for (const { from, to } of lan.allow) for (const name of [from, to]) if (!known.has(name)) out.push(`a rule names the unknown network ${name}`);
  return out;
};

/** This function gives each problem of a fault for a site. */
export const lanFaultProblems = (lan: Lan, fault: LanFault | LanControl): string[] => {
  if (fault.kind === "none") return [];
  if (!LAN_FAULTS.includes(fault.kind)) return [`a LAN lab does not apply the kind ${String(fault.kind)}. It applies ${LAN_FAULTS.join(", ")} and the control none.`];
  return fault.host === LAN_ROUTER || lanHosts(lan).includes(fault.host) ? [] : [`the site has no host ${fault.host}`];
};

/** The reach of a site: for each guest, the names of the guests that answer it, in the order of the site. */
export type LanReach = Readonly<Record<string, readonly string[]>>;

/**
 * This function gives the law of a site: the guests that each guest reaches under a fault.
 * - Two guests of one network on one host talk through the bridge of the host. Only the loss of the host stops them.
 * - Two guests of one network on two hosts need the cable of each host.
 * - Two guests of two networks need a rule, the router and the cable of each host, also when one host holds the two.
 */
export const lanReach = (lan: Lan, fault: LanFault | LanControl = { kind: "none" }): LanReach => {
  const cut = (name: string): boolean => fault.kind !== "none" && fault.host === name;
  const lost = (name: string): boolean => fault.kind === "node-loss" && fault.host === name;
  const reaches = (from: LanGuest, to: LanGuest): boolean => {
    if (from.name === to.name || lost(from.host) || lost(to.host)) return false;
    if (from.network === to.network && from.host === to.host) return true;
    if (cut(from.host) || cut(to.host)) return false;
    return from.network === to.network || (!cut(LAN_ROUTER) && lan.allow.some((rule) => rule.from === from.network && rule.to === to.network));
  };
  return Object.fromEntries(lan.guests.map((from) => [from.name, lan.guests.filter((to) => reaches(from, to)).map((to) => to.name)]));
};

/** This function gives each pair of guests with a difference between the law and the lab. An empty list means that the two agree. */
export const lanReachProblems = (expected: LanReach, measured: LanReach): string[] =>
  Object.entries(expected).flatMap(([from, names]) => {
    const got = measured[from];
    if (got === undefined) return [`the lab has no measure from ${from}`];
    return [...names.filter((name) => !got.includes(name)).map((name) => `${from} does not reach ${name}`), ...got.filter((name) => !names.includes(name)).map((name) => `${from} reaches ${name}`)];
  });

/** This function gives the networks of the guests of a host, in the order of the site. */
const networksOf = (lan: Lan, name: string): LanNetwork[] => lan.networks.filter((network) => lan.guests.some((guest) => guest.host === name && guest.network === network.name));

/** These lines make a bridge with VLAN filtering. No VLAN is on a port by default, and a port forwards at once. */
const BRIDGE: readonly string[] = ["ip link add br0 type bridge vlan_filtering 1 vlan_default_pvid 0 stp_state 0 forward_delay 0", "ip link set br0 up"];

/** This function gives the lines that put a port on the bridge, with its VLANs. The flags `pvid untagged` make an access port. */
const port = (device: string, vlans: readonly number[], flags = ""): string[] => [
  `ip link set ${device} master br0`,
  ...vlans.map((vlan) => `bridge vlan add dev ${device} vid ${vlan}${flags}`),
  `ip link set ${device} up`,
];

/** This function gives a script of `sh` that stops at its first error. */
const script = (lines: readonly string[]): string => ["set -eu", ...lines, ""].join("\n");

/** This function gives the port of the switch for each host. The port `eth1` goes to the router. */
const switchPorts = (lan: Lan): ReadonlyMap<string, string> => new Map([LAN_ROUTER, ...lanHosts(lan)].map((name, index) => [name, `eth${index + 1}`]));

/**
 * This function gives the script that sets each part of the lab up, by the name of the part. Each script starts one time
 * in the container of its part, after containerlab made the cables.
 */
export const lanScripts = (lan: Lan): Readonly<Record<string, string>> => {
  const vlanOf = (guest: LanGuest): number => lan.networks.find((network) => network.name === guest.network)!.vlan;
  const routerOf = (guest: LanGuest): string => lan.networks.find((network) => network.name === guest.network)!.router;
  const devices = new Map(lan.networks.map((network) => [network.name, `lan${network.vlan}`]));
  const out: Record<string, string> = {};
  out[SWITCH] = script([
    ...BRIDGE,
    ...[...switchPorts(lan)].flatMap(([name, device]) => port(device, (name === LAN_ROUTER ? lan.networks : networksOf(lan, name)).map((network) => network.vlan))),
  ]);
  out[LAN_ROUTER] = script([
    "iptables -P FORWARD DROP",
    "iptables -A FORWARD -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT",
    ...lan.allow.map((rule) => `iptables -A FORWARD -i ${devices.get(rule.from)} -o ${devices.get(rule.to)} -m conntrack --ctstate NEW -j ACCEPT`),
    "ip link set eth1 up",
    ...lan.networks.flatMap((network) => {
      const device = devices.get(network.name)!;
      return [`ip link add link eth1 name ${device} type vlan id ${network.vlan}`, `ip addr add ${network.router} dev ${device}`, `ip link set ${device} up`];
    }),
  ]);
  for (const name of lanHosts(lan)) {
    const guests = lan.guests.filter((guest) => guest.host === name);
    out[name] = script([
      ...BRIDGE,
      ...port("eth1", networksOf(lan, name).map((network) => network.vlan)),
      ...guests.flatMap((guest, index) => port(`eth${index + 2}`, [vlanOf(guest)], " pvid untagged")),
    ]);
  }
  for (const guest of lan.guests) {
    const [router, length] = routerOf(guest).split("/");
    // Docker gives each container a default route on eth0. A guest has only its LAN.
    out[guest.name] = script([`ip addr add ${guest.address}/${length} dev eth1`, "ip link set eth1 up", `ip route replace default via ${router} dev eth1`]);
  }
  return out;
};

/** This function gives the topology file of containerlab for a site. Each part is a container of the harness image. */
export const lanTopology = (lab: string, dir: string, image: string, lan: Lan): string => {
  const ports = switchPorts(lan);
  const nodes = Object.keys(lanScripts(lan)).flatMap((name) => [
    `    ${name}:`,
    "      kind: linux",
    `      image: ${image}`,
    "      binds:",
    `        - ${dir}/${name}.sh:/lan/setup.sh:ro`,
    ...(name === LAN_ROUTER ? ["      sysctls:", "        net.ipv4.ip_forward: 1", "        net.ipv4.conf.all.rp_filter: 0", "        net.ipv4.conf.default.rp_filter: 0"] : []),
  ]);
  const links = [
    ...[...ports].map(([name, device]) => [`${SWITCH}:${device}`, `${name}:eth1`]),
    ...lanHosts(lan).flatMap((name) => lan.guests.filter((guest) => guest.host === name).map((guest, index) => [`${name}:eth${index + 2}`, `${guest.name}:eth1`])),
  ];
  return [
    `name: ${lab}`,
    "mgmt:",
    `  network: clab-${lab}`,
    "  ipv4-subnet: auto",
    "topology:",
    "  nodes:",
    ...nodes,
    "  links:",
    ...links.flatMap(([a, b]) => [`    - endpoints: ["${a}", "${b}"]`, "      mtu: 1500"]),
    "",
  ].join("\n");
};

/** A command of a fault: the part that it starts in, and its arguments. */
export interface LanCommand {
  readonly part: string;
  readonly argv: readonly string[];
}

/** This function gives the commands that apply a fault (`down`) or that clear it (`up`). The control has none. */
export const lanFaultCommands = (lan: Lan, fault: LanFault | LanControl, state: "down" | "up"): LanCommand[] => {
  if (fault.kind === "none") return [];
  const set = (part: string, device: string): LanCommand => ({ part, argv: ["ip", "link", "set", device, state] });
  // The router has one port. Its cable is that port, thus the two kinds are one fault for it.
  if (fault.kind === "partition" || fault.host === LAN_ROUTER) return [set(SWITCH, switchPorts(lan).get(fault.host)!)];
  const guests = lan.guests.filter((guest) => guest.host === fault.host);
  return ["eth1", ...guests.map((_, index) => `eth${index + 2}`)].map((device) => set(fault.host, device));
};

/** This script sends 2 echo requests to each address at the same time, and it prints each address that answers. */
const ECHO = 'for to in "$@"; do (if ping -c 2 -W 1 "$to" >/dev/null 2>&1; then echo "$to"; fi) & done; wait';

/** The format of the record of a fault of a LAN lab. */
export const LAN_RECORD_FORMAT = "harness-lan/1";

/** These are the longest times in ms that a site gets to start, and to come back after a fault. */
const READY_MS = 60_000;
const POLL_MS = 500;

/** The options of a LAN lab. */
export interface LanLabOptions {
  readonly lan: Lan;
  /** The commit of the code that operates, for the record. */
  readonly code: RecordCode;
}

/** An open LAN lab. */
export interface LanLab {
  readonly lan: Lan;
  readonly code: RecordCode;
  readonly image: FabricImage;
  readonly containerlab: string;
  readonly substrate: Substrate;
  /** This method starts a command in the container of a part, and gives its output. */
  run(command: LanCommand): Promise<string>;
  /** This method measures the reach of each guest with ICMP echo. */
  reach(): Promise<LanReach>;
  /** This method destroys the parts. */
  close(): Promise<void>;
}

/** The record of one fault of a LAN lab. */
export interface LanRecord {
  readonly format: typeof LAN_RECORD_FORMAT;
  readonly fault: LanFault | LanControl;
  /** The time when `runLanFault` started the fault, in ISO 8601. */
  readonly at: string;
  readonly code: RecordCode;
  readonly substrate: Substrate;
  /** The image of the harness. Each part operates from it. */
  readonly image: FabricImage;
  readonly containerlab: string;
  readonly lan: Lan;
  /** The reach that the law gives under the fault. */
  readonly expected: LanReach;
  /** The reach that the lab has under the fault. */
  readonly measured: LanReach;
  /** The time in ms from the clear until the lab has each pair of the site with no fault again. The control gives 0. */
  readonly restoredMs: number;
}

/** This function waits until the lab has the reach of the site with no fault, and gives the time in ms. It rejects after `READY_MS`. */
const whole = async (lab: LanLab): Promise<number> => {
  const expected = lanReach(lab.lan);
  const start = performance.now();
  for (;;) {
    const problems = lanReachProblems(expected, await lab.reach());
    const ms = Math.round(performance.now() - start);
    if (problems.length === 0) return ms;
    if (ms > READY_MS) throw new Error(`the site does not have its reach after ${ms} ms: ${problems.join(", ")}`);
    await sleep(POLL_MS);
  }
};

/**
 * This function opens a site as a lab. It throws a `RangeError` for a site with problems. The promise rejects when the
 * lab does not have the reach of the law with no fault. The lab needs a Linux host with Docker, containerlab and sudo.
 */
export const openLanLab = async (options: LanLabOptions): Promise<LanLab> => {
  const { lan, code } = options;
  const problems = lanProblems(lan);
  if (problems.length > 0) throw new RangeError(`openLanLab: ${problems.join(". ")}.`);
  const image = await harnessImage();
  const build = buildRecordOf(shippedSource("harness"));
  const name = `lan-${randomBytes(4).toString("hex")}`;
  const dir = await mkdtemp(join(tmpdir(), "lan-"));
  const file = join(dir, "lab.clab.yml");
  const scripts = lanScripts(lan);
  const close = async (): Promise<void> => {
    await host("sudo", ["containerlab", "destroy", "-t", file, "--cleanup"]).catch(() => undefined);
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  };
  const run = ({ part, argv }: LanCommand): Promise<string> => host("docker", ["exec", `clab-${name}-${part}`, ...argv]);
  try {
    for (const [part, text] of Object.entries(scripts)) await writeFile(join(dir, `${part}.sh`), text);
    await writeFile(file, lanTopology(name, dir, image, lan));
    await host("sudo", ["containerlab", "deploy", "-t", file]);
    await Promise.all(Object.keys(scripts).map((part) => run({ part, argv: ["sh", "/lan/setup.sh"] })));
    const lab: LanLab = {
      lan,
      code,
      image: { tag: image, ...(build === undefined ? {} : { build }) },
      containerlab: await containerlabVersion(),
      substrate: substrateHere("E3"),
      run,
      async reach() {
        const rows = await Promise.all(
          lan.guests.map(async (from): Promise<[string, string[]]> => {
            const others = lan.guests.filter((to) => to.name !== from.name);
            const answers = new Set((await run({ part: from.name, argv: ["sh", "-c", ECHO, "sh", ...others.map((to) => to.address)] })).split("\n"));
            return [from.name, others.filter((to) => answers.has(to.address)).map((to) => to.name)];
          }),
        );
        return Object.fromEntries(rows);
      },
      close,
    };
    await whole(lab);
    return lab;
  } catch (error) {
    await close();
    throw error;
  }
};

/**
 * This function applies one fault, or the control, to the lab, and gives its record. It throws a `RangeError` for a fault
 * with problems. It clears the fault and waits for the reach of the whole site, thus the next fault starts from a whole site.
 */
export const runLanFault = async (lab: LanLab, fault: LanFault | LanControl): Promise<LanRecord> => {
  const problems = lanFaultProblems(lab.lan, fault);
  if (problems.length > 0) throw new RangeError(`runLanFault: ${problems.join(" ")}`);
  const at = new Date().toISOString();
  let measured: LanReach;
  try {
    for (const command of lanFaultCommands(lab.lan, fault, "down")) await lab.run(command);
    measured = await lab.reach();
  } finally {
    for (const command of lanFaultCommands(lab.lan, fault, "up")) await lab.run(command);
  }
  const { code, substrate, image, containerlab, lan } = lab;
  return { format: LAN_RECORD_FORMAT, fault, at, code, substrate, image, containerlab, lan, expected: lanReach(lan, fault), measured, restoredMs: fault.kind === "none" ? 0 : await whole(lab) };
};

/** This function gives each problem of a record of a LAN lab: an absent pin, or a pair where the lab and the law differ. */
export const lanRecordProblems = (record: Pick<LanRecord, "code" | "image" | "expected" | "measured">): string[] => [
  ...commitProblems(record.code.commit),
  ...(record.code.dirty ? [DIRTY] : []),
  ...imagePinProblems("the image of the harness", record.image.tag, record.image.build),
  ...lanReachProblems(record.expected, record.measured),
];

/**
 * This site is the sample of the tests. Its addresses are the three networks for documentation of RFC 5737, thus it is
 * no real site. Host `alpha` holds two guests of one network, thus a lost host and a cut cable differ.
 */
export const SAMPLE_LAN: Lan = {
  networks: [
    { name: "home", vlan: 10, router: "192.0.2.1/24" },
    { name: "servers", vlan: 20, router: "198.51.100.1/24" },
    { name: "jobs", vlan: 30, router: "203.0.113.1/24" },
  ],
  guests: [
    { name: "store", host: "alpha", network: "servers", address: "198.51.100.10" },
    { name: "database", host: "alpha", network: "servers", address: "198.51.100.11" },
    { name: "job-one", host: "alpha", network: "jobs", address: "203.0.113.10" },
    { name: "web", host: "beta", network: "servers", address: "198.51.100.12" },
    { name: "job-two", host: "beta", network: "jobs", address: "203.0.113.11" },
    { name: "laptop", host: "desk", network: "home", address: "192.0.2.10" },
  ],
  allow: [
    { from: "home", to: "servers" },
    { from: "home", to: "jobs" },
  ],
};
