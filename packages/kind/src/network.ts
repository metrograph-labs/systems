import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Network, NetworkLab, NetworkLabOptions, NetworkNode, NetworkService } from "@mark1russell7/harness";
import {
  FABRIC_STREAM_IMAGE,
  FRR_IMAGE,
  NETWORK_DAEMONS,
  NETWORK_DNS_SCRIPT,
  NETWORK_FILES,
  NETWORK_HTTPS_SCRIPT,
  buildRecordOf,
  hostAddresses,
  hostCommands,
  networkCertificate,
  networkFrrConf,
  networkProblems,
  networkSysctls,
  reachOver,
  serviceCommand,
  serviceProblems,
  shippedSource,
  substrateHere,
  wholeNetwork,
} from "@mark1russell7/harness";
import type { Cluster } from "./cluster.ts";
import { containerOn, pidOn } from "./pod-process.ts";
import { clusterRig } from "./topology-rig.ts";
import { READY_MS, labSpace, podOf } from "./topology-space.ts";
import type { TopologyRig } from "./topology.ts";
import { inNetns } from "./topology.ts";

/**
 * A network of the harness is a graph of hosts and routers (`Network`). This module opens it as pods of one node of a
 * cluster, and gives the same `NetworkLab` as containerlab. Thus `runNetworkCase` and `networkCaseProblems` hold the lab
 * against the law of the network with no change. A sibling of a lab is one more host of the graph (`withHost`).
 */

/** This name is the device of the pod network. A lab takes it down, thus each packet uses the links of the network. */
export const POD_DEVICE = "eth0";
/** This name is the Secret with the files of each host. It holds the key of the certificate. */
const HOST_FILES = "network-files";
/** This name is the ConfigMap with the configuration of each router. */
const ROUTER_FILES = "network-routers";
/** This folder has the configuration of a router before its start. FRRouting changes the owner of its own folder, and a volume is read-only. */
const ROUTER_FOLDER = "/opt/router";
/** This file in a router tells that its links are there. */
const LINKED = "/tmp/linked";
/** This program waits for the links of a router, then starts the program of its image. */
const ROUTER_START = `until [ -e ${LINKED} ]; do sleep 0.1; done; cp ${ROUTER_FOLDER}/* /etc/frr/ && exec /usr/lib/frr/docker-start`;
/** This time in ms is the longest time of a command that sets no limit. */
const COMMAND_MS = 60_000;
const POLL_MS = 500;

/** This function gives the problems of a network for a lab in a cluster, with the problems of the harness. */
export const kindNetworkProblems = (network: Network, services: Readonly<Record<string, NetworkService>> = {}): string[] => [
  ...networkProblems(network),
  ...serviceProblems(network, services),
  ...network.links.flatMap(({ name, ends }) =>
    ends.flatMap((end) => [
      ...(end.device === POD_DEVICE ? [`the link ${name} has the device ${POD_DEVICE} at ${end.node}, and the pod network has that device`] : []),
      ...(end.address === undefined ? [`the link ${name} has no address at ${end.node}, and a cluster chooses none`] : []),
    ]),
  ),
  ...network.nodes.filter((node) => node.name.endsWith("-")).map((node) => `the name ${node.name} ends with a hyphen, and no pod can have it`),
];

/**
 * This function gives the commands that join two nodes by a link, from the PID of each. The link is a veth pair between
 * the namespaces of the two pods, thus no packet of it goes through the node of the cluster. The commands set no address:
 * FRRouting sets the addresses of a router, and `hostCommands` sets the addresses of a host.
 */
export const networkLinkCommands = ({ ends: [near, far] }: Network["links"][number], pids: Readonly<Record<string, number>>): string[][] => [
  inNetns(pids[near.node]!, ["ip", "link", "add", near.device, "type", "veth", "peer", "name", far.device, "netns", String(pids[far.node]!)]),
  inNetns(pids[far.node]!, ["ip", "link", "set", far.device, "up"]),
  inNetns(pids[near.node]!, ["ip", "link", "set", near.device, "up"]),
];

