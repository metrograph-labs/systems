import type { Fabric, Router } from "@mark1russell7/harness";
import { EQUAL_COST_SYSCTLS } from "@mark1russell7/harness";
import type { Quantity } from "@mark1russell7/quantity";
import { valueIn } from "@mark1russell7/quantity";
import { KUBE_VIP, KUBE_VIP_LEASE, VIP_LABEL, kubeVipDaemon, kubeVipRole } from "./kubevip.ts";
import { METALLB_NAMESPACE, METALLB_POOL, metallbPool } from "./metallb.ts";

/**
 * This module is the plan and the law of a VIP that BGP announces. The two workers of a kind cluster have links to one router of
 * FRRouting, from containerlab. A client is behind that router. MetalLB or kube-vip on each worker announces the VIP to the router.
 * The router holds the two workers as an equal-cost set, thus a hash picks the worker of each connection.
 *
 * One pod stops. The question is the order of two events: the withdraw of the route of its node, and the drain of the pod.
 * With the traffic policy `Local`, a node announces the VIP only while it has a pod that serves. Then each order has a loss:
 *
 * - The withdraw before the end of the connections moves their packets to the other node. That node does not know them,
 *   thus its pod answers with a reset. A longer drain does not help them.
 * - The withdraw after the close of the listener sends new connections to a node with no pod. They get no answer.
 *
 * MetalLB 0.16.1 and kube-vip 1.3.1 withdraw the route at the end of `serving`, not at the deletion (the run of 2026-12-24).
 *
 * With the policy `Cluster`, each node announces the VIP all the time. A pod stop changes no route, thus no connection moves.
 * The cost is a second hop, and the pod does not see the address of the client.
 *
 * This file starts nothing. `bgp-lab.ts` opens the lab.
 */

/** This type names the program that announces the VIP. */
export type BgpAnnouncer = "metallb" | "kube-vip";

/** The external traffic policy of the Service. */
export type TrafficPolicy = "Local" | "Cluster";

/**
 * The event that makes an announcer withdraw the route of a node with the policy `Local`:
 * - `deletion` is the deletion of the pod. The endpoint has the condition `terminating` from then.
 * - `stop` is the end of the condition `serving`: a failed readiness probe, or the end of the container.
 */
export type WithdrawTrigger = "deletion" | "stop";
export const WITHDRAW_TRIGGERS: readonly WithdrawTrigger[] = ["deletion", "stop"];

/** The address of the VIP. It is in no network of a node, thus only BGP makes it known. */
export const BGP_VIP = "10.92.0.1";
/** The address of the client, behind the router. */
export const BGP_CLIENT = "10.90.0.2";
/** The network of the client. Each worker has a route to it through the router. */
export const BGP_CLIENT_NET = "10.90.0.0/24";
/** The AS number of the cluster. The two workers have the same one. */
export const BGP_CLUSTER_AS = 64_501;
/** The name of the Service and of its namespace. */
export const BGP_SERVICE = "bgp-web";
/** The port of the pods and of the Service. */
export const BGP_PORT = 8_080;

/** The end of a link: the device and the address of the router, and the address of the worker. */
export interface BgpLink {
  readonly device: string;
  readonly router: string;
  readonly worker: string;
}

/** The links of the two workers, in the order of the workers. */
export const BGP_LINKS: readonly [BgpLink, BgpLink] = [
  { device: "eth1", router: "10.91.1.1", worker: "10.91.1.2" },
  { device: "eth2", router: "10.91.2.1", worker: "10.91.2.2" },
];

/** The hold time of each BGP session. A withdraw is a message, thus no hold time is in the law. */
export const BGP_HOLD: Quantity = { value: 9, unit: "s" };

/** The router of the lab. */
export const BGP_ROUTER: Router = {
  name: "tor",
  as: 64_500,
  id: "10.255.9.1",
  interfaces: { eth1: `${BGP_LINKS[0].router}/24`, eth2: `${BGP_LINKS[1].router}/24`, eth3: "10.90.0.1/24" },
  neighbors: BGP_LINKS.map((link) => ({ address: link.worker, as: BGP_CLUSTER_AS })),
  network: BGP_CLIENT_NET,
};

/** The timers of the router. The native BGP of MetalLB has no BFD, thus the lab has none. */
export const BGP_FABRIC: Fabric = { keepalive: { value: 3, unit: "s" }, hold: BGP_HOLD, bfd: null, equalCost: true };

