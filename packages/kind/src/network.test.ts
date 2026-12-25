import type { LinkFault, Network, NetworkControl } from "@mark1russell7/harness";
import { DIAGNOSIS_NETWORK, DIAGNOSIS_SERVICES, NETWORK_DOMAIN, FABRIC_TIER_TIMERS, hostAddresses, networkCaseProblems, networkOfTopology, networkReach, runNetworkCase, withHost } from "@mark1russell7/harness";
import { describe, expect, it } from "vitest";
import { kindNetworkProblems, networkLinkCommands, networkObjects, openRigNetwork } from "./network.ts";
import { execOutputOf, outputIn } from "./topology-rig.ts";
import type { TopologyRig } from "./topology.ts";

const CODE = { commit: "a".repeat(40), dirty: false };
const FILES = async (): Promise<Record<string, string>> => ({ "ca.pem": "certificate", "key.pem": "key" });

/**
 * This function gives a rig with a false cluster that holds the state of a network: the links, the devices that are up, the gate of
 * each router and the fault of \`tc\`. Its hosts answer an echo by the law of the network, but only when each step of the open came.
 */
const fakeRig = (network: Network, over: { readonly deaf?: string; readonly deny?: string } = {}) => {
  const log: string[] = [];
  const objects: any[] = [];
  const names = network.nodes.map((node) => node.name);
  const up = new Set<string>();
  const ready = new Set<string>();
  const addresses = hostAddresses(network);
  let links = 0;
  let closed = 0;
  let dropped = 0;
  let fault: LinkFault | NetworkControl = { kind: "none" };
  const isWhole = (): boolean =>
    links === network.links.length &&
    network.links.every((link) => link.ends.every((end) => up.has(`${end.node}:${end.device}`))) &&
    network.nodes.every((node) => ready.has(node.name) || node.kind === "host");
  const inside = (node: string, argv: readonly string[]): string => {
    const line = argv.join(" ");
    log.push(`${node}: ${line.slice(0, 160)}`);
    if (line.startsWith("ip link add")) links += 1;
    if (line.startsWith("ip link set") && line.endsWith(" up")) up.add(`${node}:${argv[3]}`);
    if (line.startsWith("tc qdisc replace")) {
      const link = network.links.find((each) => each.ends.some((end) => end.node === node && end.device === argv[4]))!;
      fault = { kind: "blackhole", link: link.name, at: node };
    }
    if (line.startsWith("tc qdisc del")) fault = { kind: "none" };
    if (line.startsWith("ip -s -j")) return JSON.stringify([{ flags: ["UP"], mtu: 1500, stats64: { tx: { packets: 1 } } }]);
    if (line.startsWith("tc -s -j")) return JSON.stringify(fault.kind === "none" ? [] : [{ kind: "netem", packets: dropped, drops: dropped }]);
    if (line === "cat /proc/net/snmp") return "Ip: Forwarding FragFails\nIp: 1 0\n";
    if (line === "ip route") return `198.18.0.0/16 of ${node}\n`;
    if (argv[0] !== "sh") return "";
    // the echo of the reach: each address that answers
    const answers = isWhole() ? (networkReach(network, fault)[node] ?? []) : [];
    return answers.filter((to) => argv.includes(addresses[to]!)).map((to) => addresses[to]).join("\n");
  };
  const rig: TopologyRig = {
    node: "worker",
    images: { client: undefined as never, target: undefined as never, router: undefined as never, proxy: undefined as never, harness: async () => "mark1russell7/harness:1" },
    load: async (image) => {
      log.push(`load ${image.split("@")[0]}`);
      return `local/${image.split(/[:@]/)[0]}`;
    },
    imageId: async (image) => `sha256:${image}`,
    versions: async () => "docker with kind and Kubernetes v1",
    async apply(more) {
      objects.push(...more);
      log.push(`apply ${more.length}`);
    },
    async kubectl(args) {
      const line = args.join(" ");
      if (over.deny !== undefined && line.includes(over.deny)) throw new Error("denied");
      log.push(line.replace(/-n \S+ /, "").replace(/network-[0-9a-f]{8}/, "network-X"));
      if (line.includes(" touch ")) ready.add(args[3]!);
      return line.includes(" logs ") ? '{"ev":"ready","port":443}' : "";
    },
    async output(args, limitMs) {
      if (fault.kind !== "none") dropped += 3;
      log.push(`output ${args.slice(2).join(" ")} in ${limitMs}`);
      return { stdout: "7", stderr: "", code: 3 };
    },
    follow: () => {
      throw new Error("no stream");
    },
    async onNode(argv) {
      const line = argv.join(" ");
      if (line.startsWith("crictl ps")) return `id-${/pod\.name=(\S+)/.exec(line)![1]!}`;
      return JSON.stringify({ info: { pid: 100 + names.indexOf(argv[2]!.slice(3)) } });
    },
    async inject(argv) {
      const node = names[Number(argv[2]) - 100]!;
      if (node === over.deaf && argv[5] === "ip") throw new Error(`no ip in ${node}`);
      return inside(node, argv.slice(5));
    },
    prober: () => Promise.reject(new Error("no prober")),
    sidecar: () => Promise.reject(new Error("no sidecar")),
    async close() {
      closed += 1;
    },
  };
  return { rig, log, objects, closedTimes: () => closed };
};