/** These are the inputs of the objects of a network. The images are the names in the nodes of the cluster. */
export interface NetworkObjects {
  readonly namespace: string;
  readonly node: string;
  readonly network: Network;
  readonly services: Readonly<Record<string, NetworkService>>;
  /** This function gives the name of the image of a node in the cluster. */
  readonly imageOf: (node: NetworkNode) => string;
  /** The files of each host by their name: the programs, and the certificate with its key. */
  readonly files: Readonly<Record<string, string>>;
}

/** This function gives the image of a node of a network: its own image, FRRouting for a router, or Node.js for a host. */
export const networkImageOf = (node: NetworkNode): string => node.image ?? (node.kind === "router" ? FRR_IMAGE : FABRIC_STREAM_IMAGE);

/** This function gives the arguments of the container of a host, or undefined for an image that starts its own program. */
const hostArguments = (network: Network, node: NetworkNode, service: NetworkService | undefined): readonly string[] | undefined =>
  service !== undefined ? serviceCommand(network, node.name, service) : (node.command ?? (node.image === undefined ? ["sleep", "infinity"] : undefined));

/** This function gives the objects of a network: the files, and one pod for each node. A host asks the resolver of the network and no other one. */
export const networkObjects = ({ namespace, node, network, services, imageOf, files }: NetworkObjects): unknown[] => {
  const routers = network.nodes.filter((each) => each.kind === "router");
  const resolver = Object.entries(services).find(([, service]) => service === "dns")?.[0];
  const dns = resolver === undefined ? {} : { dnsPolicy: "None", dnsConfig: { nameservers: [hostAddresses(network)[resolver]!], options: [{ name: "timeout", value: "2" }, { name: "attempts", value: "2" }] } };
  return [
    { apiVersion: "v1", kind: "Secret", metadata: { name: HOST_FILES, namespace }, stringData: files },
    {
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: { name: ROUTER_FILES, namespace },
      data: { daemons: NETWORK_DAEMONS, ...Object.fromEntries(routers.map((each) => [`${each.name}.conf`, networkFrrConf(network, each.name)])) },
    },
    ...network.nodes.map((each) => {
      const args = each.kind === "router" ? ["sh", "-c", ROUTER_START] : hostArguments(network, each, services[each.name]);
      const [name, mountPath] = each.kind === "router" ? [ROUTER_FILES, ROUTER_FOLDER] : [HOST_FILES, NETWORK_FILES];
      const items = [
        { key: "daemons", path: "daemons" },
        { key: `${each.name}.conf`, path: "frr.conf" },
      ];
      return podOf(
        namespace,
        node,
        each.name,
        {
          image: imageOf(each),
          ...(args === undefined ? {} : { args: [...args] }),
          // zebra writes the routes of its own namespace
          ...(each.kind === "router" ? { securityContext: { privileged: true } } : {}),
          volumeMounts: [{ name, mountPath, readOnly: true }],
        },
        [each.kind === "router" ? { name, configMap: { name, items } } : { name, secret: { secretName: name } }],
        each.kind === "router" ? {} : dns,
      );
    }),
  ];
};

