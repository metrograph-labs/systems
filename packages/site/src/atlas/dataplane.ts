/**
 * The dataplane of Kubernetes on one node. One story sends a packet to a Service. The other story takes a pod out of the
 * Service after its probe fails. The page of the path of one request has the times of the probe.
 */
import { DATAPLANES, type Dataplane } from "../model/path.ts";
import type { Scene, SceneLink } from "./scene.ts";
import { inSequence, type Step, type Story } from "./story.ts";

export interface DataplaneSettings {
  readonly dataplane: Dataplane;
  readonly event: "packet" | "probe";
}

export const DATAPLANE_DEFAULTS: DataplaneSettings = { dataplane: "nftables", event: "packet" };

export { DATAPLANES };

const RULES = { iptables: "iptables rules", nftables: "nftables rules" } as const;
const link = (from: string, to: string, kind: SceneLink["kind"]): SceneLink => ({ from, to, kind });
const step = (from: string, to: string, label: string, more: Partial<Step> = {}): Step => ({ token: "packet", from, to, label, takes: 0, ...more });

/** The parts of one dataplane: the agent, the table that it writes, and the way of a packet through the node. */
interface Way {
  readonly agent: string;
  readonly table: { readonly id: string; readonly part: string; readonly label?: string };
  /** the nodes between the pod and the route, in the sequence of the packet */
  readonly nodes: readonly string[];
  readonly links: readonly SceneLink[];
  readonly steps: readonly Step[];
  readonly headline: string;
}

const RULE_LINKS = [link("pod", "veth", "call"), link("veth", "prerouting", "call"), link("prerouting", "nat", "call"), link("nat", "conntrack", "lookup"), link("nat", "routes", "lookup")];
const ENTERS = [step("pod", "veth", "The packet has the address of the Service."), step("veth", "prerouting", "The packet comes to the first hook of the node.")];

const rules = (dataplane: "iptables" | "nftables"): Way => ({
  agent: "kube-proxy",
  table: { id: "rules", part: "ruleset", label: RULES[dataplane] },
  nodes: ["veth", "prerouting", "nat", "conntrack"],
  links: [...RULE_LINKS, link("prerouting", "rules", "lookup")],
  steps: [
    ...ENTERS,
    step("prerouting", "rules", dataplane === "iptables" ? "The packet goes through the rules of the Services, one after the other." : "One lookup in a verdict map finds the chain of the Service.", { token: "call" }),
    step("prerouting", "nat", "NAT writes the address of a pod."),
    step("nat", "conntrack", "Conntrack keeps the change for the later packets.", { token: "call" }),
    step("nat", "routes", "The kernel looks for the route of the pod."),
  ],
  headline: dataplane === "iptables" ? "The first packet of a connection meets the rules of the Services in sequence. A later packet meets conntrack only." : "The first packet of a connection finds its Service with one lookup in a map. A later packet meets conntrack only.",
});

const WAYS: Readonly<Record<Dataplane, Way>> = {
  iptables: rules("iptables"),
  nftables: rules("nftables"),
  ipvs: {
    agent: "kube-proxy",
    table: { id: "ipvs", part: "ipvs" },
    nodes: ["veth", "prerouting", "input", "conntrack"],
    links: [link("pod", "veth", "call"), link("veth", "prerouting", "call"), link("prerouting", "input", "call"), link("input", "ipvs", "lookup"), link("ipvs", "conntrack", "lookup"), link("ipvs", "routes", "lookup")],
    steps: [
      ...ENTERS,
      step("prerouting", "input", "The address of the Service is on a local device, thus the packet goes to the hook of the input."),
      step("input", "ipvs", "One lookup in a hash table finds the Service, and IPVS selects a pod."),
      step("ipvs", "conntrack", "IPVS keeps the connection for the later packets.", { token: "call" }),
      step("ipvs", "routes", "The kernel looks for the route of the pod."),
    ],
    headline: "IPVS finds the Service in a hash table at the hook of the input, and it selects the pod.",
  },
  cilium: {
    agent: "cilium",
    table: { id: "maps", part: "ebpf-map" },
    nodes: ["ebpf-connect", "veth", "tc-ingress"],
    links: [link("pod", "ebpf-connect", "call"), link("ebpf-connect", "maps", "lookup"), link("pod", "veth", "call"), link("veth", "tc-ingress", "call"), link("tc-ingress", "routes", "lookup")],
    steps: [
      step("pod", "ebpf-connect", "The program calls connect with the address of the Service.", { token: "call" }),
      step("ebpf-connect", "maps", "One lookup in a map selects a pod.", { token: "call" }),
      step("ebpf-connect", "pod", "The socket now has the address of the pod.", { token: "call" }),
      step("pod", "veth", "The packet has the address of the pod from the start."),
      step("veth", "tc-ingress", "An eBPF program looks at the policy of the packet."),
      step("tc-ingress", "routes", "The program finds the route of the pod."),
    ],
    headline: "An eBPF program selects the pod at the connect call, thus no packet needs NAT.",
  },
};

/** This function gives the scene and the story of one dataplane. */
export const dataplaneOf = ({ dataplane, event }: DataplaneSettings): { readonly scene: Scene; readonly story: Story } => {
  const way = WAYS[dataplane];
  const fails = event === "probe";
  const scene: Scene = {
    id: `dataplane-${dataplane}`,
    title: `One node of Kubernetes, with ${dataplane === "cilium" ? "Cilium" : `kube-proxy in the mode ${dataplane}`}`,
    kind: "sample",
    nodes: [
      { id: "pod", part: "pod", label: "Client pod" },
      { id: "agent", part: way.agent },
      { id: "kubelet", part: "kubelet" },
      { id: "server", part: "pod", label: "Server pod", state: fails ? "unready" : "ready" },
      ...way.nodes.map((part) => ({ id: part, part })),
      way.table,
      { id: "routes", part: "routes" },
      { id: "nic", part: "nic" },
      { id: "slices", part: "endpoint-slice", state: fails ? "changed" : "up" },
    ],
    links: [...way.links, link("routes", "nic", "bus"), link("agent", way.table.id, "call"), link("kubelet", "server", "call"), link("kubelet", "slices", "call"), link("slices", "agent", "call")],
  };
  if (!fails) return { scene, story: { headline: way.headline, hops: inSequence([...way.steps, step("routes", "nic", "The packet leaves the node for the node of the pod.")]) } };
  return {
    scene,
    story: {
      headline: "New connections do not go to the pod after each node changes its table. An open connection stays on the pod.",
      hops: inSequence([
        step("kubelet", "server", "The kubelet probes the pod of its node.", { token: "call", verdict: "no reply" }),
        step("kubelet", "server", "The probe fails until the threshold of failures.", { token: "call", verdict: "not ready" }),
        step("kubelet", "slices", "The kubelet tells the API server, and the pod leaves the list.", { token: "call" }),
        step("slices", "agent", "Each node watches the list and gets the change.", { token: "call" }),
        step("agent", way.table.id, dataplane === "cilium" ? "The agent takes the pod out of the map." : "kube-proxy takes the pod out of the rules of its node.", { token: "call" }),
      ]),
    },
  };
};