describe("the objects of a network in a cluster", () => {
  it("refuses the device of the pod network, a link with no address, and a name that no pod can have", () => {
    expect(kindNetworkProblems(DIAGNOSIS_NETWORK, DIAGNOSIS_SERVICES)).toEqual([]);
    const [first, ...rest] = DIAGNOSIS_NETWORK.links;
    const [a, b] = first!.ends;
    const wrong: Network = { ...DIAGNOSIS_NETWORK, links: [{ ...first!, ends: [{ ...a, device: "eth0" }, b] }, ...rest] };
    expect(kindNetworkProblems(wrong)).toEqual(["the link access has the device eth0 at client, and the pod network has that device"]);
    const bare: Network = { ...DIAGNOSIS_NETWORK, links: [{ ...first!, ends: [{ node: a.node, device: a.device }, { node: b.node, device: b.device }] }, ...rest] };
    expect(kindNetworkProblems(bare).filter((problem) => problem.includes("a cluster chooses none"))).toHaveLength(2);
    const named = JSON.parse(JSON.stringify(DIAGNOSIS_NETWORK).replaceAll('"reference"', '"reference-"')) as Network;
    expect(kindNetworkProblems(named)).toEqual(["the name reference- ends with a hyphen, and no pod can have it"]);
    expect(kindNetworkProblems(DIAGNOSIS_NETWORK, { r1: "https" })).toEqual(["the network has no host r1 for https"]);
  });

  it("joins two nodes by the devices of the link, with the far end up first", () => {
    const link = DIAGNOSIS_NETWORK.links.find((each) => each.name === "transit")!;
    expect(networkLinkCommands(link, { r2: 7, r3: 8 }).map((argv) => argv.join(" "))).toEqual([
      "nsenter -t 7 -n -- ip link add eth2 type veth peer name eth1 netns 8",
      "nsenter -t 8 -n -- ip link set eth1 up",
      "nsenter -t 7 -n -- ip link set eth2 up",
    ]);
  });

  it("gives a router its configuration, and a host its program, its files and the resolver of the network", () => {
    const own: Network = { ...DIAGNOSIS_NETWORK, nodes: DIAGNOSIS_NETWORK.nodes.map((node) => (node.name === "client" ? { ...node, image: "tool:1" } : node)) };
    const [secret, routers, ...pods] = networkObjects({ namespace: "n", node: "worker", network: own, services: DIAGNOSIS_SERVICES, imageOf: (node) => `local/${node.kind}`, files: { "ca.pem": "c" } }) as any[];
    expect(secret).toMatchObject({ kind: "Secret", stringData: { "ca.pem": "c" } });
    expect(Object.keys(routers.data)).toEqual(["daemons", "r1.conf", "r2.conf", "r3.conf"]);
    expect(routers.data["r1.conf"]).toContain("ip route 198.18.4.0/30 198.18.2.2");
    const container = (name: string) => pods.find((pod) => pod.metadata.name === name).spec.containers[0];
    const spec = (name: string) => pods.find((pod) => pod.metadata.name === name).spec;
    expect(container("r2")).toMatchObject({ image: "local/router", securityContext: { privileged: true } });
    expect(container("r2").args[2]).toMatch(/^until \[ -e \/tmp\/linked \].*exec \/usr\/lib\/frr\/docker-start$/);
    expect(spec("r2").volumes[0].configMap.items).toContainEqual({ key: "r2.conf", path: "frr.conf" });
    expect(spec("r2").dnsPolicy).toBeUndefined();
    expect(container("target").args).toEqual(["node", "/opt/network/https.mjs", "target", "443", "/opt/network"]);
    // Kubernetes gives each argument as it is, thus the table has no quotes of a shell
    expect(JSON.parse(container("resolver").args[3])).toMatchObject({ [`target.${NETWORK_DOMAIN}`]: "198.18.4.2" });
    expect(spec("client")).toMatchObject({ dnsPolicy: "None", dnsConfig: { nameservers: ["198.18.6.2"] } });
    // an image of its own starts its own program
    expect(container("client").args).toBeUndefined();
    expect(container("client").securityContext).toBeUndefined();
  });
});

