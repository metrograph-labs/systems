// netdiag as the add-on of the lab of the causes (SYS-139 part 4). The probes, the parse of their raw output, the readers, the
// catalog and the policy are the real code of netdiag. Only the packets are of the simulated world: each run of a probe takes
// one reading from the world, and gives the raw output that the probe has for that reading. No packet leaves the process.

import type { HttpRaw, VisitInput, VisitProbes } from "@mark1russell7/netdiag";
import { DNS_PROBE, HTTP_PROBE, diagnosisPort } from "@mark1russell7/netdiag";
import type { ToolHost } from "@mark1russell7/netdiag/tools";
import { pingProbe } from "@mark1russell7/netdiag/tools";
import type { PortOptions } from "@mark1russell7/service/diagnosis";
import type { CauseClass, CauseLimit, CausePort, CauseSense, CauseWorld, Misread } from "./causes.ts";
import { CAUSE_OPTIONS, CAUSE_TARGET } from "./causes.ts";

const GATEWAY = "192.0.2.1";
const RESOLVER = "192.0.2.53";
/**
 * The visit has the service and one reference: a host that is not of the service, and that no fault of the service changes. A
 * reference tells a fault of the service from a fault of the network. Each host has an address on the old path, which is IPv6,
 * and one on the other path, which is IPv4.
 */
const HOSTS = [
  { host: CAUSE_TARGET.host, old: "2001:db8::80", other: "192.0.2.80" },
  { host: "www.reference.test", old: "2001:db8:1::80", other: "192.0.2.81" },
] as const;
const [SERVICE, REFERENCE] = HOSTS;
const isOfService = (name: string): boolean => name === SERVICE.host || name === SERVICE.old || name === SERVICE.other;
const isOldPath = (address: string): boolean => address.includes(":");

type Signs<T extends string> = Partial<Readonly<Record<CauseClass, T>>>;

const ANSWERS = ["ok", "timeout", "nxdomain"] as const;
const answersOf = (name: string): Signs<(typeof ANSWERS)[number]> => ({ link: "timeout", resolver: "timeout", ...(isOfService(name) ? { name: "nxdomain" } : {}) });

/** One HTTP request reads the connect, the handshake and the status together. */
const REPLIES = ["200", "500", "503", "expired", "timeout"] as const;
type Reply = (typeof REPLIES)[number];
const SERVICE_REPLIES: Signs<Reply> = { overload: "503", copy: "500", name: "timeout", certificate: "expired", unknown: "500" };
const repliesOf = (address: string): Signs<Reply> => ({
  link: "timeout",
  ...(isOfService(address) ? SERVICE_REPLIES : {}),
  ...(address === SERVICE.old ? { path: "timeout" } : {}),
});

const ECHOES = ["reply", "none"] as const;
type Echo = (typeof ECHOES)[number];
const echoesOf = (address: string): Signs<Echo> => ({ link: "none", ...(address === SERVICE.old ? { path: "none" } : {}) });

/** The dates of the certificate are not a reading: the probe tells the problem that the check of the chain found. */
const CERTIFICATE = { subject: "shop.test", issuer: "Example Issuing CA", names: ["*.shop.test"], validFrom: "2026-01-01T00:00:00.000Z", validTo: "2026-04-01T00:00:00.000Z", fingerprint256: "00", selfSigned: false, chain: 3, trust: "public" } as const;

/** This host starts no program: the run of the probe takes its place. */
export const NO_HOST: ToolHost = { platform: "linux", run: () => Promise.reject(new Error("The world has no programs.")) };

const available = () => Promise.resolve({ available: true } as const);

const pingText = (address: string, received: number): string =>
  [
    `PING ${address} (${address}) 56(84) bytes of data.`,
    ...Array.from({ length: received }, (_, index) => `64 bytes from ${address}: icmp_seq=${index + 1} ttl=64 time=2.0${index} ms`),
    "",
    `--- ${address} ping statistics ---`,
    `4 packets transmitted, ${received} received, ${received === 0 ? 100 : 0}% packet loss, time 3000ms`,
    "",
  ].join("\n");

const httpRaw = (reply: Reply, address: string, host: string, start: number): HttpRaw => {
  const at = (from: number, to: number) => ({ start: start + from, end: start + to });
  const tcp = { address, port: CAUSE_TARGET.port, family: isOldPath(address) ? (6 as const) : (4 as const) };
  if (reply === "timeout") return { scheme: "https", tcp: { ...tcp, ...at(0, 8), outcome: "timeout" } };
  const connected = { ...tcp, ...at(0, 2), outcome: "connected" as const };
  if (reply === "expired") return { scheme: "https", tcp: connected, tls: { ...at(2, 5), servername: host, outcome: "cert-error", code: "CERT_HAS_EXPIRED", certificate: { ...CERTIFICATE, problem: "expired" } } };
  return {
    scheme: "https",
    tcp: connected,
    tls: { ...at(2, 5), servername: host, outcome: "ok", protocol: "TLSv1.3", certificate: CERTIFICATE },
    http: { ...at(5, 8), head: start + 8, method: "GET", host, path: "/", outcome: "response", status: Number(reply), fields: {}, bytes: 0, truncated: false },
  };
};

