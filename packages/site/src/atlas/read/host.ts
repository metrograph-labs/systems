/**
 * These readers make the records of a host from the output of its commands. Each reader is a pure function of a text, with
 * no process. They read only the names, the counts and the states that the atlas draws, thus a MAC address does not stay.
 */
import { chooseRoute, type Route } from "@mark1russell7/automata";
import { booleanOf, fieldOf, numberOf, recordOf, textOf } from "@mark1russell7/optional/read";
import type { NicFeatures, Support } from "../records/nics.ts";
import { jsonItems } from "./json.ts";

/** An address of a device, with the length of its prefix. */
export interface HostAddress {
  readonly address: string;
  readonly length: number;
}

/** A network interface of the kernel. */
export interface HostLink {
  readonly name: string;
  /** the kind that `ip -d` gives, for example `veth`. An empty text is a device with no kind, for example a card */
  readonly kind: string;
  /** the output has no details, thus the kind is not known */
  readonly vague: boolean;
  readonly loopback: boolean;
  readonly up: boolean;
  readonly carrier: boolean;
  readonly mtu?: number;
  readonly qdisc?: string;
  /** the bridge or the bond that holds the device */
  readonly master?: string;
  /** the device below, or the other end of a veth pair */
  readonly parent?: string;
  /** the other end is in another network namespace */
  readonly elsewhere: boolean;
  /** the queues that the kernel made. A card can use fewer of them */
  readonly queues?: { readonly rx: number; readonly tx: number };
  readonly bus?: string;
  readonly slot?: string;
  /** the count of the virtual functions of the device */
  readonly functions: number;
  readonly addresses: readonly HostAddress[];
}

/** This function gives the slot of a PCI device with its domain, as the kernel writes it. */
export const pciSlot = (text: string): string => (/^[0-9a-f]{2}:/i.test(text) && text.split(":").length === 2 ? `0000:${text}` : text).toLowerCase();

const listOf = (value: unknown, key: string): readonly unknown[] => {
  const list = fieldOf(value, key);
  return Array.isArray(list) ? list : [];
};

/** This function reads `ip -d -j link` or `ip -d -j address`. The second one has the addresses too. */
export const readLinks = (text: string): HostLink[] => {
  const links = new Map<string, HostLink>();
  for (const item of jsonItems(text)) {
    const name = textOf(item, "ifname");
    // `ip` writes an empty object for a device that a filter hides
    if (name === undefined) continue;
    const flags = listOf(item, "flags");
    const [mtu, qdisc, master, bus, slot] = [numberOf(item, "mtu"), textOf(item, "qdisc"), textOf(item, "master"), textOf(item, "parentbus"), textOf(item, "parentdev")];
    const elsewhere = fieldOf(item, "link_netnsid") !== undefined;
    const parent = elsewhere ? undefined : textOf(item, "link");
    const [rx, tx] = [numberOf(item, "num_rx_queues"), numberOf(item, "num_tx_queues")];
    const loopback = textOf(item, "link_type") === "loopback";
    const addresses = listOf(item, "addr_info").flatMap((each): HostAddress[] => {
      const [address, length] = [textOf(each, "local"), numberOf(each, "prefixlen")];
      return address === undefined || length === undefined ? [] : [{ address, length }];
    });
    links.set(name, {
      name,
      kind: textOf(recordOf(item, "linkinfo"), "info_kind") ?? "",
      vague: !loopback && fieldOf(item, "linkinfo") === undefined && rx === undefined && tx === undefined,
      loopback,
      up: flags.includes("UP"),
      carrier: !flags.includes("NO-CARRIER") && textOf(item, "operstate") !== "DOWN",
      elsewhere,
      functions: listOf(item, "vfinfo_list").length,
      addresses,
      ...(mtu === undefined ? {} : { mtu }),
      ...(qdisc === undefined ? {} : { qdisc }),
      ...(master === undefined ? {} : { master }),
      ...(parent === undefined ? {} : { parent }),
      ...(rx === undefined || tx === undefined ? {} : { queues: { rx, tx } }),
      ...(bus === undefined ? {} : { bus }),
      ...(slot === undefined ? {} : { slot: pciSlot(slot) }),
    });
  }
  return [...links.values()];
};

/** The routes of a host, and the routes that the walk of a packet cannot use. */
export interface HostRoutes {
  readonly routes: readonly Route[];
  readonly left: readonly string[];
}

