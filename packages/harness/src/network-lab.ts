import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { valueIn } from "@mark1russell7/quantity";
import { FABRIC_STREAM_IMAGE, type FabricImage } from "./fabric-tier.ts";
import { containerlabVersion, host } from "./fabric.ts";
import { buildRecordOf, harnessImage, shippedSource } from "./image.ts";
import { lanReachProblems } from "./lan.ts";
import {
  NETWORK_DAEMONS,
  addressOf,
  endAt,
  hostCommands,
  idleFault,
  linkCounters,
  linkFaultCommands,
  linkFaultNodes,
  linkFaultProblems,
  networkFrrConf,
  networkProblems,
  networkReach,
  networkTopology,
  type LinkCounters,
  type LinkFault,
  type Network,
  type NetworkControl,
  type NetworkReach,
} from "./network.ts";
import { DIRTY, commitProblems, imagePinProblems, type RecordCode } from "./pins.ts";
import { substrateHere, type Substrate } from "./substrate.ts";

/**
 * A network lab opens a network of `network.ts` on layer E3: a container for each node, under containerlab, with routers
 * of FRRouting. A case applies one fault, starts one command in one host, and records what the command gave. Thus a tool
 * that finds the cause of a network fault has a lab where the cause is known.
 *
 * - Each node has a second container in the same network namespace, from the image of the harness. It sets the addresses,
 *   applies the faults and reads the counters. Thus a host can have an image with no such tools.
 * - A host can serve HTTPS or DNS. The certificate comes from `openssl` of the runner, one time for each lab.
 * - A record holds the counters of the faulted device before and after the command. A fault that did not act on the
 *   packets of the command gives no read.
 *
 * The lab needs Docker, containerlab, sudo and openssl on a Linux host. Thus it operates only in CI, in `fabric.yml`.
 */

/** The programs that a host of a lab can start. */
export type NetworkService = "https" | "dns";

/** The programs of `DIAGNOSIS_NETWORK`: a target and a reference on HTTPS, and a resolver on DNS. */
export const DIAGNOSIS_SERVICES: Readonly<Record<string, NetworkService>> = { target: "https", reference: "https", resolver: "dns" };

/** The domain of the names that the resolver answers, for example `target.test`. RFC 6761 keeps it for tests. */
export const NETWORK_DOMAIN = "test";

/** The folder of the files of a lab in each host: the programs, the certificate and its key. */
export const NETWORK_FILES = "/opt/network";
/** The certificate of the lab in each host. A client trusts it with `NODE_EXTRA_CA_CERTS`, or with `--cacert`. */
export const NETWORK_CA: string = `${NETWORK_FILES}/ca.pem`;

/**
 * The program of a host on HTTPS answers each request with its name. The path `/bytes/N` gives N bytes, thus a response has
 * packets of the full length. Its arguments are its name, its port and its folder.
 */
export const NETWORK_HTTPS_SCRIPT: string = String.raw`import { readFileSync } from "node:fs";
import { createServer } from "node:https";
const [name, port, dir] = process.argv.slice(2);
const server = createServer({ key: readFileSync(dir + "/key.pem"), cert: readFileSync(dir + "/ca.pem") }, (request, response) => {
  response.setHeader("content-type", "text/plain");
  const bytes = /^\/bytes\/(\d{1,7})$/.exec(request.url)?.[1];
  response.end(bytes === undefined ? name + " " + request.method + " " + request.url + "\n" : "x".repeat(Number(bytes)));
});
server.listen(Number(port), "0.0.0.0", () => process.stdout.write(JSON.stringify({ ev: "ready", port: server.address().port }) + "\n"));
`;

/**
 * The program of a resolver answers a question for the A record of a name of its table with one address. It answers
 * NXDOMAIN for each other name. Its arguments are its port and the table as JSON.
 */
