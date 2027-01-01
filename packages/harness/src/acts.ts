import { isHopPlace, isSiblingPlace } from "./cell.ts";
import type { Cell, FaultPlace, Hop, HopPlace, KernelRecord, Target } from "./cell.ts";
import type { HostActs, HostPlaces, SiblingAct } from "./host-acts.ts";
import { hostActs } from "./host-acts.ts";
import type { FaultOptions, NetworkFault } from "./lab.ts";

/** An exec starts a command in one place of a lab, and gives its standard output with no space at its ends. It throws for an exit code that is not 0. */
export type Exec = (argv: readonly string[]) => Promise<string>;

/** A stamp brackets an act on CLOCK_MONOTONIC, in ns. */
interface Stamped {
  readonly t0: number;
  readonly t1: number;
}

/** These are the parts of one hop that the acts of a lab read. */
export interface HopParts {
  readonly name: string;
  readonly kind: Hop["kind"];
  /** This exec starts a command in the network namespace of the hop, with the image of the harness. */
  readonly exec: Exec;
  /** These are the peers of the hop: an address on the side of the client, and an address with its port toward the target. */
  readonly peer: { readonly client: string; readonly target: string };
  /** These are the devices of the hop toward each side. */
  readonly devices: { readonly client: string; readonly target: string };
}

/**
 * The parts of a lab are the places where its acts start their commands. A tier gives them: a
 * container of Docker, or a namespace of a pod. The acts are then the same code on each tier.
 */
export interface LabParts {
  readonly target: Target;
  /** This exec starts a command in the target. */
  readonly server: Exec;
  /** This exec starts a command in the network namespace of the client, with the image of the harness and all privileges. */
  readonly client: Exec;
  /** This exec starts a command in the network namespace of the target, with the image of the harness. */
  readonly injector: Exec;
  /** This function gives the exec of the network namespace of the target that can set a sysctl. A lab starts it at the first use. */
  readonly targetAdmin: () => Promise<Exec>;
  /** This address is the address that the client connects to. */
  readonly targetIp: string;
  /** This address is the peer that the target sees. */
  readonly targetPeer: string;
  /** These are the devices of the two ends. */
  readonly devices: { readonly client: string; readonly target: string };
  readonly hops: readonly HopParts[];
  /** These are the places of the host faults (`Topology.host`). Without them, a lab has only the fault of its own link. */
  readonly host?: HostPlaces;
}

/** These are the actions of the injector that lift each network fault. */
export const LIFT: Readonly<Record<NetworkFault, string>> = {
  blackhole: "clear",
  rst: "clear-rst",
  reject: "clear-reject",
  mtu: "clear-mtu",
  "fin-ack": "clear-fin-ack",
  silence: "clear-silence",
};

/** This function gives the arguments of the injector for the options of a fault. */
export const optionArgs = (options: FaultOptions): string[] => [
  ...(options.direction === undefined ? [] : ["--direction", options.direction]),
  ...(options.protocol === undefined ? [] : ["--protocol", options.protocol]),
  ...(options.code === undefined ? [] : ["--code", options.code]),
  ...(options.above === undefined ? [] : ["--above", String(options.above)]),
  ...(options.handshake === undefined ? [] : ["--handshake", options.handshake]),
];

/**
 * This function gives the argv of the injector for a network fault at a place, or for its lift. The
 * lab gives the peer of the place and, at a router, its device (`--via`). The peers of the options
 * replace the peer.
 *
 * A silence names no peer and takes no option. It acts only at a hop or at a sibling, and the side of the hop has no
 * effect on it.
 */
export const faultArgs = (
  kind: NetworkFault,
  at: FaultPlace,
  peer: string,
  via: readonly string[],
  options: FaultOptions = {},
  lift = false,
): string[] => {
  const action = lift ? LIFT[kind] : kind;
  if (kind === "silence") {
    if (!isHopPlace(at) && !isSiblingPlace(at)) throw new Error(`a silence drops each packet of the namespace of a hop, not of ${JSON.stringify(at)}`);
    if (Object.values(options).some((value) => value !== undefined)) throw new Error("a silence takes no options");
    return ["/opt/harness/inject", action];
  }
  return ["/opt/harness/inject", action, options.peers?.join(",") ?? peer, ...optionArgs(options), ...via];
};