/** This function makes the files of each host. The key and the certificate are only in a folder of the runner until they are read. */
const hostFiles = async (network: Network, services: Readonly<Record<string, NetworkService>>): Promise<Record<string, string>> => {
  const programs = { "https.mjs": NETWORK_HTTPS_SCRIPT, "dns.mjs": NETWORK_DNS_SCRIPT };
  if (!Object.values(services).includes("https")) return programs;
  const dir = await mkdtemp(join(tmpdir(), "net-"));
  try {
    await networkCertificate(dir, network);
    return { ...programs, "key.pem": await readFile(join(dir, "key.pem"), "utf8"), "ca.pem": await readFile(join(dir, "ca.pem"), "utf8") };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/** This function opens a network over a rig (`openKindNetwork`). */
export const openRigNetwork = async (rig: TopologyRig, { network, services = {}, code }: NetworkLabOptions, filesOf: typeof hostFiles = hostFiles): Promise<NetworkLab> => {
  const space = labSpace(rig, "network");
  const close = async (): Promise<void> => {
    await space.remove();
    await rig.close();
  };
  try {
    const problems = kindNetworkProblems(network, services);
    if (problems.length > 0) throw new RangeError(`openKindNetwork: ${problems.join(". ")}.`);
    const harness = await rig.images.harness();
    const build = buildRecordOf(shippedSource("harness"));
    const images = new Map<string, string>();
    for (const image of new Set(network.nodes.map(networkImageOf))) images.set(image, await rig.load(image));
    const files = await filesOf(network, services);
    await space.open();
    await rig.apply(networkObjects({ namespace: space.namespace, node: rig.node, network, services, imageOf: (node) => images.get(networkImageOf(node))!, files }));
    const names = network.nodes.map((node) => node.name);
    await space.ready(...names);
    const pids: Record<string, number> = {};
    for (const name of names) pids[name] = await pidOn(rig.onNode, await containerOn(rig.onNode, { namespace: space.namespace, pod: name, container: name }));
    const tool: NetworkLab["tool"] = (node, argv) => rig.inject(inNetns(pids[node]!, argv));

    for (const name of names) await tool(name, ["ip", "link", "set", POD_DEVICE, "down"]);
    for (const link of network.links) for (const argv of networkLinkCommands(link, pids)) await rig.inject(argv);
    const routers = network.nodes.filter((node) => node.kind === "router").map((node) => node.name);
    const sysctls = Object.entries(networkSysctls(network)).map(([key, value]) => `${key}=${value}`);
    for (const name of routers) {
      await tool(name, ["sysctl", "-q", "-w", ...sysctls]);
      await space.kubectl(["exec", name, "-c", name, "--", "touch", LINKED]);
    }
    for (const node of network.nodes) if (node.kind === "host") for (const argv of hostCommands(network, node.name)) await tool(node.name, argv);

    const started = performance.now();
    for (const name of Object.keys(services)) {
      for (;;) {
        const log = await space.kubectl(["logs", name, "-c", name]);
        if (log.includes('"ev":"ready"')) break;
        if (performance.now() - started > READY_MS) throw new Error(`the program of ${name} does not listen: ${log}`);
        await sleep(POLL_MS);
      }
    }
    const reach = reachOver(network, tool);
    await wholeNetwork({ network, reach });
    const routes: Record<string, readonly string[]> = {};
    for (const name of routers) routes[name] = (await tool(name, ["ip", "route"])).trim().split("\n");
    return {
      network,
      code,
      image: { tag: harness, ...(build === undefined ? {} : { build }) },
      containerlab: await rig.versions(),
      substrate: substrateHere("E2"),
      routes,
      run: async (node, argv, limitMs = COMMAND_MS) => ({ argv, ...(await rig.output(["-n", space.namespace, "exec", node, "-c", node, "--", ...argv], limitMs)) }),
      tool,
      reach,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
};

/**
 * This function opens a network of the harness as pods on the last node of a cluster, and gives the same `NetworkLab` as
 * `openNetworkLab`. It rejects with a `RangeError` for a network with problems (`kindNetworkProblems`). It rejects with an error
 * when the lab does not have the reach of the law with no fault.
 *
 * - Each router is a pod of FRRouting with the configuration of `networkFrrConf`, and each host is a pod of its image.
 * - Each link is a veth pair between two pods, with the devices of the network. The device of the pod network is down.
 * - The injector of the harness applies each fault and reads each counter in the network namespace of a pod.
 */
export const openKindNetwork = async (cluster: Cluster, options: NetworkLabOptions): Promise<NetworkLab> => openRigNetwork(await clusterRig(cluster), options);