export const NETWORK_DNS_SCRIPT: string = String.raw`import { createSocket } from "node:dgram";
const [port, table] = process.argv.slice(2);
const names = new Map(Object.entries(JSON.parse(table)));
const socket = createSocket("udp4");
socket.on("message", (query, peer) => {
  if (query.length < 17) return;
  const labels = [];
  let at = 12;
  while (at < query.length && query[at] !== 0) {
    labels.push(query.toString("latin1", at + 1, at + 1 + query[at]));
    at += query[at] + 1;
  }
  const end = at + 5;
  if (end > query.length) return;
  const address = names.get(labels.join(".").toLowerCase());
  const plain = query.readUInt16BE(at + 1) === 1 && address !== undefined;
  const head = Buffer.alloc(12);
  query.copy(head, 0, 0, 2);
  head.writeUInt16BE(0x8480 | (query.readUInt16BE(2) & 0x0100) | (address === undefined ? 3 : 0), 2);
  head.writeUInt16BE(1, 4);
  head.writeUInt16BE(plain ? 1 : 0, 6);
  const answer = plain ? Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 0, 0, 4, ...address.split(".").map(Number)]) : Buffer.alloc(0);
  socket.send(Buffer.concat([head, query.subarray(12, end), answer]), peer.port, peer.address);
});
socket.bind(Number(port), "0.0.0.0", () => process.stdout.write(JSON.stringify({ ev: "ready", port: socket.address().port }) + "\n"));
`;

/**
 * This client asks each URL for a response, and prints one line for each one. The line tells if it came, its time in ms and
 * the code of its error. It asks again after an error until the time `PATIENCE_MS`, thus a client with a patience of 0 asks one time.
 */
const ASK = `const patience = Number(process.env.PATIENCE_MS);
const once = (url) => fetch(url, { signal: AbortSignal.timeout(20000) }).then(async (r) => ({ ok: (await r.text()).length > 0 }), (e) => ({ ok: false, error: e.cause?.code ?? e.name }));
const ask = async (url) => {
  const start = performance.now();
  for (let asks = 1; ; asks++) {
    const answer = await once(url);
    const ms = Math.round(performance.now() - start);
    if (answer.ok || ms >= patience) return { ...answer, ms, asks };
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};
process.stdout.write(JSON.stringify(await Promise.all(process.argv.slice(1).map(ask))));`;

/** The answer to one URL of the client of `networkAskArgv`. */
export interface NetworkAnswer {
  readonly ok: boolean;
  /** The time in ms from the first request to the end of the last one. */
  readonly ms: number;
  /** The code of the last error. */
  readonly error?: string;
  /** The count of the requests. */
  readonly asks: number;
}

/**
 * This function gives the command of a client in a host with Node.js. It asks each URL at the same time, and it prints a list of
 * `NetworkAnswer` as JSON. It trusts the certificate of the lab. It asks again after an error until the patience in ms ends.
 */
export const networkAskArgv = (patienceMs: number, ...urls: readonly string[]): string[] => ["env", `NODE_EXTRA_CA_CERTS=${NETWORK_CA}`, `PATIENCE_MS=${patienceMs}`, "node", "--input-type=module", "-e", ASK, ...urls];

/** This function gives the address of each host of a network by the name of the host. It is the address on its first link. */
export const hostAddresses = (network: Network): Readonly<Record<string, string>> =>
  Object.fromEntries(
    network.nodes.flatMap((node) => {
      const link = node.kind === "host" ? network.links.find((each) => endAt(each, node.name) !== undefined) : undefined;
      return link === undefined ? [] : [[node.name, addressOf(endAt(link, node.name)!)]];
    }),
  );

/** This function gives the table of a resolver: the address of each host of a network by its name in `NETWORK_DOMAIN`. */
export const networkNames = (network: Network): Readonly<Record<string, string>> =>
  Object.fromEntries(Object.entries(hostAddresses(network)).map(([name, address]) => [`${name}.${NETWORK_DOMAIN}`, address]));

/** This function gives the command of a host that serves, with each argument as the program reads it. The command needs the files of the lab at `NETWORK_FILES`. */
export const serviceCommand = (network: Network, name: string, service: NetworkService): string[] =>
  service === "https" ? ["node", `${NETWORK_FILES}/https.mjs`, name, "443", NETWORK_FILES] : ["node", `${NETWORK_FILES}/dns.mjs`, "53", JSON.stringify(networkNames(network))];

/**
 * This function gives a network with the program of each host that serves, and with a host that only waits for the others.
 * The commands are for containerlab, which divides one line into arguments. Thus the table of a resolver has quotes.
 */