/** This function gives the topology file of containerlab: the router, its links to the two workers, and the client. */
export const bgpTopology = (lab: string, dir: string, images: { readonly router: string; readonly client: string }, workers: readonly [string, string]): string =>
  [
    `name: ${lab}`,
    "mgmt:",
    `  network: clab-${lab}`,
    "  ipv4-subnet: auto",
    "topology:",
    "  nodes:",
    `    ${BGP_ROUTER.name}:`,
    "      kind: linux",
    `      image: ${images.router}`,
    "      binds:",
    `        - ${dir}/${BGP_ROUTER.name}.conf:/etc/frr/frr.conf`,
    `        - ${dir}/daemons:/etc/frr/daemons`,
    "      sysctls:",
    "        net.ipv4.ip_forward: 1",
    "        net.ipv4.conf.all.rp_filter: 0",
    "        net.ipv4.conf.default.rp_filter: 0",
    ...EQUAL_COST_SYSCTLS,
    "    client:",
    "      kind: linux",
    `      image: ${images.client}`,
    "      cmd: sleep infinity",
    ...workers.flatMap((worker) => [`    ${worker}:`, "      kind: ext-container"]),
    "  links:",
    ...workers.flatMap((worker, at) => [`    - endpoints: ["${BGP_ROUTER.name}:${BGP_LINKS[at]!.device}", "${worker}:eth1"]`, "      mtu: 1500"]),
    `    - endpoints: ["${BGP_ROUTER.name}:eth3", "client:eth1"]`,
    "      mtu: 1500",
    "",
  ].join("\n");

/** This function gives the objects that make MetalLB announce the VIP: its pool, one peer for each worker, and the advertisement. */
export const metallbBgpObjects = (workers: readonly [string, string]): unknown[] => [
  metallbPool(BGP_VIP),
  ...workers.map((worker, at) => ({
    apiVersion: "metallb.io/v1beta2",
    kind: "BGPPeer",
    metadata: { name: `tor-${at + 1}`, namespace: METALLB_NAMESPACE },
    spec: {
      myASN: BGP_CLUSTER_AS,
      peerASN: BGP_ROUTER.as,
      peerAddress: BGP_LINKS[at]!.router,
      holdTime: `${valueIn(BGP_HOLD, "s")}s`,
      nodeSelectors: [{ matchLabels: { "kubernetes.io/hostname": worker } }],
    },
  })),
  {
    apiVersion: "metallb.io/v1beta1",
    kind: "BGPAdvertisement",
    metadata: { name: METALLB_POOL, namespace: METALLB_NAMESPACE },
    spec: { ipAddressPools: [METALLB_POOL] },
  },
];

/**
 * This function gives the objects of kube-vip in BGP mode: its role, and one DaemonSet for each worker. Each worker has a peer
 * address of its own. There is no election, thus each worker announces the VIP. The VIP is on the loopback device.
 */
export const kubeVipBgpObjects = (image: string, workers: readonly [string, string]): unknown[] => [
  ...kubeVipRole(),
  ...workers.map((worker, at) => {
    const link = BGP_LINKS[at]!;
    return kubeVipDaemon(`${KUBE_VIP}-${at + 1}`, image, { [VIP_LABEL]: "1", "kubernetes.io/hostname": worker }, {
      vip_arp: "false",
      vip_interface: "lo",
      vip_leaderelection: "false",
      port: "6443",
      cp_enable: "false",
      svc_enable: "true",
      svc_election: "false",
      svc_leasename: KUBE_VIP_LEASE.name,
      bgp_enable: "true",
      bgp_routerid: link.worker,
      bgp_as: String(BGP_CLUSTER_AS),
      bgp_peeraddress: link.router,
      bgp_peeras: String(BGP_ROUTER.as),
    });
  }),
];

/** A drain is one pod stop: the traffic policy of its Service, the preStop sleep of the pod, and the hold of its process. */
export interface DrainPlan {
  readonly policy: TrafficPolicy;
  readonly preStop: Quantity;
  /** From SIGTERM, the readiness of the process fails, and its listener stays open for this time. The default is no time. */
  readonly hold?: Quantity | undefined;
}

/**
 * The server of the pods, for Node.js. `GET /` answers with the name of the pod. `GET /?ms=N` gives a byte each 100 ms, for N
 * ms. At SIGTERM `GET /ready` fails, and the server closes its listener after `HOLD_MS`. It ends after its last response.
 */
