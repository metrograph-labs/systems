import type { KindCell } from "./cell.ts";
import type { KindScenario } from "./scenario.ts";
import { NODE_IMAGES, ZONE_LABEL, goDuration, nodeNames, scenarioProblems, zoneOf } from "./scenario.ts";
import type { KindDecision } from "./verdict.ts";

/**
 * One cell on two distributions of Kubernetes: kind, with the parts of kubeadm, and k3s. A cell that holds on the two
 * distributions tests a law. A cell that holds on one of them tests that distribution.
 *
 * The nodes of the two are containers from the same pinned node image, with the same subnets, labels and settings of
 * kube-proxy. Thus a difference comes from the distribution, and not from the image or from the network of Docker. The lab
 * starts k3s in the containers itself: k3d has no part in the result, and it is one more program to pin.
 *
 * This file holds the arguments of k3s and the comparison as pure functions. `k3s-cluster.ts` makes the cluster.
 */

/** A distribution of Kubernetes. */
export type Distribution = "kind" | "k3s";
export const DISTRIBUTIONS: readonly Distribution[] = ["kind", "k3s"];

/** One part that the two distributions do not share. */
export interface DistributionPart {
  readonly part: string;
  readonly kind: string;
  readonly k3s: string;
}

/** The parts that are not the same. A cell that holds on one distribution has its cause in one of them. */
export const DISTRIBUTION_PARTS: readonly DistributionPart[] = [
  { part: "the datastore", kind: "etcd, in a pod of its own", k3s: "SQLite behind kine, in the process of k3s" },
  { part: "the network of the pods", kind: "kindnet: a route to each node, with no tunnel", k3s: "flannel: a bridge in each node, and VXLAN between the nodes" },
  { part: "a Service of the type LoadBalancer", kind: "none", k3s: "ServiceLB: a pod with a host port on each node" },
  { part: "the processes", kind: "the API server, each controller and kube-proxy are pods", k3s: "one process holds them all, with kube-proxy and the kubelet of its node" },
  { part: "containerd", kind: "of the node image", k3s: "of k3s" },
  { part: "the patch release", kind: "v1.37.0", k3s: "v1.37.2" },
];

/** The token that the nodes of a k3s cluster share comes to k3s in this variable. An argument shows it in the list of the processes. */
export const K3S_TOKEN_VARIABLE = "K3S_TOKEN";
/** The port of the API server of k3s in the container of the server. */
export const K3S_API_PORT = 6443;

/** This function gives the problems of a scenario on k3s. An empty list means that k3s can hold it. */
export const k3sProblems = (s: KindScenario): string[] => [
  ...scenarioProblems(s),
  ...(s.kubernetes === "1.37" ? [] : [`k3s has no pinned binary for Kubernetes ${s.kubernetes}`]),
  ...(s.kubeProxy === null ? ["the dataplane cilium replaces the parts of k3s that the comparison is about"] : []),
];

/**
 * This function gives the reasons why a cell cannot operate on k3s. An empty list means that the cell can operate on the two
 * distributions.
 */
export const distributionProblems = (cell: Pick<KindCell, "mode" | "mesh" | "vip" | "pulsar" | "template" | "trigger">): string[] => [
  ...(cell.mode === "cilium" ? ["the dataplane cilium replaces the parts of k3s that the comparison is about"] : []),
  ...(cell.mesh === undefined ? [] : ["the install of Istio reads the folders of the CNI of kind"]),
  ...(cell.vip === undefined ? [] : ["ServiceLB of k3s and the announcer of the cell answer for the same address"]),
  ...(cell.pulsar === undefined ? [] : ["the storage of the broker is not tried on k3s"]),
  // k3s holds kube-proxy, the kubelet and containerd in one process
  ...(cell.template === "T07" && cell.trigger.kind === "freeze-process" ? ["a freeze of kube-proxy also freezes the kubelet of its node, because k3s is one process"] : []),
];