export const withServices = (network: Network, services: Readonly<Record<string, NetworkService>>): Network => ({
  ...network,
  nodes: network.nodes.map((node) => {
    if (node.kind === "router" || node.image !== undefined || node.command !== undefined) return node;
    const service = services[node.name];
    if (service === undefined) return { ...node, command: ["sleep", "infinity"] };
    return { ...node, command: serviceCommand(network, node.name, service).map((word) => (word.startsWith("{") ? `'${word}'` : word)) };
  }),
});

/** This function gives each problem of the programs of a lab. */
export const serviceProblems = (network: Network, services: Readonly<Record<string, NetworkService>>): string[] =>
  Object.entries(services).flatMap(([name, service]) => {
    const node = network.nodes.find((each) => each.name === name);
    if (node?.kind !== "host") return [`the network has no host ${name} for ${service}`];
    return node.image === undefined && node.command === undefined ? [] : [`the host ${name} has its own program, thus it does not start ${service}`];
  });

/**
 * This function gives the count of the echo requests to one address. A reach is false when no echo comes back. Thus a
 * link with loss gets sufficient requests that a whole loss has a chance of 1 in 1,000,000 or less, with 100 at most.
 */
export const echoCount = (fault: LinkFault | NetworkControl): number => (fault.kind === "loss" && fault.percent < 100 ? Math.min(100, Math.max(2, Math.ceil(Math.log(1e-6) / Math.log(fault.percent / 100)))) : 2);

/** This script sends echo requests to each address at the same time, and it prints each address that answers. */
const ECHO = 'n=$1; w=$2; shift 2; for to in "$@"; do (if ping -c "$n" -i 0.2 -W "$w" "$to" >/dev/null 2>&1; then echo "$to"; fi) & done; wait';

/** The format of the record of a case of a network lab. */
export const NETWORK_CASE_FORMAT = "harness-network-case/1";

const READY_MS = 90_000;
const POLL_MS = 500;
/** This time in ms is the longest time of a command that sets no limit. */
const COMMAND_MS = 60_000;
/** This time in ms is the margin after the hold timer of BGP, for the withdraw and for the write into the kernel. */
const MOVE_MARGIN_MS = 2_000;

/** The options of a network lab. */
export interface NetworkLabOptions {
  readonly network: Network;
  /** The program of each host that serves. The default is none. */
  readonly services?: Readonly<Record<string, NetworkService>>;
  /** The commit of the code that operates, for the record. */
  readonly code: RecordCode;
}

/** The output of a command in a node. */
export interface NetworkOutput {
  readonly argv: readonly string[];
  readonly stdout: string;
  readonly stderr: string;
  /** The exit code. */
  readonly code: number;
}

/** An open network lab. */
export interface NetworkLab {
  readonly network: Network;
  readonly code: RecordCode;
  readonly image: FabricImage;
  /** The version of containerlab, or the version of the tool that opened the nodes in its place. */
  readonly containerlab: string;
  readonly substrate: Substrate;
  /** The routes of each router when the lab was whole, as lines of `ip route`. */
  readonly routes: Readonly<Record<string, readonly string[]>>;
  /** This method starts a command in the container of a node. It gives the output also for an exit code that is not 0. */
  run(node: string, argv: readonly string[], limitMs?: number): Promise<NetworkOutput>;
  /** This method starts a command with the tools of the harness in the network namespace of a node. */
  tool(node: string, argv: readonly string[]): Promise<string>;
  /** This method measures the reach of each host with ICMP echo. The fault gives the count of the requests. */
  reach(fault?: LinkFault | NetworkControl): Promise<NetworkReach>;
  /** This method destroys the nodes. */
  close(): Promise<void>;
}

/** A case of a network lab: one fault or the control, and one command in one host. */
export interface NetworkCase {
  readonly fault: LinkFault | NetworkControl;
  readonly command: {
    readonly node: string;
    readonly argv: readonly string[];
    /** The longest time of the command in ms. The case rejects after it. The default is 60,000. */
    readonly limitMs?: number;
  };
}