describe("the lab of a network in a cluster", () => {
  it("makes the links, then starts the routers, and holds a case against the law of the network", async () => {
    const { rig, log, objects, closedTimes } = fakeRig(DIAGNOSIS_NETWORK);
    const lab = await openRigNetwork(rig, { network: DIAGNOSIS_NETWORK, services: DIAGNOSIS_SERVICES, code: CODE }, FILES);
    const at = (part: string): number => log.findIndex((line) => line.includes(part));
    expect(log.filter((line) => line.startsWith("load"))).toHaveLength(2);
    expect(log.filter((line) => line.endsWith("ip link set eth0 down"))).toHaveLength(7);
    expect(at("eth0 down")).toBeLessThan(at("ip link add"));
    expect(at("sysctl -q -w net.ipv4.ip_forward=1")).toBeLessThan(at("touch /tmp/linked"));
    expect(log.filter((line) => line.includes("touch /tmp/linked"))).toEqual(["exec r1 -c r1 -- touch /tmp/linked", "exec r2 -c r2 -- touch /tmp/linked", "exec r3 -c r3 -- touch /tmp/linked"]);
    expect(at("client: ip addr replace 198.18.1.1/30 dev eth1")).toBeGreaterThan(at("ip link add"));
    expect(lab).toMatchObject({ containerlab: "docker with kind and Kubernetes v1", image: { tag: "mark1russell7/harness:1" }, routes: { r1: ["198.18.0.0/16 of r1"] } });
    expect(objects.filter((each) => each.kind === "Pod")).toHaveLength(7);

    const record = await runNetworkCase(lab, { fault: { kind: "blackhole", link: "to-target", at: "r3" }, command: { node: "client", argv: ["ask"], limitMs: 9 } });
    expect(record.command).toEqual({ node: "client", argv: ["ask"], stdout: "7", stderr: "", code: 3 });
    expect(log).toContain("output exec client -c client -- ask in 9");
    expect(log).toContain("r3: tc qdisc replace dev eth2 root netem loss 100%");
    expect(record.idle).toBeNull();
    expect(record.measured["client"]).toEqual(["reference", "resolver"]);
    // the tag of the false rig is no pinned image, and the lab has the reach of the law
    expect(networkCaseProblems(record).filter((problem) => !problem.includes("image"))).toEqual([]);
    await lab.close();
    expect(log.at(-1)).toMatch(/^delete namespace network-X --wait=true/);
    expect(closedTimes()).toBe(1);
  });

  it("opens a fabric with a sibling behind a leaf", async () => {
    const network = withHost(networkOfTopology({ name: "fabric", hops: [], fabric: FABRIC_TIER_TIMERS }), "leaf2", { name: "reference", kind: "host" }, "10.3.0.0/24");
    const { rig, objects } = fakeRig(network);
    const lab = await openRigNetwork(rig, { network, code: CODE }, FILES);
    expect(await lab.reach()).toEqual({ client: ["target", "reference"], target: ["client", "reference"], reference: ["client", "target"] });
    expect(objects.find((each) => each.kind === "Pod" && each.metadata.name === "reference").spec.containers[0].args).toEqual(["sleep", "infinity"]);
    await lab.close();
  });

  it("removes the namespace and closes the rig when it does not open", async () => {
    const deaf = fakeRig(DIAGNOSIS_NETWORK, { deaf: "r2" });
    await expect(openRigNetwork(deaf.rig, { network: DIAGNOSIS_NETWORK, code: CODE }, FILES)).rejects.toThrow("no ip in r2");
    expect(deaf.log.at(-1)).toMatch(/^delete namespace/);
    expect(deaf.closedTimes()).toBe(1);
    const refused = fakeRig(DIAGNOSIS_NETWORK);
    await expect(openRigNetwork(refused.rig, { network: { ...DIAGNOSIS_NETWORK, links: [] }, code: CODE }, FILES)).rejects.toThrow("openKindNetwork: no path joins r1 to client");
    expect(refused.log).toEqual([]);
    expect(refused.closedTimes()).toBe(1);
  });
});

describe("the output of kubectl exec", () => {
  it("gives the code of the command, and no line of kubectl", () => {
    expect(execOutputOf(0, "a", "b")).toEqual({ stdout: "a", stderr: "b", code: 0 });
    expect(execOutputOf(3, "a", "own\ncommand terminated with exit code 3\n")).toEqual({ stdout: "a", stderr: "own", code: 3 });
  });

  it("is an error when kubectl did not start the command", () => {
    expect(() => execOutputOf(1, "", "Error from server (NotFound): pods not found")).toThrow("kubectl exec did not start the command: Error from server (NotFound)");
    expect(() => execOutputOf(1, "", "command terminated with exit code 2")).toThrow("did not start the command");
  });

  it("starts the program, and rejects at the limit", async () => {
    const program = (code: string): string[] => ["-e", code];
    expect(await outputIn(process.execPath, program('console.log("out")'), 20_000)).toEqual({ stdout: "out\n", stderr: "", code: 0 });
    expect(await outputIn(process.execPath, program('process.stderr.write("command terminated with exit code 4\\n"); process.exitCode = 4'), 20_000)).toEqual({ stdout: "", stderr: "", code: 4 });
    await expect(outputIn(process.execPath, program("process.exitCode = 1"), 20_000)).rejects.toThrow("did not start the command");
    await expect(outputIn(process.execPath, program("setInterval(() => {}, 1000)"), 300)).rejects.toThrow("did not end in 300 ms");
  });
});