export const BGP_SERVER_SCRIPT: string = String.raw`import { createServer } from "node:http";
const pod = process.env.POD;
let stopping = false;
const server = createServer((req, res) => {
  const url = new URL(req.url, "http://pod");
  if (url.pathname === "/ready") return void res.writeHead(stopping ? 503 : 200, { connection: "close" }).end();
  const ms = Number(url.searchParams.get("ms") ?? 0);
  res.writeHead(200, { "x-pod": pod, connection: "close" });
  if (ms === 0) return void res.end(pod);
  res.write(".");
  const every = setInterval(() => res.write("."), 100);
  setTimeout(() => { clearInterval(every); res.end(); }, ms);
});
server.listen(${BGP_PORT});
process.on("SIGTERM", () => {
  stopping = true;
  setTimeout(() => server.close(() => process.exit(0)), Number(process.env.HOLD_MS ?? 0));
});
`;

/** This function gives the namespace of the lab, the server as a ConfigMap, and the Service of the VIP with a policy. */
export const bgpServiceObjects = (policy: TrafficPolicy): unknown[] => [
  { apiVersion: "v1", kind: "Namespace", metadata: { name: BGP_SERVICE } },
  { apiVersion: "v1", kind: "ConfigMap", metadata: { name: BGP_SERVICE, namespace: BGP_SERVICE }, data: { "server.mjs": BGP_SERVER_SCRIPT } },
  {
    apiVersion: "v1",
    kind: "Service",
    metadata: { name: BGP_SERVICE, namespace: BGP_SERVICE, annotations: { "metallb.io/loadBalancerIPs": BGP_VIP, "kube-vip.io/loadbalancerIPs": BGP_VIP } },
    spec: { type: "LoadBalancer", externalTrafficPolicy: policy, selector: { app: BGP_SERVICE }, ports: [{ port: BGP_PORT, targetPort: BGP_PORT }] },
  },
];

/** The grace of each pod. It is longer than each run, thus the kubelet ends no response. */
export const BGP_GRACE_S = 60;
/** The period of the readiness probe. One failure makes the pod not ready. */
export const BGP_PROBE_S = 1;

/** A process with no hold closes its listener at SIGTERM. */
const NO_HOLD: Quantity = { value: 0, unit: "s" };

/** This function gives the pod of a worker. No controller owns it, thus no new pod starts on the worker before the end of a run. */
export const bgpPod = (name: string, worker: string, image: string, preStop: Quantity, hold: Quantity = NO_HOLD): unknown => {
  const sleep = valueIn(preStop, "s");
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name, namespace: BGP_SERVICE, labels: { app: BGP_SERVICE } },
    spec: {
      nodeName: worker,
      terminationGracePeriodSeconds: BGP_GRACE_S,
      containers: [
        {
          name: "web",
          image,
          imagePullPolicy: "Never",
          command: ["node", "/srv/server.mjs"],
          env: [{ name: "POD", value: name }, { name: "HOLD_MS", value: String(valueIn(hold, "ms")) }],
          ports: [{ containerPort: BGP_PORT }],
          readinessProbe: { httpGet: { path: "/ready", port: BGP_PORT }, periodSeconds: BGP_PROBE_S, failureThreshold: 1 },
          ...(sleep > 0 ? { lifecycle: { preStop: { sleep: { seconds: sleep } } } } : {}),
          volumeMounts: [{ name: "srv", mountPath: "/srv" }],
        },
      ],
      volumes: [{ name: "srv", configMap: { name: BGP_SERVICE } }],
    },
  };
};

/**
 * The longest time in ms from an event of a pod to the rules and the routes that follow it. It holds the endpoint slice, the
 * watch of the announcer, the BGP message and the route of the router. It also holds the shortest interval of kube-proxy
 * between two syncs, 1 s.
 */
export const PROPAGATE_MS = 2_000;
/** The longest time in ms from SIGTERM to the end of `serving`: one period and one time limit of the probe. */
export const UNREADY_MS: number = BGP_PROBE_S * 1_000 + 1_000;

/** A time band in ms, from the deletion of the pod. */
export interface BandMs {
  readonly lo: number;
  readonly hi: number;
}