/** An instant of a case on the monotonic clock of the host (CLOCK_MONOTONIC), in ns as a text. */
export interface CaseStamps {
  /** The instant before the first command of the fault, and the instant after the last one. */
  readonly on: readonly [string, string];
  /** The instant before the command of the case, and the instant after its end. */
  readonly command: readonly [string, string];
  /** The instant before the first command that cleared the fault, and the instant after the last one. */
  readonly off: readonly [string, string];
}

/** The record of one case of a network lab. */
export interface NetworkCaseRecord {
  readonly format: typeof NETWORK_CASE_FORMAT;
  /** The start of the case, in ISO 8601. */
  readonly at: string;
  readonly code: RecordCode;
  readonly substrate: Substrate;
  readonly image: FabricImage;
  readonly containerlab: string;
  readonly network: Network;
  readonly routes: Readonly<Record<string, readonly string[]>>;
  readonly fault: LinkFault | NetworkControl;
  readonly stamps: CaseStamps;
  readonly command: NetworkOutput & { readonly node: string };
  /** The counters of the faulted device before the fault, and after the command with the fault still there. The control has none. */
  readonly counters: { readonly before: LinkCounters; readonly after: LinkCounters } | null;
  /** The reason that the fault did not act on the command, or null. A case with a reason gives no read. */
  readonly idle: string | null;
  /** The reach that the law gives under the fault, and the reach that the lab had. */
  readonly expected: NetworkReach;
  readonly measured: NetworkReach;
  /** The time in ms from the clear until the lab had the reach of the network with no fault again. The control gives 0. */
  readonly restoredMs: number;
}

const now = (): string => String(process.hrtime.bigint());

/** This function starts a program on the host, and gives its output also for an exit code that is not 0. It rejects at the limit. */
const outputOf = (program: string, args: readonly string[], limitMs: number): Promise<Omit<NetworkOutput, "argv">> =>
  new Promise((resolve, reject) => {
    execFile(program, [...args], { maxBuffer: 16 * 1024 * 1024, timeout: limitMs, killSignal: "SIGKILL" }, (error, stdout, stderr) => {
      if (error === null) resolve({ stdout, stderr, code: 0 });
      else if (typeof error.code === "number") resolve({ stdout, stderr, code: error.code });
      else reject(new Error(`${program} did not end in ${limitMs} ms or did not start: ${error.message}`));
    });
  });

/** This function waits until the lab has the reach of its network with no fault, and gives the time in ms. It rejects after 90 s. */
export const wholeNetwork = async (lab: Pick<NetworkLab, "network" | "reach">): Promise<number> => {
  const expected = networkReach(lab.network);
  const start = performance.now();
  for (;;) {
    const problems = lanReachProblems(expected, await lab.reach());
    const ms = Math.round(performance.now() - start);
    if (problems.length === 0) return ms;
    if (ms > READY_MS) throw new Error(`the network does not have its reach after ${ms} ms: ${problems.join(", ")}`);
    await sleep(POLL_MS);
  }
};

/** This function waits until each program of a lab says that it listens. */
const listening = async (containers: readonly string[]): Promise<void> => {
  const start = performance.now();
  for (const container of containers) {
    while (!(await host("docker", ["logs", container])).includes('"ev":"ready"')) {
      if (performance.now() - start > READY_MS) throw new Error(`the program of ${container} does not listen: ${await host("docker", ["logs", container])}`);
      await sleep(POLL_MS);
    }
  }
};

/** This function gives the measure of the reach of each host with ICMP echo, from the tools of each node (`NetworkLab.reach`). */
export const reachOver = (network: Network, tool: NetworkLab["tool"]): NetworkLab["reach"] => {
  const hosts = network.nodes.filter((node) => node.kind === "host");
  const addresses = hostAddresses(network);
  return async (fault = { kind: "none" }) => {
    const wait = fault.kind === "delay" ? 1 + Math.ceil((2 * (fault.ms + fault.jitterMs)) / 1000) : 1;
    const rows = await Promise.all(
      hosts.map(async (from): Promise<[string, string[]]> => {
        const others = hosts.filter((to) => to.name !== from.name);
        const argv = ["sh", "-c", ECHO, "sh", String(echoCount(fault)), String(wait), ...others.map((to) => addresses[to.name]!)];
        const answers = new Set((await tool(from.name, argv)).split("\n"));
        return [from.name, others.filter((to) => answers.has(addresses[to.name]!)).map((to) => to.name)];
      }),
    );
    return Object.fromEntries(rows);
  };
};