/** This function reads `ip -j route`. A route with two next hops or more gives its first one, and `left` tells it. */
export const readRoutes = (text: string): HostRoutes => {
  const routes: Route[] = [];
  const left: string[] = [];
  for (const item of jsonItems(text)) {
    const said = textOf(item, "dst");
    if (said === undefined) continue;
    const hops = listOf(item, "nexthops");
    const hop = hops[0] ?? item;
    const via = textOf(hop, "gateway") ?? textOf(recordOf(hop, "via"), "host");
    const device = textOf(hop, "dev");
    const metric = numberOf(item, "metric");
    const v6 = [said, via, textOf(item, "prefsrc")].some((each) => each?.includes(":") === true);
    const [prefix, bits] = said === "default" ? [v6 ? "::" : "0.0.0.0", "0"] : (said.split("/") as [string, string?]);
    const length = bits === undefined ? (prefix.includes(":") ? 128 : 32) : Number(bits);
    if (device === undefined) {
      left.push(`The route to ${said} has no device (${textOf(item, "type") ?? "no type"}).`);
      continue;
    }
    if (hops.length > 1) left.push(`The route to ${said} has ${hops.length} next hops. The atlas uses the first one.`);
    const route: Route = { prefix, length, device, ...(via === undefined ? {} : { via }), ...(metric === undefined ? {} : { metric }) };
    // a wrong prefix throws a `RangeError` here, and not in the middle of a walk
    chooseRoute([route], prefix);
    routes.push(route);
  }
  return { routes, left };
};

/** A card of the PCI bus. */
export interface PciCard {
  readonly slot: string;
  readonly kind: string;
  readonly vendor?: string;
  readonly model?: string;
  readonly driver?: string;
  readonly numa?: number;
}

/** This function reads `lspci -D -vmmk`: one block of lines for each card, with an empty line between two blocks. */
export const readPci = (text: string): PciCard[] => {
  const cards: PciCard[] = [];
  for (const block of text.split(/\n\s*\n/)) {
    const fields = new Map<string, string>();
    for (const line of block.split("\n")) {
      if (line.trim() === "") continue;
      const found = /^(\w+):\s+(.*)$/.exec(line.trim());
      if (found === null) throw new TypeError(`a line is not in the format of lspci -vmm: ${line.trim().slice(0, 40)}`);
      // the first `Module` of a card is sufficient
      if (!fields.has(found[1]!)) fields.set(found[1]!, found[2]!);
    }
    const slot = fields.get("Slot");
    if (slot === undefined) continue;
    const [vendor, model, driver, numa] = [fields.get("Vendor"), fields.get("Device"), fields.get("Driver"), fields.get("NUMANode")];
    cards.push({ slot: pciSlot(slot), kind: fields.get("Class") ?? "", ...(vendor === undefined ? {} : { vendor }), ...(model === undefined ? {} : { model }), ...(driver === undefined ? {} : { driver }), ...(numa === undefined ? {} : { numa: Number(numa) }) });
  }
  return cards;
};

/** The facts of `/sys/class/net` for one device. */
export interface SysDevice {
  /** no hardware is below the device */
  readonly virtual?: boolean;
  readonly bus?: string;
  readonly slot?: string;
  /** the speed of the link, in Mb/s */
  readonly speed?: number;
  readonly carrier?: boolean;
  /** the device is a virtual function of a card */
  readonly isFunction?: boolean;
  readonly rx?: number;
  readonly tx?: number;
}

const SLOT = /[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]/gi;

