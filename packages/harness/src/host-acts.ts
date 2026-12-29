import { setTimeout as sleep } from "node:timers/promises";
import type { Exec } from "./acts.ts";
import type { FaultEdge, HostFault, TimedFault } from "./host-faults.ts";
import { clockOffset, faultEdges, leaseRouter, linkUpCommands } from "./host-faults.ts";
import type { Lab } from "./lab.ts";

/** This path is the script of the services image that starts and stops the services of a network. */
export const SERVICE_SCRIPT = "/opt/services/service.sh";

/** These are the parts of one sibling that the acts of a lab read. */
export interface SiblingAct {
  /** This exec starts a command in the network namespace of the sibling, with the image of the harness and all privileges. */
  readonly exec: Exec;
  readonly device: string;
  /** This address is the peer that the sibling sees: the client, or the last hop of the chain. */
  readonly peer: string;
}

/** These are the places of the host faults of a lab. A tier with no such place gives none, and the act then throws. */
export interface HostPlaces {
  readonly clientIp: string;
  /** This function gives the parts of a sibling by its name. It throws for a name that the lab does not have. */
  readonly sibling: (name: string) => Promise<SiblingAct>;
  /** This exec starts a command in the network namespace of the client, with the services image. */
  readonly services?: Exec;
  /** This part is the DHCP server. `router` is the router of a good lease, `dead` is an address with no host, and `lease` is the time of a lease in seconds. */
  readonly dhcp?: { readonly exec: Exec; readonly router: string; readonly dead: string; readonly lease: number };
  /** This exec starts a command in the false router. */
  readonly notices?: Exec;
  /** These words are the route of IPv6 from the client to the target, as `ip -6 route` takes them. */
  readonly route6?: readonly string[];
  /** This function moves the clock of each client process, in ns from the true clock. */
  readonly clock?: (offset: bigint) => Promise<void>;
}

/** This function gives a part of the lab, or it throws for a lab that does not have the part. */
const needed = <Part>(part: Part | undefined, kind: string): Part => {
  if (part === undefined) throw new Error(`the lab has no part for the host fault ${kind}: the topology does not name it, or the tier does not have it`);
  return part;
};

/** This command reads CLOCK_MONOTONIC in ns from the kernel. It needs all privileges. */
export const CLOCK_COMMAND: readonly string[] = ["awk", "/^now at/ {print $3; exit}", "/proc/timer_list"];

/** This function gives the time of the kernel in ns. */
const instant = async (exec: Exec): Promise<number> => {
  const read = Number(await exec(CLOCK_COMMAND));
  if (!Number.isFinite(read) || read <= 0) throw new Error("the namespace of the client gives no time of the kernel");
  return read;
};

/** This function gives the one-line lease that `lease.sh` prints, or null when the client got none. */
export const leaseOf = (output: string): string | null => /^lease ip=.*$/m.exec(output)?.[0] ?? null;

/** This function starts the DHCP server with one form of its lease. Then the client starts its interface again. It throws when the outcome is not the outcome of the form. */
export const takeLease = async (places: HostPlaces, device: string, form: Extract<HostFault, { kind: "lease" }>["form"] | "good"): Promise<string | null> => {
  const { exec, router, dead, lease } = needed(places.dhcp, "lease");
  const client = needed(places.services, "lease");
  if (form === "silent") await exec([SERVICE_SCRIPT, "stop", "dhcp"]);
  else await exec([SERVICE_SCRIPT, "dhcp", places.clientIp, leaseRouter(form, router, dead), String(lease)]);
  const output = await client([SERVICE_SCRIPT, "lease", device]);
  const got = leaseOf(output);
  if ((got === null) !== (form === "silent")) throw new Error(`the client ${got === null ? "got no lease" : `got the ${got}`} from a DHCP server of the form ${form}: ${output}`);
  return got;
};

/** These are the acts of the host faults of a lab. The text of each one is at `Lab`. */
export interface HostActs {
  applyFault(fault: HostFault): Promise<{ t0: number; t1: number }>;
  liftFault(fault: HostFault): Promise<{ t0: number; t1: number }>;
}

/** These are the acts of the network faults that a fault at a sibling uses. */
type NetworkActs = Pick<Lab, "fault" | "lift" | "netem">;