/** This function gives the arguments of k3s for a node: the server is the first node, and each other one is an agent. */
export const k3sArguments = (s: KindScenario, node: string): string[] => {
  const problems = k3sProblems(s);
  if (problems.length > 0) throw new Error(`the scenario ${s.name}: ${problems.join("; ")}`);
  const nodes = nodeNames(s);
  const at = nodes.indexOf(node);
  if (at < 0) throw new Error(`the scenario ${s.name} has no node ${node}`);
  const server = nodes[0]!;
  const proxy = s.kubeProxy!;
  const periods = [`${proxy.mode}-min-sync-period=${goDuration(proxy.minSyncPeriod)}`, `${proxy.mode}-sync-period=${goDuration(proxy.syncPeriod)}`];
  // kube-proxy has a flag for the periods of iptables and IPVS only. The periods of nftables are its defaults, 1 s and 30 s
  if (proxy.mode === "nftables" && periods.join() !== "nftables-min-sync-period=1s,nftables-sync-period=30s") throw new Error("k3s has no flag for the sync periods of nftables");
  const common = [
    `--node-name=${node}`,
    `--node-label=lab.systems/node=${node.slice(s.name.length + 1)}`,
    ...(s.zoned === true ? [`--node-label=${ZONE_LABEL}=${zoneOf(at, nodes.length)}`] : []),
    `--kube-proxy-arg=proxy-mode=${proxy.mode}`,
    ...(proxy.mode === "nftables" ? [] : periods.map((each) => `--kube-proxy-arg=${each}`)),
    // a container cannot write the size of the conntrack table of the host. Kind sets the same value
    "--kube-proxy-arg=conntrack-max-per-core=0",
  ];
  if (at > 0) return ["agent", `--server=https://${server}:${K3S_API_PORT}`, ...common];
  return [
    "server",
    ...common,
    `--tls-san=${server}`,
    `--cluster-cidr=${s.podSubnet}`,
    `--service-cidr=${s.serviceSubnet}`,
    // no cell uses these parts, and kind does not have them
    "--disable=traefik",
    "--disable=metrics-server",
    "--disable=local-storage",
    // kind keeps the pods of a cell off its control plane when the cluster has a worker
    ...(s.workers > 0 ? ["--node-taint=node-role.kubernetes.io/control-plane:NoSchedule"] : []),
  ];
};

/**
 * This script is the first process of a node of k3s. Cgroup v2 gives no controller to the children of a group with processes.
 * Thus the script moves each process to a group of its own first. The lab reads the pods of a node with `crictl`, and the one
 * of the node image reads the socket of another containerd. Thus the names `crictl` and `ctr` lead to k3s.
 */
export const K3S_START_SCRIPT: string = [
  "set -e",
  "ln -sf /usr/local/bin/k3s /usr/local/bin/crictl",
  "ln -sf /usr/local/bin/k3s /usr/local/bin/ctr",
  "mount --make-rshared /",
  "if [ -f /sys/fs/cgroup/cgroup.controllers ]; then",
  "  mkdir -p /sys/fs/cgroup/init",
  "  xargs -rn1 < /sys/fs/cgroup/cgroup.procs > /sys/fs/cgroup/init/cgroup.procs || :",
  "  sed -e 's/ / +/g' -e 's/^/+/' < /sys/fs/cgroup/cgroup.controllers > /sys/fs/cgroup/cgroup.subtree_control",
  "fi",
  'exec k3s "$@"',
].join("\n");

/** The folders of the host that a node of k3s reads: the binary of k3s, and the archives of the images. */
export interface K3sFolders {
  readonly binary: string;
  readonly images: string;
}

/** The folder of a node of k3s that shows the archives of the images. */
export const K3S_IMAGES_FOLDER = "/lab-images";

/**
 * This function gives the arguments of `docker` that start a node of k3s. The options are those of kind for its nodes: a
 * privileged container with a private cgroup namespace. The folders of the containers are volumes, because an overlay on an
 * overlay does not mount. Docker takes the token from the environment of its own process.
 */