/** This function starts the injector with a command, and gives its stamp: its last line. */
export const stamped = async (exec: Exec, argv: readonly string[]): Promise<Stamped> => {
  const stamp = JSON.parse((await exec(argv)).split("\n").at(-1)!) as Stamped;
  return { t0: stamp.t0, t1: stamp.t1 };
};

/** This function sets sysctls in one namespace, and reads each one back. */
export const setSysctls = async (exec: Exec, values: Readonly<Record<string, string>>): Promise<Record<string, string>> => {
  const settings = Object.entries(values).map(([key, value]) => `${key}=${value}`);
  if (settings.length > 0) await exec(["sysctl", "-q", "-w", ...settings]);
  const read: Record<string, string> = {};
  for (const key of Object.keys(values)) read[key] = await exec(["sysctl", "-n", key]);
  return read;
};

/**
 * This function gives the direction of a drop of one direction (`Cell.drops`), relative to the namespace of its rule. In
 * the target, or at a hop toward the client, the segments to the server come in. In the client, they go out. Without
 * `drops`, the rule acts on the two directions, and the function gives undefined.
 */
export const dropDirection = (drops: Cell["drops"], at: FaultPlace): FaultOptions["direction"] => {
  if (drops === undefined) return undefined;
  const towardServerComesIn = at === "target" || (isHopPlace(at) && at.toward === "client");
  return (drops === "to-server") === towardServerComesIn ? "in" : "out";
};

/** These are the acts of a lab that a tier does only through its parts. The text of each one is at `Lab`. */
export interface LabActs extends HostActs {
  sysctl(values: Readonly<Record<string, string>>): Promise<Record<string, string>>;
  configure(values: Readonly<Record<string, string>>): Promise<Record<string, string>>;
  targetSysctl(values: Readonly<Record<string, string>>): Promise<Record<string, string>>;
  namespaceSetup(commands: readonly (readonly string[])[]): Promise<void>;
  serverClose(): Promise<void>;
  exec(argv: readonly string[]): Promise<string>;
  setup(commands: ReadonlyArray<readonly string[]>): Promise<void>;
  kill(): Promise<void>;
  fault(kind: NetworkFault, at?: FaultPlace, options?: FaultOptions): Promise<{ t0: number; t1: number }>;
  lift(kind: NetworkFault, at?: FaultPlace, options?: FaultOptions): Promise<void>;
  heal(at: FaultPlace, when: number, options?: Pick<FaultOptions, "direction">): Promise<{ t0: number; t1: number }>;
  netem(spec: string | null, at?: FaultPlace): Promise<{ t0: number; t1: number }>;
  offload(on: boolean, at?: FaultPlace): Promise<void>;
  warm(): Promise<void>;
  forget(): Promise<void>;
}