/** This function gives the acts of the host faults over the namespace of the client and the places of a lab. */
export const hostActs = (client: Exec, device: string, places: HostPlaces | undefined, network: NetworkActs): HostActs => {
  /** These are the addresses and the routes of the link before it went down, or undefined for a link that is up. */
  let before: Parameters<typeof linkUpCommands>[1] | undefined;
  const run = async (exec: Exec, commands: readonly (readonly string[])[]): Promise<void> => {
    for (const command of commands) await exec(command);
  };
  /** This function brackets the commands of an act with two reads of the clock of the kernel. */
  const bracketed = async (act: () => Promise<unknown>): Promise<{ t0: number; t1: number }> => {
    const t0 = await instant(client);
    await act();
    return { t0, t1: await instant(client) };
  };
  const linkDown = async (): Promise<void> => {
    if (before !== undefined) throw new Error("the link of the client is down already");
    before = {
      routes: await client(["ip", "-4", "route", "show", "dev", device]),
      addresses6: await client(["ip", "-6", "-o", "addr", "show", "dev", device, "scope", "global"]),
      routes6: await client(["ip", "-6", "route", "show", "dev", device]),
    };
    await client(["ip", "link", "set", "dev", device, "down"]);
  };
  const linkUp = async (): Promise<void> => {
    if (before === undefined) throw new Error("the link of the client is not down");
    await run(client, linkUpCommands(device, before));
    before = undefined;
  };
  const conflict = async (name: string, on: boolean): Promise<void> => {
    const all = needed(places, "address-conflict");
    const sibling = await all.sibling(name);
    await sibling.exec(["ip", "addr", on ? "replace" : "del", `${all.clientIp}/32`, "dev", sibling.device]);
    // the host that has the address tells its neighbors: each of them then changes its entry
    const [owner, link]: [Exec, string] = on ? [sibling.exec, sibling.device] : [client, device];
    await owner(["arping", "-U", "-c", "1", "-I", link, all.clientIp]);
  };
  const ipv6 = async (form: Extract<HostFault, { kind: "ipv6" }>["form"], on: boolean): Promise<void> => {
    if (form === "no-route") {
      const route = needed(places?.route6, "ipv6");
      await client(["ip", "-6", "route", on ? "del" : "replace", ...route]);
      return;
    }
    const router = needed(places?.notices, "ipv6");
    const reader = needed(places?.services, "ipv6");
    await router(on ? [SERVICE_SCRIPT, "notices"] : [SERVICE_SCRIPT, "stop", "notices"]);
    await reader([SERVICE_SCRIPT, "await", on ? "on" : "off"]);
  };
  const act = (fault: HostFault, on: boolean): Promise<{ t0: number; t1: number }> => {
    switch (fault.kind) {
      case "link-down":
        return bracketed(on ? linkDown : linkUp);
      case "address-conflict":
        return bracketed(() => conflict(fault.sibling, on));
      case "sibling": {
        const at = { sibling: fault.sibling };
        return on ? network.fault(fault.fault, at, fault.options) : bracketed(() => network.lift(fault.fault, at, fault.options));
      }
      case "sibling-netem":
        return network.netem(on ? fault.netem : null, { sibling: fault.sibling });
      case "lease":
        return bracketed(() => takeLease(needed(places, "lease"), device, on ? fault.form : "good"));
      case "ipv6":
        return bracketed(() => ipv6(fault.form, on));
      case "clock":
        return bracketed(() => needed(places?.clock, "clock")(on ? clockOffset(fault.offset) : 0n));
    }
  };
  return { applyFault: (fault) => act(fault, true), liftFault: (fault) => act(fault, false) };
};

/** A played edge is a start or an end of a fault, with the stamps of its act on CLOCK_MONOTONIC in ns. */
export interface PlayedEdge extends FaultEdge {
  readonly t0: number;
  readonly t1: number;
}

/**
 * This function plays timed faults on a lab: it applies each fault at its start and lifts it at its end, in sequence. It
 * waits for `onEdge` after each act, thus a caller can read the client in each state. An edge whose time passed during that wait
 * starts at once, and the stamps give its true time.
 */
export const playFaults = async (
  lab: HostActs,
  faults: readonly TimedFault[],
  onEdge: (edge: PlayedEdge) => Promise<void> = () => Promise.resolve(),
): Promise<PlayedEdge[]> => {
  const started = performance.now();
  const played: PlayedEdge[] = [];
  for (const edge of faultEdges(faults)) {
    await sleep(Math.max(0, edge.at * 1000 - (performance.now() - started)));
    const stamp = await (edge.state === "on" ? lab.applyFault(edge.fault) : lab.liftFault(edge.fault));
    const done = { ...edge, ...stamp };
    played.push(done);
    await onEdge(done);
  }
  return played;
};