/** The prediction of one drain, each time in ms from the deletion of the pod. */
export interface DrainPrediction {
  /** The withdraw of the route of the node, or null when the route stays. */
  readonly withdraw: BandMs | null;
  /** The band in which a new connection can fail, or null when none fails. */
  readonly refused: BandMs | null;
  /** The band in which each open connection through the node breaks, or null when each one goes to its end. */
  readonly broken: BandMs | null;
}

/**
 * This function gives the prediction of a drain for a trigger of the withdraw. SIGTERM comes at the end of the preStop sleep, and
 * the listener closes at the end of the hold.
 *
 * - `Local` with the trigger `deletion`: the route goes at once. New connections are safe when the sleep is longer than the
 *   propagation, but each open connection breaks at the withdraw.
 * - `Local` with the trigger `stop`: the route goes after SIGTERM, thus no sleep helps. New connections fail from the close of the
 *   listener to the withdraw. They are safe when the hold is longer than the probe and the propagation (the rule O31). Each
 *   open connection breaks at the withdraw.
 * - `Cluster`: the route stays. New connections fail only when the sleep and the hold are shorter than the propagation.
 */
export const drainOf = (plan: DrainPlan, trigger: WithdrawTrigger): DrainPrediction => {
  const stop = valueIn(plan.preStop, "ms");
  const close = stop + valueIn(plan.hold ?? NO_HOLD, "ms");
  if (plan.policy === "Cluster") return { withdraw: null, refused: close < PROPAGATE_MS ? { lo: close, hi: PROPAGATE_MS } : null, broken: null };
  const withdraw = trigger === "deletion" ? { lo: 0, hi: PROPAGATE_MS } : { lo: stop, hi: stop + UNREADY_MS + PROPAGATE_MS };
  return { withdraw, refused: withdraw.hi > close ? { lo: close, hi: withdraw.hi } : null, broken: withdraw };
};

/** One packet of a connection at one hop: a SYN, a SYN-ACK or a reset. Its time is in ms from the deletion of the pod. */
export interface BgpHop {
  readonly t: number;
  /** The network namespace: the client, the router or a worker. */
  readonly place: string;
  readonly device: string;
  readonly way: "in" | "out";
  readonly from: string;
  readonly to: string;
  readonly kind: "SYN" | "SYN-ACK" | "RST";
}

/** One request of the client, with its times in ms from the deletion of the pod. */
export interface BgpRequest {
  readonly t: number;
  readonly ok: boolean;
  /** The pod that answered, or null with no answer. */
  readonly pod: string | null;
  readonly message: string | null;
  /** The time of the connect of a failed request, or null with no connect. A connect 1 s after `t` tells that Linux sent the SYN again. */
  readonly connected?: number | null | undefined;
  /** The time of the whole answer of a failed request, after its limit, or null with no answer. */
  readonly answered?: number | null | undefined;
  /** The source port of a failed request at the client. */
  readonly port?: number | null | undefined;
  /** The packets of a failed request at each hop. */
  readonly hops?: readonly BgpHop[] | undefined;
}

/** One long response, with the time of its end in ms from the deletion of the pod. `ok` is true for a response with each byte. */
export interface BgpStream {
  readonly end: number;
  readonly ok: boolean;
  readonly pod: string | null;
  readonly message: string | null;
  /** The source port of a failed response at the client. */
  readonly port?: number | null | undefined;
  /** The packets of a failed response at each hop. */
  readonly hops?: readonly BgpHop[] | undefined;
}

/** The check of the lab before a run. A run starts after some good connections in a row through each path. */
export interface BgpCheck {
  /** The flows of each worker that kept their NAT to a pod of an earlier run. The lab deletes them before the run. */
  readonly stale: Readonly<Record<string, number>>;
  /** The new connections of the check, and those of them with no answer in the time limit. */
  readonly connections: number;
  readonly lost: number;
}

/** The format of the record of one run. */
export const BGP_RECORD_FORMAT: "kind-bgp/1" = "kind-bgp/1";