const placeOf = (target: string): SysDevice => {
  if (target.includes("/virtual/")) return { virtual: true };
  if (/\/virtio\d+\//.test(target)) return { virtual: false, bus: "virtio" };
  if (/\/usb\d+\//.test(target)) return { virtual: false, bus: "usb" };
  const slot = target.match(SLOT)?.at(-1);
  return { virtual: false, ...(slot === undefined ? {} : { bus: "pci", slot: slot.toLowerCase() }) };
};

/**
 * This function reads the lines of `/sys/class/net`. The lines are the links of `ls -l`, the values of `grep -H .`, and the
 * names of the queues from `ls -d`. Each other line has no meaning here.
 */
export const readSysNet = (text: string): ReadonlyMap<string, SysDevice> => {
  const devices = new Map<string, SysDevice>();
  const add = (name: string, more: SysDevice): void => void devices.set(name, { ...devices.get(name), ...more });
  for (const line of text.split("\n")) {
    const link = /(\S+) -> (\S+)$/.exec(line.trim());
    if (link !== null) {
      add(link[1]!.split("/").at(-1)!, placeOf(link[2]!));
      continue;
    }
    const [, name, path] = /\/sys\/class\/net\/([^/\s]+)\/(.+)$/.exec(line.trim()) ?? [];
    if (name === undefined || path === undefined) continue;
    const queue = /^queues\/(rx|tx)-(\d+)/.exec(path);
    if (queue !== null) {
      const side = queue[1] as "rx" | "tx";
      add(name, { [side]: Math.max(devices.get(name)?.[side] ?? 0, Number(queue[2]) + 1) });
    } else if (path.startsWith("device/physfn")) add(name, { isFunction: true });
    else if (path.startsWith("carrier:")) add(name, { carrier: path.endsWith("1") });
    // a link that is down has the speed -1
    else if (path.startsWith("speed:") && Number(path.slice(6)) > 0) add(name, { speed: Number(path.slice(6)) });
  }
  return devices;
};

/** The settings of one card. A number is what the card uses, and `most` is its limit. */
export interface CardSettings {
  readonly rx?: number;
  readonly tx?: number;
  /** the largest count of queues that the card can use */
  readonly most?: number;
  readonly rxRing?: number;
  readonly txRing?: number;
  /** each feature of `ethtool -k`: it operates, it is off, or the driver cannot change it from off */
  readonly features: Readonly<Record<string, "on" | "off" | "none">>;
}

const FEATURES = ["rx-checksumming", "tx-checksumming", "tcp-segmentation-offload", "receive-hashing"] as const;

/** This function reads the output of `ethtool --json` with `-l`, `-g` and `-k`, for one device or more. */
export const readCardSettings = (text: string): ReadonlyMap<string, CardSettings> => {
  const cards = new Map<string, CardSettings>();
  for (const item of jsonItems(text)) {
    const name = textOf(item, "ifname");
    if (name === undefined) throw new TypeError("a value of ethtool has no ifname");
    const [combined, rx, tx] = [numberOf(item, "combined"), numberOf(item, "rx"), numberOf(item, "tx")];
    const before = cards.get(name) ?? { features: {} };
    const features = FEATURES.flatMap((each): Array<[string, "on" | "off" | "none"]> => {
      const feature = recordOf(item, each);
      return feature === undefined ? [] : [[each, booleanOf(feature, "active") === true ? "on" : booleanOf(feature, "fixed") === true ? "none" : "off"]];
    });
    // the counts of the queues have a `combined-max` or an `other-max`, and the sizes of the rings do not
    const channels = Object.keys(item as object).some((key) => /^(combined|other)(-max)?$/.test(key));
    const mostCombined = numberOf(item, "combined-max") ?? 0;
    const counts: Partial<CardSettings> = channels ? { rx: (combined ?? 0) + (rx ?? 0), tx: (combined ?? 0) + (tx ?? 0), most: mostCombined + (numberOf(item, "rx-max") ?? 0) } : { ...(rx === undefined ? {} : { rxRing: rx }), ...(tx === undefined ? {} : { txRing: tx }) };
    cards.set(name, { ...before, ...counts, features: { ...before.features, ...Object.fromEntries(features) } });
  }
  return cards;
};

const supportOf = (state: "on" | "off" | "none" | undefined): Support => (state === undefined ? "unknown" : state === "on" ? "yes" : state === "off" ? "off" : "no");

/** This function gives the features of a card, in the record that each kind of NIC of the catalog has. */
export const featuresOf = (settings: CardSettings | undefined, queues: { readonly rx: number; readonly tx: number } | undefined): NicFeatures => {
  const features = settings?.features ?? {};
  const most = settings?.most;
  return {
    queues: queues === undefined ? "not known" : `${queues.rx} to receive and ${queues.tx} to send${most === undefined || most <= queues.rx ? "" : `, of ${most}`}`,
    rss: queues !== undefined && queues.rx > 1 ? supportOf(features["receive-hashing"] ?? "on") : queues === undefined ? "unknown" : "no",
    checksum: supportOf(features["tx-checksumming"]),
    segments: supportOf(features["tcp-segmentation-offload"]),
    timestamps: "unknown",
  };
};