/** This function makes the key (`key.pem`) and the certificate (`ca.pem`) of a lab in a folder, for the names and the addresses of its hosts. It needs `openssl`. */
export const networkCertificate = async (dir: string, network: Network): Promise<void> => {
  const names = Object.entries(networkNames(network)).flatMap(([name, address]) => [`DNS:${name}`, `IP:${address}`]);
  const args = ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", `/CN=lab.${NETWORK_DOMAIN}`];
  await host("openssl", [...args, "-addext", `subjectAltName=${names.join(",")}`, "-keyout", join(dir, "key.pem"), "-out", join(dir, "ca.pem")]);
};

/**
 * This function opens a network as a lab. It throws a `RangeError` for a network with problems. The promise rejects when
 * the lab does not have the reach of the law with no fault.
 */
export const openNetworkLab = async (options: NetworkLabOptions): Promise<NetworkLab> => {
  const { network, services = {}, code } = options;
  const problems = [...networkProblems(network), ...serviceProblems(network, services)];
  if (problems.length > 0) throw new RangeError(`openNetworkLab: ${problems.join(". ")}.`);
  const image = await harnessImage();
  const build = buildRecordOf(shippedSource("harness"));
  const name = `net-${randomBytes(4).toString("hex")}`;
  const dir = await mkdtemp(join(tmpdir(), "net-"));
  const file = join(dir, "lab.clab.yml");
  const container = (node: string): string => `clab-${name}-${node}`;
  const tools = (node: string): string => `${container(node)}-tools`;
  const close = async (): Promise<void> => {
    await host("docker", ["rm", "-f", ...network.nodes.map((node) => tools(node.name))]).catch(() => undefined);
    await host("sudo", ["containerlab", "destroy", "-t", file, "--cleanup"]).catch(() => undefined);
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  };
  const tool = (node: string, argv: readonly string[]): Promise<string> => host("docker", ["exec", tools(node), ...argv]);
  const hosts = network.nodes.filter((node) => node.kind === "host");
  const reach = reachOver(network, tool);
  try {
    await mkdir(join(dir, "files"));
    await writeFile(join(dir, "daemons"), NETWORK_DAEMONS);
    for (const node of network.nodes) if (node.kind === "router") await writeFile(join(dir, `${node.name}.conf`), networkFrrConf(network, node.name));
    await writeFile(join(dir, "files", "https.mjs"), NETWORK_HTTPS_SCRIPT);
    await writeFile(join(dir, "files", "dns.mjs"), NETWORK_DNS_SCRIPT);
    if (Object.values(services).includes("https")) await networkCertificate(join(dir, "files"), network);
    await writeFile(file, networkTopology(name, withServices(network, services), { dir, host: { image: FABRIC_STREAM_IMAGE } }));
    await host("sudo", ["containerlab", "deploy", "-t", file]);
    await Promise.all(
      network.nodes.map((node) =>
        host("docker", ["run", "-d", "--init", "--name", tools(node.name), "--network", `container:${container(node.name)}`, "--cap-add", "NET_ADMIN", "--cap-add", "NET_RAW", image, "sleep", "infinity"]),
      ),
    );
    for (const node of hosts) for (const argv of hostCommands(network, node.name)) await tool(node.name, argv);
    const resolver = Object.entries(services).find(([, service]) => service === "dns")?.[0];
    if (resolver !== undefined)
      for (const node of hosts) await host("docker", ["exec", "-u", "0", container(node.name), "sh", "-c", 'printf "nameserver %s\\noptions timeout:2 attempts:2\\n" "$1" > /etc/resolv.conf', "sh", hostAddresses(network)[resolver]!]);
    await listening(Object.keys(services).map(container));
    await wholeNetwork({ network, reach });
    const routes: Record<string, readonly string[]> = {};
    for (const node of network.nodes) if (node.kind === "router") routes[node.name] = (await tool(node.name, ["ip", "route"])).trim().split("\n");
    return {
      network,
      code,
      image: { tag: image, ...(build === undefined ? {} : { build }) },
      containerlab: await containerlabVersion(),
      substrate: substrateHere("E3"),
      routes,
      run: async (node, argv, limitMs = COMMAND_MS) => ({ argv, ...(await outputOf("docker", ["exec", container(node), ...argv], limitMs)) }),
      tool,
      reach,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
};

const countersOf = async (lab: NetworkLab, fault: LinkFault): Promise<LinkCounters> => {
  const { device } = endAt(lab.network.links.find((link) => link.name === fault.link)!, fault.at)!;
  const read = (...argv: string[]): Promise<string> => lab.tool(fault.at, argv);
  return linkCounters({
    link: await read("ip", "-s", "-j", "link", "show", "dev", device),
    qdisc: await read("tc", "-s", "-j", "qdisc", "show", "dev", device),
    rules: await read("iptables-save", "-c", "-t", "filter"),
    snmp: await read("cat", "/proc/net/snmp"),
  });
};

/**
 * This function applies one fault, or the control, starts the command of the case, and gives the record. The counters are
 * from before the measure of the reach, thus only the packets of the command make a fault act. With BGP, the reach is from
 * after the longest hold time, thus it is the reach after the move of the routes. The function clears the fault, and it
 * waits for the reach of the whole network. Thus the next case starts from a whole network.
 */
export const runNetworkCase = async (lab: NetworkLab, { fault, command }: NetworkCase): Promise<NetworkCaseRecord> => {
  const { network, code, substrate, image, containerlab, routes } = lab;
  const problems = [...linkFaultProblems(network, fault), ...(network.nodes.some((node) => node.name === command.node && node.kind === "host") ? [] : [`the network has no host ${command.node}`])];
  if (problems.length > 0) throw new RangeError(`runNetworkCase: ${problems.join(". ")}.`);
  const at = new Date().toISOString();
  const before = fault.kind === "none" ? null : await countersOf(lab, fault);
  const apply = async (state: "on" | "off"): Promise<[string, string]> => {
    const start = now();
    if (fault.kind !== "none") for (const node of linkFaultNodes(network, fault)) for (const argv of linkFaultCommands(network, { ...fault, at: node }, state)) await lab.tool(node, argv);
    return [start, now()];
  };
  const faulted = async () => {
    const start = now();
    const output = await lab.run(command.node, command.argv, command.limitMs);
    const end = now();
    const after = fault.kind === "none" ? null : await countersOf(lab, fault);
    if (fault.kind !== "none" && network.routing.protocol === "bgp") await sleep(valueIn(network.routing.fabric.hold, "ms") + MOVE_MARGIN_MS);
    return { output, stamps: [start, end] as const, after, measured: await lab.reach(fault) };
  };
  const on = await apply("on");
  let result: Awaited<ReturnType<typeof faulted>>;
  let off: [string, string];
  try {
    result = await faulted();
  } finally {
    off = await apply("off");
  }
  const { output, after, measured } = result;
  return {
    format: NETWORK_CASE_FORMAT,
    at,
    code,
    substrate,
    image,
    containerlab,
    network,
    routes,
    fault,
    stamps: { on, command: result.stamps, off },
    command: { node: command.node, ...output },
    counters: before === null || after === null ? null : { before, after },
    idle: before === null || after === null ? null : idleFault(network, fault, before, after),
    expected: networkReach(network, fault, { moved: true }),
    measured,
    restoredMs: fault.kind === "none" ? 0 : await wholeNetwork(lab),
  };
};

/**
 * This function gives each problem of a record of a case. A problem is an absent pin, or a fault that did not act on the
 * command. It is also a pair of hosts where the lab and the law differ. A record with a problem gives no read of the command.
 */
export const networkCaseProblems = (record: Pick<NetworkCaseRecord, "code" | "image" | "idle" | "expected" | "measured">): string[] => [
  ...commitProblems(record.code.commit),
  ...(record.code.dirty ? [DIRTY] : []),
  ...imagePinProblems("the image of the harness", record.image.tag, record.image.build),
  ...(record.idle === null ? [] : [`no read: ${record.idle}`]),
  ...lanReachProblems(record.expected, record.measured),
];
