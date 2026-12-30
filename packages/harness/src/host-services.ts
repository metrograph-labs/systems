import { setTimeout as sleep } from "node:timers/promises";
import type { Exec } from "./acts.ts";
import type { LeaseFault } from "./host-faults.ts";
import { leaseRouter } from "./host-faults.ts";

/**
 * This module starts and stops the servers of the services image: the DHCP server (dnsmasq) and the false router
 * (radvd). It also asks for a lease from the client. Each command is argv through the exec of a container.
 */

/** This folder has the files of the services image. */
const FILES = "/opt/services";
/** This folder has the process ids and the logs of the servers. */
const STATE = "/run/harness";
/** This time is how long a wait for a server or for a route goes on, in milliseconds. */
const WAIT_MS = 10_000;
const LOOK_MS = 100;

/** A lease server is one DHCP server with one address to give. */
export interface LeaseServer {
  readonly exec: Exec;
  /** This address is the router of a good lease. */
  readonly router: string;
  /** This address has no host. */
  readonly dead: string;
  /** This count is the seconds of a lease. */
  readonly lease: number;
}

/** A lease is what a client got from a DHCP server. */
export interface Lease {
  readonly ip: string;
  /** This count is the length of the prefix of the network. */
  readonly mask: number;
  readonly router: string | null;
}

/** This function waits until a look gives true. It throws with the message after the longest wait. */
export const until = async (look: () => Promise<boolean>, message: string | (() => string), waitMs: number): Promise<void> => {
  const started = performance.now();
  while (!(await look())) {
    if (performance.now() - started > waitMs) throw new Error(`${typeof message === "string" ? message : message()} after ${waitMs / 1000} s`);
    await sleep(LOOK_MS);
  }
};

/** This function gives the text of a file of a container, or an empty text for a file that is not there. */
const read = (exec: Exec, path: string): Promise<string> => exec(["sh", "-c", 'cat "$1" 2>/dev/null || true', "sh", path]);

/** This function writes a file of a container. */
export const write = async (exec: Exec, path: string, text: string): Promise<void> => {
  await exec(["sh", "-c", 'printf %s "$1" >"$2"', "sh", text, path]);
};

/** This function stops a server by the process id in its file, and waits for its end. A server that did not start has no file. */
export const stopService = async (exec: Exec, name: "dhcp" | "notices" | "ap", waitMs: number = WAIT_MS): Promise<void> => {
  const file = `${STATE}/${name}.pid`;
  const pid = (await read(exec, file)).trim();
  if (pid === "") return;
  // a server that stopped can be a zombie for an instant: its state then tells that it stopped
  const stopped = async (): Promise<boolean> => /^$|\) Z /.test(await read(exec, `/proc/${pid}/stat`));
  if (!(await stopped())) await exec(["kill", "-TERM", pid]);
  await until(stopped, `the service ${name} did not stop`, waitMs);
  await exec(["rm", "-f", file]);
};

/** This function gives the command of a DHCP server that gives one address. An option for the router with no value sends no router. Without the option, dnsmasq gives its own address. */
export const dhcpCommand = (address: string, router: string, seconds: number): string[] => [
  "dnsmasq",
  "--conf-file=/dev/null",
  "--port=0",
  "--user=root",
  "--interface=eth0",
  "--dhcp-authoritative",
  "--no-ping",
  "--log-dhcp",
  `--log-facility=${STATE}/dhcp.log`,
  `--pid-file=${STATE}/dhcp.pid`,
  `--dhcp-leasefile=${STATE}/leases`,
  `--dhcp-range=${address},${address},${seconds}`,
  `--dhcp-option=${router === "none" ? "option:router" : `option:router,${router}`}`,
];

/** This function starts the DHCP server with a form of its lease, or stops it for the form `silent`. Each server starts with no lease of the server before it. */
export const setLeaseServer = async (server: LeaseServer, address: string, form: LeaseFault | "good"): Promise<void> => {
  await stopService(server.exec, "dhcp");
  if (form === "silent") return;
  await server.exec(["rm", "-f", `${STATE}/leases`]);
  await server.exec(dhcpCommand(address, leaseRouter(form, server.router, server.dead), server.lease));
};

/** This function gives the lease in the output of `lease.sh`, or null when the client got none. */
export const leaseOf = (output: string): Lease | null => {
  const found = /^lease (?:bound|renew) ip=(\S+) mask=(\d+) router=(\S+)/m.exec(output);
  return found === null ? null : { ip: found[1]!, mask: Number(found[2]), router: found[3] === "none" ? null : found[3]! };
};

/** This function starts the interface of a client again: it takes the address away, asks for a lease, and puts the lease on the interface. */
export const askLease = async (client: Exec, device: string): Promise<{ readonly lease: Lease | null; readonly output: string }> => {
  await client(["ip", "-4", "addr", "flush", "dev", device]);
  // -n: with no answer to the last request, the program ends with an error, and that is an outcome and not a fault of the lab
  const output = await client(["sh", "-c", 'udhcpc "$@" 2>&1 || true', "sh", "-i", device, "-n", "-q", "-t", "3", "-T", "1", "-A", "1", "-s", `${FILES}/lease.sh`]);
  const lease = leaseOf(output);
  if (lease !== null) {
    await client(["ip", "-4", "addr", "replace", `${lease.ip}/${lease.mask}`, "dev", device]);
    if (lease.router !== null) await client(["ip", "-4", "route", "replace", "default", "via", lease.router, "dev", device]);
  }
  return { lease, output };
};

/** This function starts or stops the false router, and waits until the client has its default route or lost it. At its stop, radvd sends a notice with a lifetime of 0. */
export const setNotices = async (router: Exec, client: Exec, on: boolean, waitMs: number = WAIT_MS): Promise<void> => {
  await stopService(router, "notices");
  if (on) await router(["radvd", `--config=${FILES}/radvd.conf`, `--pidfile=${STATE}/notices.pid`, "--logmethod=logfile", `--logfile=${STATE}/notices.log`]);
  await until(async () => ((await client(["ip", "-6", "route", "show", "default", "proto", "ra"])).trim() !== "") === on, `the client ${on ? "has no" : "still has the"} default route of a router notice`, waitMs);
};