export const k3sNodeArguments = (s: KindScenario, node: string, network: string, folders: K3sFolders): string[] => [
  "run",
  "--detach",
  `--name=${node}`,
  `--hostname=${node}`,
  `--network=${network}`,
  `--label=lab.systems/k3s=${s.name}`,
  "--privileged",
  "--security-opt=seccomp=unconfined",
  "--security-opt=apparmor=unconfined",
  "--cgroupns=private",
  "--tmpfs=/run",
  "--tmpfs=/tmp",
  ...["/var/lib/rancher", "/var/lib/kubelet", "/var/lib/cni", "/var/log"].map((folder) => `--volume=${folder}`),
  "--volume=/lib/modules:/lib/modules:ro",
  `--volume=${folders.binary}:/usr/local/bin/k3s:ro`,
  `--volume=${folders.images}:${K3S_IMAGES_FOLDER}:ro`,
  `--env=${K3S_TOKEN_VARIABLE}`,
  ...(node === nodeNames(s)[0] ? [`--publish=127.0.0.1::${K3S_API_PORT}/tcp`] : []),
  "--entrypoint=bash",
  NODE_IMAGES[s.kubernetes]!.image,
  "-c",
  K3S_START_SCRIPT,
  "k3s-node",
  ...k3sArguments(s, node),
];

/** This function gives a kubeconfig of k3s with another address of the API server. K3s writes its loopback address. */
export const k3sKubeconfig = (text: string, server: string): string => {
  const found = text.match(/^(\s*server:\s*)\S+$/gm);
  if (found?.length !== 1) throw new Error(`the kubeconfig of k3s has ${found?.length ?? 0} servers, not 1`);
  return text.replace(/^(\s*server:\s*)\S+$/m, (_, start: string) => `${start}${server}`);
};

/** What the decisions of one cell on the two distributions tell. */
export type DistributionReading = "law" | "kind-only" | "k3s-only" | "neither" | "undecided";

/**
 * This function reads the decisions of one cell on the two distributions. Only `holds` and `fails` are answers. A void cell, a
 * cell that needs more runs, a calibration and a cell with no bound leave the question open.
 */
export const distributionReading = (kind: KindDecision, k3s: KindDecision): DistributionReading => {
  const answers = [kind, k3s].map((decision) => (decision === "holds" ? true : decision === "fails" ? false : null));
  if (answers.includes(null)) return "undecided";
  return answers[0] ? (answers[1] ? "law" : "kind-only") : answers[1] ? "k3s-only" : "neither";
};

/** One cell on one distribution. */
export interface DistributionResult {
  readonly name: string;
  readonly decision: KindDecision;
  /** The median of the main value, in the unit of the cell, or null. */
  readonly median: { readonly value: number; readonly unit: string } | null;
}

/** One cell on the two distributions. */
export interface DistributionPair {
  readonly name: string;
  readonly kind: DistributionResult | null;
  readonly k3s: DistributionResult | null;
  readonly reading: DistributionReading;
}

/** This function joins the results of the two distributions by the name of the cell. A cell with one result is undecided. */
export const distributionPairs = (kind: readonly DistributionResult[], k3s: readonly DistributionResult[]): DistributionPair[] => {
  const names = [...new Set([...kind, ...k3s].map((each) => each.name))];
  return names.map((name) => {
    const one = kind.find((each) => each.name === name) ?? null;
    const two = k3s.find((each) => each.name === name) ?? null;
    return { name, kind: one, k3s: two, reading: one === null || two === null ? "undecided" : distributionReading(one.decision, two.decision) };
  });
};

/** This function gives the table of the pairs as Markdown. */
export const distributionTable = (pairs: readonly DistributionPair[]): string => {
  const text = (result: DistributionResult | null): string =>
    result === null ? "no result" : result.median === null ? result.decision : `${result.decision}, ${Math.round(result.median.value * 1000) / 1000} ${result.median.unit}`;
  return ["| Cell | kind | k3s | Reading |", "| --- | --- | --- | --- |", ...pairs.map((pair) => `| ${pair.name} | ${text(pair.kind)} | ${text(pair.k3s)} | ${pair.reading} |`)].join("\n");
};