/** The record of one drain. */
export interface BgpRecord {
  readonly format: typeof BGP_RECORD_FORMAT;
  readonly at: string;
  readonly code: { readonly commit: string; readonly dirty: boolean };
  readonly announcer: BgpAnnouncer;
  readonly policy: TrafficPolicy;
  readonly preStopMs: number;
  /** The hold of the process. A record from before 2026-12-24 has none, and its process had no hold. */
  readonly holdMs?: number | undefined;
  /** The pod that the run deleted. */
  readonly drained: string;
  /** The time of the first change of the route to the VIP in the router, in ms from the deletion, or null. */
  readonly withdrawn: number | null;
  /** The state of the lab before the run. A record from before 2026-12-29 has none. */
  readonly check?: BgpCheck | undefined;
  /** The longest time in ms between the starts of two requests. The client starts one each 50 ms. */
  readonly stallMs?: number | undefined;
  /**
   * The growth of the counters of each place in the run (`bgp-counters.ts`). A counter that did not grow is not in it.
   * Some names are marks of the read. `read.failed` is for a place with no answer, and `<source>.absent` for a source with no
   * answer. `reader.ended` is for a place whose packets are not complete.
   */
  readonly counters?: Readonly<Record<string, Readonly<Record<string, number>>>> | undefined;
  readonly requests: readonly BgpRequest[];
  readonly streams: readonly BgpStream[];
}

/** The tolerance in ms of a time of the client: the start of a request and the timer of its limit. */
const SLACK_MS = 150;
/** The time in ms from a withdraw to the reset of an open connection: the next byte of the response and its answer. */
export const BREAK_MS = 1_000;
/** The least count of open connections that a run needs through the drained pod, and through the other one. */
const LEAST_STREAMS = 2;

const inside = (t: number, band: BandMs, late = 0): boolean => t >= band.lo - SLACK_MS && t <= band.hi + SLACK_MS + late;

/** This function gives the problems of a record against the prediction of one trigger. */
export const drainProblems = (record: BgpRecord, trigger: WithdrawTrigger): string[] => {
  const { withdraw, refused, broken } = drainOf({ policy: record.policy, preStop: { value: record.preStopMs, unit: "ms" }, hold: { value: record.holdMs ?? 0, unit: "ms" } }, trigger);
  const problems: string[] = [];
  if (withdraw === null && record.withdrawn !== null) problems.push(`the route changed at ${record.withdrawn} ms, and the policy ${record.policy} keeps it`);
  if (withdraw !== null && record.withdrawn === null) problems.push("the route did not change");
  if (withdraw !== null && record.withdrawn !== null && !inside(record.withdrawn, withdraw)) problems.push(`the route changed at ${record.withdrawn} ms, not in ${withdraw.lo} to ${withdraw.hi} ms`);
  for (const request of record.requests)
    if (!request.ok && (refused === null || !inside(request.t, refused))) problems.push(`a new connection failed at ${request.t} ms: ${request.message}`);
  for (const stream of record.streams) {
    const moved = stream.pod === record.drained && broken !== null;
    if (moved && stream.ok) problems.push(`a response of ${stream.pod} went to its end at ${stream.end} ms, after the withdraw`);
    if (moved && !stream.ok && !inside(stream.end, broken, BREAK_MS)) problems.push(`a response of ${stream.pod} broke at ${stream.end} ms, not in ${broken.lo} to ${broken.hi + BREAK_MS} ms`);
    if (!moved && !stream.ok) problems.push(`a response of ${stream.pod} broke at ${stream.end} ms: ${stream.message}`);
  }
  return problems;
};

/** This function gives the triggers whose prediction agrees with a record. The lab reads the trigger of an announcer with it. */
export const triggersOf = (record: BgpRecord): WithdrawTrigger[] => WITHDRAW_TRIGGERS.filter((trigger) => drainProblems(record, trigger).length === 0);

/** This function gives the problems of a record: a run that tests nothing, or a run that no trigger explains. */
export const bgpRecordProblems = (record: BgpRecord): string[] => {
  const problems: string[] = [];
  const through = record.streams.filter((stream) => stream.pod === record.drained).length;
  if (through < LEAST_STREAMS) problems.push(`${through} long responses came from the pod ${record.drained}, not ${LEAST_STREAMS} or more`);
  if (record.streams.length - through < LEAST_STREAMS) problems.push(`${record.streams.length - through} long responses came from the other pod, not ${LEAST_STREAMS} or more`);
  if (!record.requests.some((request) => request.t < 0 && request.ok)) problems.push("no request had an answer before the deletion");
  if (triggersOf(record).length === 0) for (const trigger of WITHDRAW_TRIGGERS) problems.push(...drainProblems(record, trigger).slice(0, 5).map((problem) => `${trigger}: ${problem}`));
  return problems;
};