/** This function gives the acts of a lab over its parts. */
export const labActs = (parts: LabParts): LabActs => {
  const { target, server, client, injector, devices } = parts;
  const proxies = parts.hops.filter((hop) => hop.kind === "proxy");
  const hopNamed = (name: string): HopParts => {
    const found = parts.hops.find((hop) => hop.name === name);
    if (found === undefined) throw new Error(`the topology has no hop ${name}`);
    return found;
  };
  const siblingAt = (name: string): Promise<SiblingAct> => {
    if (parts.host === undefined) throw new Error(`a lab of this tier has no sibling ${name}`);
    return parts.host.sibling(name);
  };
  const hopPlace = (at: FaultPlace): HopPlace => {
    if (!isHopPlace(at)) throw new Error(`a lab of a topology has no part ${JSON.stringify(at)}: a group cell opens a group lab`);
    return at;
  };
  /**
   * This function gives the namespace and the peer of the rules of a fault at a place, and the
   * other arguments of the injector. At a proxy, the rules are INPUT and OUTPUT rules, which act
   * on its sockets. A router forwards past INPUT and OUTPUT, thus its rules are FORWARD rules on
   * its device toward the side (`--via`).
   */
  const placeOf = async (place: FaultPlace): Promise<[Exec, string, string[]]> => {
    if (place === "client") return [client, parts.targetIp, []];
    if (place === "target") return [injector, parts.targetPeer, []];
    if (isSiblingPlace(place)) {
      const sibling = await siblingAt(place.sibling);
      return [sibling.exec, sibling.peer, []];
    }
    const at = hopPlace(place);
    const hop = hopNamed(at.hop);
    const peer = at.toward === "client" ? hop.peer.client : hop.peer.target.split(":")[0]!;
    const via = hop.kind === "router" ? ["--via", hop.devices[at.toward]] : [];
    return [hop.exec, peer, via];
  };
  /** This function gives the namespace and the device of netem at a place: an end, or the device of a hop toward a side. */
  const deviceAt = async (place: FaultPlace): Promise<[Exec, string]> => {
    if (place === "client") return [client, devices.client];
    if (place === "target") return [injector, devices.target];
    if (isSiblingPlace(place)) {
      const sibling = await siblingAt(place.sibling);
      return [sibling.exec, sibling.device];
    }
    const at = hopPlace(place);
    const hop = hopNamed(at.hop);
    return [hop.exec, hop.devices[at.toward]];
  };
  const network: Pick<LabActs, "fault" | "lift" | "netem"> = {
    async fault(kind, at = "target", options = {}) {
      const [where, peer, via] = await placeOf(at);
      return stamped(where, faultArgs(kind, at, peer, via, options));
    },
    async lift(kind, at = "target", options = {}) {
      const [where, peer, via] = await placeOf(at);
      await where(faultArgs(kind, at, peer, via, options, true));
    },
    async netem(spec, at = "target") {
      const [where, device] = await deviceAt(at);
      const args = spec === null ? ["clear-netem", device] : ["netem", device, ...spec.split(/\s+/)];
      return stamped(where, ["/opt/harness/inject", ...args]);
    },
  };
  return {
    ...network,
    ...hostActs(client, devices.client, parts.host, network),
    sysctl: (values) => setSysctls(client, values),
    async targetSysctl(values) {
      // only when a cell asks for it: otherwise the namespace of the target stays as it is
      return Object.keys(values).length === 0 ? {} : setSysctls(await parts.targetAdmin(), values);
    },
    async namespaceSetup(commands) {
      for (const command of commands) {
        await client(command);
        await injector(command);
      }
    },
    async configure(values) {
      const read: Record<string, string> = {};
      if (Object.keys(values).length === 0) return read;
      const how = target.settings;
      if (how === undefined) throw new Error(`${target.image} names no way to set its settings`);
      for (const [name, value] of Object.entries(values)) {
        await server([...how.set, name, value]);
        read[name] = (await server([...how.get, name])).split("\n").at(-1) ?? "";
      }
      return read;
    },
    async heal(at, when, { direction } = {}) {
      const [where, peer, via] = await placeOf(at);
      return stamped(where, ["/opt/harness/inject", "clear", peer, "--at", String(Math.round(when)), ...(direction === undefined ? [] : ["--direction", direction]), ...via]);
    },
    async offload(on, at = "target") {
      // at a hop, the two devices: a router merges what it receives (GRO) and forwards it whole
      const each = isHopPlace(at) ? Object.values(hopNamed(at.hop).devices) : [(await deviceAt(at))[1]];
      const [where] = await deviceAt(at);
      for (const device of each) await where(["/opt/harness/inject", "offload", device, on ? "on" : "off"]);
    },
    async serverClose() {
      if (target.close === undefined) throw new Error(`${target.image} names no way to close its clients`);
      await server(target.close);
    },
    exec: (argv) => server(argv),
    async setup(commands) {
      for (const argv of commands) await server(argv);
    },
    async kill() {
      if (target.kill === undefined) throw new Error(`${target.image} names no way to kill its server`);
      await server(target.kill);
    },
    async warm() {
      await client(["ping", "-c", "2", "-W", "2", parts.targetIp]);
      await injector(["ping", "-c", "2", "-W", "2", parts.targetPeer]);
      for (const hop of proxies) await hop.exec(["ping", "-c", "2", "-W", "2", hop.peer.target.split(":")[0]!]);
    },
    async forget() {
      const flush = ["ip", "tcp_metrics", "flush", "all"];
      for (const exec of [client, injector, ...proxies.map((hop) => hop.exec)]) await exec(flush);
    },
  };
};