const probesOf = ({ clock, sense }: CauseWorld): Partial<VisitProbes> => {
  const ping = pingProbe(NO_HOST);
  return {
    dns: {
      ...DNS_PROBE,
      available,
      run: async (input) => {
        const start = clock.now();
        const record = input.record ?? "A";
        const outcome = await sense(answersOf(input.name), ANSWERS);
        const found = HOSTS.find(({ host }) => host === input.name) ?? SERVICE;
        return { name: input.name, record, resolver: `${RESOLVER}:53`, start, end: clock.now(), outcome, addresses: outcome === "ok" ? [record === "AAAA" ? found.old : found.other] : [] };
      },
    },
    http: {
      ...HTTP_PROBE,
      available,
      run: async (input) => {
        const start = clock.now();
        return httpRaw(await sense(repliesOf(input.address), REPLIES), input.address, input.host ?? input.address, start);
      },
    },
    ping: {
      ...ping,
      available,
      run: async ({ address }) => {
        const start = clock.now();
        const reply = (await sense(echoesOf(address), ECHOES)) === "reply";
        return { platform: "linux", command: "ping", args: ["-c", "4", address], start, end: clock.now(), exitCode: reply ? 0 : 1, stdout: pingText(address, reply ? 4 : 0), stderr: "" };
      },
    },
  };
};

const VISIT: VisitInput = {
  target: { host: CAUSE_TARGET.host, port: CAUSE_TARGET.port },
  references: [{ host: REFERENCE.host, port: CAUSE_TARGET.port }],
  gateway: GATEWAY,
  resolver: { address: RESOLVER },
  grants: ["192.0.2.0/24", "2001:db8::/32"].map((cidr) => ({ kind: "range" as const, cidr, basis: "owned" as const })),
};

const INTERFACES = () => ({ eth0: [{ address: "192.0.2.10", cidr: "192.0.2.10/24", internal: false }] });

/** This function gives a world that shows the signs of \`as\` when its fault is \`cause\`: each probe of the add-on finds a wrong cause. */
const misreadWorld = (world: CauseWorld, { cause, as }: Misread): CauseWorld => {
  const sense: CauseSense = (signs, readings) => {
    const { [cause]: _, ...rest } = signs;
    return world.sense({ ...rest, ...(signs[as] === undefined ? {} : { [cause]: signs[as] }) } as typeof signs, readings);
  };
  return { ...world, sense };
};

/** This function makes the port of netdiag for a world. `misread` gives a world with the signs of a wrong cause. */
export const netdiagPort =
  (misread: Misread | null = null): CausePort =>
  (world) => {
    const probes = probesOf(misread === null ? world : misreadWorld(world, misread));
    return diagnosisPort({ clock: world.clock, holdMs: 5000, stopMs: 20_000, visitOf: () => ({ input: VISIT, options: { probes, interfaces: INTERFACES, wifi: false, mtu: "never" } }) });
  };

/** These are the options of the runner with netdiag. A visit of the service and the reference has 13 active probes. */
export const NETDIAG_OPTIONS: PortOptions = { ...CAUSE_OPTIONS, budget: { time: { value: 1000, unit: "ms" }, probes: 16, bytes: 1_000_000 } };

/**
 * netdiag does not repair these faults, thus their limits hold no gain. For a blip it finds a healthy network, and it gives no
 * action where a try at once is correct. For an overload and for an error of each copy it changes the copy: it reads each 5xx
 * status as one fault of one copy. A release of netdiag that tells them apart changes the reads, and then these limits.
 */
export const NETDIAG_OPEN: readonly CauseClass[] = ["blip", "overload", "unknown"];

/** These limits are `limitsOf` of the five reads with netdiag, each with 200 runs. */
export const NETDIAG_LIMITS: Readonly<Record<CauseClass, CauseLimit>> = {
  blip: { correct: 0, harm: 0.225 },
  overload: { correct: 0, harm: 1 },
  path: { correct: 0.37, harm: 0.36 },
  copy: { correct: 0.92, harm: 0.05 },
  link: { correct: 0.735, harm: 0.05 },
  resolver: { correct: 0.63, harm: 0.08 },
  name: { correct: 0.75, harm: 0.335 },
  certificate: { correct: 0.745, harm: 0.39 },
  unknown: { correct: 0, harm: 1 },
};