/** This time is the longest wait for a clock line of the prober, in ms. */
const CLOCK_MS = 5_000;

/**
 * This function waits for the next clock line of the prober, and gives its count of lost records. It
 * gives null when no clock line comes in 5 s. The prober drains its ring each 20 ms, and it writes a
 * clock line each second.
 */
export const lostAtClock = (records: readonly KernelRecord[]): Promise<number | null> => {
  const after = records.length;
  return new Promise((resolve) => {
    const started = Date.now();
    const look = () => {
      const line = records.slice(after).find((record) => record.ev === "clock");
      if (line !== undefined) resolve(Number(line["lost"] ?? 0));
      else if (Date.now() - started > CLOCK_MS) resolve(null);
      else setTimeout(look, 50);
    };
    look();
  });
};

/** These are the values of CONFIG_HZ that Linux offers. */
const RATES: readonly number[] = [100, 250, 300, 1000];

/**
 * This function gives HZ from two readings of /proc/timer_list, one second apart: its `now at`
 * time in ns and its jiffies. It gives the nearest rate that Linux offers, or null when the
 * measurement is more than 5 % from each of them.
 */
export const hzOf = (first: { now: number; jiffies: number }, second: { now: number; jiffies: number }): string | null => {
  const seconds = (second.now - first.now) / 1e9;
  if (!(seconds > 0)) return null;
  const rate = (second.jiffies - first.jiffies) / seconds;
  const nearest = RATES.reduce((best, each) => (Math.abs(each - rate) < Math.abs(best - rate) ? each : best));
  return Math.abs(nearest - rate) / nearest <= 0.05 ? String(nearest) : null;
};

/** This function measures HZ in a place with all privileges: jiffies against the time of the kernel, one second apart. */
const measuredHz = async (exec: Exec): Promise<string | null> => {
  const read = "awk '/^now at/ {now=$3} /^jiffies:/ {print now, $2; exit}' /proc/timer_list";
  const text = await exec(["sh", "-c", `${read}; sleep 1; ${read}`]).catch(() => "");
  const values = text.split(/\s+/).filter((each) => each !== "").map(Number);
  if (values.length !== 4 || values.some((each) => !Number.isFinite(each))) return null;
  return hzOf({ now: values[0]!, jiffies: values[1]! }, { now: values[2]!, jiffies: values[3]! });
};

/** These are the facts of the kernel of a machine in a manifest. */
export interface KernelFacts {
  readonly kernel: string;
  readonly architecture: string;
  readonly hz: string | null;
  readonly hzFrom?: "config" | "measured";
  readonly boot_id: string;
}

/** This function reads the facts of the kernel in a place with all privileges and the image of the harness. */
export const kernelFacts = async (exec: Exec): Promise<KernelFacts> => {
  const config = await exec(["zcat", "/proc/config.gz"]).catch(() => "");
  const configured = /^CONFIG_HZ=(\d+)$/m.exec(config)?.[1];
  const measured = configured === undefined ? await measuredHz(exec) : null;
  return {
    kernel: await exec(["uname", "-r"]),
    architecture: await exec(["uname", "-m"]),
    ...(configured !== undefined ? { hz: configured, hzFrom: "config" as const } : measured === null ? { hz: null } : { hz: measured, hzFrom: "measured" as const }),
    boot_id: await exec(["cat", "/proc/sys/kernel/random/boot_id"]),
  };
};
