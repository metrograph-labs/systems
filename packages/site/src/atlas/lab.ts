/**
 * A cell of the labs, or a fault alone, as a scene of the atlas. A `LabShape` is what a cell and a fault have in common: the
 * bench, the fault, its place and the type of its detector. Many cells have the same shape. The function `play` puts the parts of
 * the bench on their levels, gives the touched parts their states, and tells the story of the fault. The steps have no time,
 * because the time of a cell is in its record and in its law.
 */
import { FAULTS, type FaultId } from "./faults.ts";
import { withFault, type LinkKind, type Scene, type SceneLink, type SceneNode } from "./scene.ts";
import { inSequence, type Step, type Story } from "./story.ts";

/** A limit of the kernel that a cell sets. */
export type Limit = "queue" | "ports" | "conntrack" | "memory" | "egress";
/** The part of a group that a partition cuts. */
export type Cuts = "all" | "group" | "clients" | "one" | "one-way" | "to-clients";
/** What tells the observer: its kernel, its program, a close or a reset of the other end, nothing, or a cell that only measures. */
export type Detector = "kernel" | "program" | "peer" | "none" | "measured";

export interface LabShape {
  readonly lab: "pair" | "group" | "fabric" | "cluster" | "disk";
  readonly fault: FaultId;
  /** the boxes between the client and the server, in sequence from the client */
  readonly hops?: ReadonlyArray<{ readonly name: string; readonly kind: "router" | "proxy"; readonly form?: string }>;
  /** the place of the fault: an end, the name of a hop, or a part of the cluster */
  readonly at?: string;
  /** the side of a hop where the fault is */
  readonly toward?: "client" | "target";
  /** the end that finds the fault, when it is not the client */
  readonly observer?: "server";
  readonly role?: "primary" | "replica";
  readonly cuts?: Cuts;
  /** the direction that loses its packets */
  readonly drops?: "to-server" | "to-client";
  /** a word for the type of the fault: a toxic, a setting of netem, a signal */
  readonly how?: string;
  readonly limits?: readonly Limit[];
  readonly mode?: "iptables" | "nftables" | "ipvs" | "cilium";
  readonly mesh?: "sidecar" | "ambient";
  readonly redis?: boolean;
  readonly detector?: Detector;
}

export interface Play {
  readonly scene: Scene;
  readonly story: Story;
  /** the ids of the parts that the fault touches. For a cell with no fault, these are the parts of its path */
  readonly parts: readonly string[];
}

type Way = SceneNode[];

/** This function gives the kind of the link between two parts. */
const kindOf = (from: string, to: string): LinkKind => {
  const pair = [from, to];
  const has = (...parts: string[]): boolean => pair.some((part) => parts.includes(part));
  if (has("ruleset", "conntrack", "qdisc", "ipvs", "port-range", "ebpf-connect")) return "lookup";
  if (has("bridge", "router", "switch", "proxy")) return "wire";
  if (has("veth") && !has("tcp")) return "wire";
  return has("program", "server", "accept-queue") ? "call" : "memory";
};

const node = (id: string, part: string, side?: "a" | "b", label?: string): SceneNode => ({ id, part, ...(side === undefined ? {} : { side }), ...(label === undefined ? {} : { label }) });
const link = (from: string, to: string, kind: LinkKind): SceneLink => ({ from, to, kind });

/** A bench is the way of a packet from the client to the server, and the parts beside the way. */
interface Bench {
  readonly way: Way;
  readonly beside: SceneNode[];
  readonly links: SceneLink[];
}

const LIMIT_PARTS = { queue: "accept-queue", ports: "port-range", conntrack: "conntrack", memory: "cgroup", egress: "qdisc" } as const satisfies Record<Limit, string>;
const LIMIT_STATES: Readonly<Record<Limit, string>> = { queue: "full", ports: "used", conntrack: "full", memory: "high", egress: "full" };
const LIMIT_WORDS: Readonly<Record<Limit, string>> = {
  queue: "The accept queue of the server is small, and the cell goes up to its limit.",
  ports: "The range of local ports is small, and the cell goes up to its limit.",
  conntrack: "The conntrack table is small, and the cell goes up to its limit.",
  memory: "The cgroup of the client has a memory limit, and the cell goes up to it.",
  egress: "The queue of the client has a rate and a limit, and the cell goes up to it.",
};

/** This function puts a node into a way, after or before another node. */
const insert = (way: Way, next: SceneNode, place: "before" | "after", id: string): void => {
  way.splice(way.findIndex((each) => each.id === id) + (place === "after" ? 1 : 0), 0, next);
};

/** This function gives the bench of two hosts: a pair, a pair with hops, a fabric or a group. */
const pairBench = (shape: LabShape): Bench => {
  const hops = shape.hops ?? [];
  const middle: Way =
    shape.lab === "fabric"
      ? [node("leaf-1", "router", undefined, "Leaf 1"), node("spine-1", "router", undefined, "Spine 1"), node("leaf-2", "router", undefined, "Leaf 2")]
      : hops.length === 0
        ? [node("bridge", "bridge")]
        : hops.map((hop) => node(hop.name, hop.kind, undefined, hop.name));
  const way: Way = [node("client", "program", "a", "Client"), node("a-tcp", "tcp", "a"), node("a-dev", "veth", "a"), ...middle, node("b-dev", "veth", "b"), node("b-tcp", "tcp", "b"), node("server", "server", "b", shape.lab === "group" ? "Primary" : "Server")];
  const beside: SceneNode[] = [];
  const links: SceneLink[] = [];
  if (shape.lab === "fabric") {
    beside.push(node("spine-2", "router", undefined, "Spine 2"));
    links.push(link("leaf-1", "spine-2", "wire"), link("spine-2", "leaf-2", "wire"));
  }
  if (shape.lab === "group") {
    beside.push(node("member-1", "member", "b", "Member 1"), node("member-2", "member", "b", "Member 2"));
    links.push(link("server", "member-1", "wire"), link("server", "member-2", "wire"), link("member-1", "member-2", "wire"), link("client", "member-1", "wire"));
  }
  // a router with NAT keeps a record of each flow
  for (const hop of hops) if (hop.kind === "router" && shape.fault === "middlebox-forget") insert(way, node("flows", "conntrack"), "after", hop.name);
  for (const limit of shape.limits ?? []) {
    const part = LIMIT_PARTS[limit];
    if (limit === "queue") insert(way, node(part, part, "b"), "before", "server");
    else if (limit === "memory") {
      beside.push(node(part, part, "a"));
      links.push(link("client", part, "lookup"));
    } else insert(way, node(part, part, "a"), limit === "ports" ? "before" : "after", "a-tcp");
  }
  return { way, beside, links };
};

/** This function gives the bench of a cluster: a client, the rules of its node, two replicas and Redis. */
const clusterBench = (shape: LabShape): Bench => {
  const cilium = shape.mode === "cilium";
  const rules = cilium ? node("rules", "ebpf-connect", "a") : node("rules", shape.mode === "ipvs" ? "ipvs" : "ruleset", "a");
  const way: Way = [node("client", "program", "a", "Client"), node("a-tcp", "tcp", "a"), rules, node("bridge", "bridge"), node("b-tcp", "tcp", "b"), node("server", "pod", "b", "Replica 1")];
  const beside: SceneNode[] = [
    node("agent", cilium ? "cilium" : "kube-proxy", "a"),
    node("slice", "endpoint-slice"),
    node("kubelet", "kubelet", "b"),
    node("replica-2", "pod", "b", "Replica 2"),
  ];
  const links = [link("agent", "rules", "call"), link("slice", "agent", "call"), link("kubelet", "slice", "call"), link("kubelet", "server", "call"), link("bridge", "replica-2", "wire")];
  if (shape.mesh !== undefined) {
    const label = shape.mesh === "ambient" ? "ztunnel" : "Envoy sidecar";
    insert(way, node("mesh-a", "proxy", "a", label), "after", "client");
    insert(way, node("mesh-b", "proxy", "b", label), "before", "server");
  }
  if (shape.redis === true) {
    beside.push(node("redis", "server", undefined, "Redis"));
    links.push(link("server", "redis", "wire"), link("replica-2", "redis", "wire"));
  }
  return { way, beside, links };
};

const diskBench = (): Bench => ({
  way: [node("client", "program", undefined, "Writer"), node("page-cache", "page-cache"), node("fuse", "fuse-layer"), node("disk", "disk")],
  beside: [],
  links: [],
});

const step = (token: Step["token"], from: string, to: string, label: string, more: Partial<Step> = {}): Step => ({ token, from, to, label, takes: 0, ...more });

const DETECTED: Readonly<Record<Detector, string>> = {
  kernel: "A timer of the kernel ends the connection, and the program gets an error.",
  program: "A timer of the program ends the wait. The kernel gives no error at that time.",
  peer: "A close or a reset from the other end tells the program.",
  none: "Nothing tells the program in the time of the cell.",
  measured: "The cell measures what the program sees.",
};

/** The words of the forms of a router that forgot a flow. */
const FORGOT: Readonly<Record<string, { readonly label: string; readonly verdict: string; readonly answer: boolean }>> = {
  "reset-both": { label: "The router sent a reset to the two ends when it forgot the flow.", verdict: "reset", answer: true },
  "reset-next": { label: "The router has no record of the flow. It answers the next packet with a reset.", verdict: "reset", answer: true },
  "silent-drop": { label: "The router has no record of the flow. It drops each late packet.", verdict: "drop", answer: false },
  recreate: { label: "The router has no record of the flow. It starts a new record for a packet from inside, and it drops a packet from outside.", verdict: "new record", answer: false },
  none: { label: "The router has no record of the flow. It starts a new record for a packet from inside.", verdict: "new record", answer: false },
};

/** The words for a process that does not answer. */
const HOLDS = { "app-stall": "The program holds the reply. Its kernel still sends the ACK.", "freeze-process": "The process does not operate. Its kernel still sends the ACK." } as const;

/** The faults that take a pod out of the rules, each with the act that starts it. */
const LEAVES: Partial<Record<FaultId, string>> = {
  "pod-deletion": "The Kubernetes API deletes the pod.",
  "rolling-update": "The Kubernetes API starts a rolling update.",
  "node-drain": "The Kubernetes API moves each pod off the node.",
  "scale-in": "The Kubernetes API takes one replica away.",
  "cannot-serve": "The injector puts a flag file into the pod.",
};

/** A draft of a play: the bench with its new states and cuts, and the steps so far. */
class Draft {
  readonly steps: Step[] = [];
  readonly states: Record<string, string> = {};
  readonly cuts: Array<readonly [string, string]> = [];
  readonly touched = new Set<string>();
  readonly bench: Bench;
  readonly shape: LabShape;

  constructor(shape: LabShape, bench: Bench) {
    this.shape = shape;
    this.bench = bench;
  }

  /** This method moves a packet on the way, from one node to another one, in the two directions. */
  travel(from: string, to: string, label: string, verdict?: string, token: Step["token"] = "packet"): void {
    const ids = this.bench.way.map((each) => each.id);
    const [a, b] = [ids.indexOf(from), ids.indexOf(to)];
    const via = a < b ? ids.slice(a + 1, b) : ids.slice(b + 1, a).reverse();
    this.steps.push(step(token, from, to, label, { ...(via.length === 0 ? {} : { via }), ...(verdict === undefined ? {} : { verdict }) }));
  }

  hop(token: Step["token"], from: string, to: string, label: string, verdict?: string): void {
    this.steps.push(step(token, from, to, label, verdict === undefined ? {} : { verdict }));
  }

  /** This method gives a node a state. The fault thus touches it. */
  set(id: string, state: string): void {
    this.states[id] = state;
    this.touched.add(id);
  }

  cut(from: string, to: string): void {
    this.cuts.push([from, to]);
    this.touched.add(from).add(to);
  }

  /** This method adds the injector, with a link to the part that it touches. */
  inject(target: string, label: string): void {
    this.bench.beside.push(node("injector", "injector", this.sideOf(target)));
    this.bench.links.push(link("injector", target, "call"));
    this.touched.add(target);
    this.hop("call", "injector", target, label);
  }

  sideOf(id: string): "a" | "b" | undefined {
    return [...this.bench.way, ...this.bench.beside].find((each) => each.id === id)?.side;
  }

  /** This method puts a filter or a queue of the lab into the way. It gives the id of the new node. */
  filter(part: "ruleset" | "qdisc"): string {
    const { shape } = this;
    const at = shape.at ?? "target";
    const id = part === "ruleset" ? "lab-rules" : "lab-queue";
    if (at === "client") insert(this.bench.way, node(id, part, "a"), "after", "a-tcp");
    else if (at === "target") insert(this.bench.way, node(id, part, "b"), "before", "b-tcp");
    else insert(this.bench.way, node(id, part), shape.toward === "client" ? "before" : "after", at);
    return id;
  }

  /** This method tells how the observer finds the fault. */
  detect(from: "client" | "server"): void {
    const detector = this.shape.detector ?? "kernel";
    const socket = from === "client" ? "a-tcp" : "b-tcp";
    if (detector === "kernel") {
      this.set(socket, "retransmits");
      this.travel(socket, from, DETECTED.kernel, "error", "call");
    } else this.hop("call", from, from, DETECTED[detector]);
  }

  done(): Play {
    const { way, beside, links } = this.bench;
    const nodes = [...way, ...beside];
    const along = way.slice(1).map((each, index) => link(way[index]!.id, each.id, kindOf(way[index]!.part, each.part)));
    const fault = FAULTS[this.shape.fault];
    const limits = this.shape.limits ?? [];
    const scene = withFault({ id: `lab-${this.shape.lab}`, title: limits.length > 0 && this.shape.fault === "none" ? "A limit of the kernel" : fault.title, kind: "cell", nodes, links: [...along, ...links] }, { states: this.states, cuts: this.cuts });
    const touched = this.touched.size === 0 ? new Set(way.map((each) => each.id)) : this.touched;
    return {
      scene,
      story: { headline: this.shape.fault === "none" && limits.length > 0 ? limits.map((limit) => LIMIT_WORDS[limit]).join(" ") : fault.what, hops: inSequence(this.steps) },
      parts: [...new Set(nodes.filter((each) => touched.has(each.id)).map((each) => each.part))],
    };
  }
}

/** The request goes to the server, and the reply comes back. */
const roundTrip = (draft: Draft, note = "The client gets its reply."): void => {
  draft.travel("client", "server", "The client sends a request.");
  draft.travel("server", "client", note);
};

/** The observer and its peer, and the socket of each one. */
const endsOf = (shape: LabShape): { readonly from: "client" | "server"; readonly to: "client" | "server"; readonly socket: string; readonly far: string } =>
  shape.observer === "server" ? { from: "server", to: "client", socket: "b-tcp", far: "a-tcp" } : { from: "client", to: "server", socket: "a-tcp", far: "b-tcp" };

/** The story of a packet filter: a drop, a reset or an ICMP error. */
const filtered = (draft: Draft): void => {
  const { shape } = draft;
  const { from, to } = endsOf(shape);
  const id = draft.filter("ruleset");
  const refuses = shape.fault === "rst" || shape.fault === "unreachable";
  draft.set(id, refuses ? "rejects" : "drops");
  draft.inject(id, `The injector adds ${FAULTS[shape.fault].by}.`);
  const sends = `The ${from} sends a segment.`;
  if (refuses) {
    draft.travel(from, id, sends, "reject");
    draft.travel(id, from, shape.fault === "rst" ? "The rule answers with a reset. The kernel ends the connection at once." : "The rule answers with an ICMP error. The kernel keeps it as a soft error.", shape.fault === "rst" ? "reset" : "ICMP");
    if (shape.fault === "unreachable") draft.detect(from);
    else draft.set(endsOf(shape).socket, "closed");
    return;
  }
  if (shape.fault === "fin-ack") {
    draft.travel("client", "server", "The client closes second, and its FIN passes.");
    draft.travel("server", id, "The rule drops the first ACK of the FIN.", "drop");
    draft.set("a-tcp", "retransmits");
    draft.travel("a-tcp", "b-tcp", "The kernel sends the FIN again, and now its ACK passes.");
    return;
  }
  const reply = (shape.drops === "to-client") === (from === "client") && shape.drops !== undefined;
  if (reply || shape.fault === "mtu-blackhole") {
    draft.travel(from, to, `The ${from} sends a segment, and it passes.`);
    draft.travel(to, id, shape.fault === "mtu-blackhole" ? "The rule drops each long packet of the answer." : "The rule drops each packet of the answer.", "drop");
  } else draft.travel(from, id, sends, "drop");
  if (shape.fault === "stall") {
    draft.travel(from, to, "The path operates again. The kernel sends the segment again, and it passes.");
    draft.travel(to, from, "The answer comes late.");
    return;
  }
  draft.detect(from);
};

/** The story of a process that holds the reply. */
const held = (draft: Draft, id: string, why: string): void => {
  draft.travel("client", "b-tcp", "The request gets to the kernel of the server.");
  draft.travel("b-tcp", "a-tcp", why, "ACK");
  draft.touched.add(id);
  draft.detect("client");
};

/** The story of a close: a FIN, or a reset for unread data. */
const closed = (draft: Draft, by: string, label: string): void => {
  const { from } = endsOf(draft.shape);
  const start = by === "server" && from === "server" ? "client" : by;
  draft.travel(start, from, label, "FIN");
  draft.set(from === "client" ? "a-tcp" : "b-tcp", "closed");
};

/** The story of the group after its primary has a problem. */
const newRole = (draft: Draft): void => {
  draft.set("member-1", "new");
  draft.hop("call", "member-2", "member-1", "The other members can give the role to a new member.");
  draft.hop("packet", "client", "member-1", "The client finds the new member, and its writes go there.");
};

/** The faults of a group. */
const groupPlay = (draft: Draft): void => {
  const { shape } = draft;
  const cuts = shape.cuts ?? "all";
  const place = shape.role === "replica" ? "member-2" : "server";
  const command = { "planned-failover": "A monitor of the group gets a command for a failover.", "step-down": "The primary gets a command to give its role away.", drain: "The node of the primary gets a command to drain." }[shape.fault as string];
  if (command !== undefined) {
    draft.set("server", "old");
    draft.inject(shape.fault === "planned-failover" ? "member-2" : "server", command);
    if (shape.fault === "drain") draft.travel("server", "client", "The node closes the connection of the client.", "close");
    newRole(draft);
    return;
  }
  if (shape.fault === "freeze-process" || shape.fault === "fin") {
    const end = shape.at === "client" ? "client" : "server";
    draft.set(end, end === "client" || shape.fault === "freeze-process" ? "frozen" : "down");
    draft.inject(end, shape.fault === "fin" ? "The injector stops the process with SIGKILL." : "The injector freezes the process.");
    if (end === "client") {
      draft.travel("server", "a-tcp", "The group sends to the member that does not operate. Only its kernel answers.");
      return;
    }
    if (shape.fault === "fin") closed(draft, "server", "The kernel of the primary closes the connection.");
    else held(draft, "server", HOLDS["freeze-process"]);
    newRole(draft);
    return;
  }
  // a partition: the rules are in the namespace of the part
  if (cuts === "all" || cuts === "group") for (const peer of ["server", "member-1", "member-2"]) if (peer !== place) draft.cut(place, peer);
  if (cuts === "one" || cuts === "one-way") draft.cut("server", "member-1");
  const isolated = shape.role === "replica" ? "member-2" : "server";
  if (cuts === "all" || cuts === "clients" || cuts === "to-clients") {
    const id = draft.filter("ruleset");
    draft.set(id, shape.fault === "rst" ? "rejects" : "drops");
    draft.inject(id, `The injector adds rules for ${cuts === "all" ? "each peer" : "the clients only"}.`);
    if (cuts === "to-clients") {
      draft.travel("client", "server", "The write gets to the primary.");
      draft.travel("server", id, "The rule drops the confirm.", "drop");
    } else draft.travel("client", id, "The client sends a write.", shape.fault === "rst" ? "reject" : "drop");
    draft.detect("client");
  } else {
    draft.inject(isolated, `The injector adds rules for ${cuts === "group" ? "the other members" : "one member"}${cuts === "one-way" ? ", in one direction" : ""}.`);
    draft.travel("client", "server", "The client still gets to the primary.");
  }
  if (cuts === "all" || cuts === "group") {
    if (isolated === "server") newRole(draft);
    else {
      draft.set("member-2", "alone");
      draft.hop("call", "member-2", "member-2", "The member does not see the other members.");
    }
  }
};

/** A pod leaves the rules of each node. A request that comes before the change of the rules still gets its address. */
const leaves = (draft: Draft, act: string): void => {
  const stops = draft.shape.fault !== "cannot-serve";
  draft.inject(stops ? "kubelet" : "server", act);
  draft.set("server", "unready");
  draft.set("slice", "changed");
  draft.hop("call", "kubelet", "server", stops ? "The pod gets SIGTERM." : "The readiness check of the pod fails.", stops ? "SIGTERM" : "not ready");
  draft.travel("client", "server", "The rules still have the address, thus a request can go to this pod.");
  if (stops) draft.hop("call", "slice", "slice", "At the same time, the control plane takes the pod out of the endpoint slice.");
  else draft.hop("call", "kubelet", "slice", "The kubelet reports the state, and the control plane changes the endpoint slice.");
  draft.hop("call", "slice", "agent", "The agent of each node sees the change.");
  draft.touched.add("agent").add("rules");
  draft.hop("call", "agent", "rules", "The agent takes the address out of the rules.");
  toReplica(draft, "The next connection goes to the other replica.");
};

/** A new connection goes to the second replica. It leaves the way at the bridge. */
const toReplica = (draft: Draft, label: string): void => {
  draft.travel("client", "bridge", "The client opens a new connection.");
  draft.hop("packet", "bridge", "replica-2", label);
};

/** The faults of a dependency that the replicas share. */
const redisPlay = (draft: Draft): void => {
  const { fault } = draft.shape;
  draft.travel("client", "server", "The client sends a request.");
  const how: Readonly<Record<string, readonly [state: string, act: string, result: string, verdict: string, cut: boolean]>> = {
    blackhole: ["up", "The injector drops each packet of Redis.", "The command gets no answer. A timer of the replica ends the wait.", "drop", true],
    "peer-gone-without-close": ["down", "The injector drops each packet of Redis, and then Redis stops.", "No FIN gets to the replica. Its socket stays open.", "drop", true],
    rst: ["up", "The injector answers each packet for Redis with a reset.", "The replica gets a reset at once.", "reset", true],
    "freeze-process": ["frozen", "The injector freezes Redis.", "The kernel of Redis sends an ACK, but no answer comes.", "no reply", false],
    latency: ["holds", "The injector delays each packet of Redis.", "The answer comes late.", "late", false],
  };
  const [state, act, result, verdict, cut] = how[fault]!;
  draft.inject("redis", act);
  if (state !== "up") draft.set("redis", state);
  if (cut) {
    draft.cut("server", "redis");
    draft.cut("replica-2", "redis");
  }
  draft.hop("packet", "server", "redis", result, verdict);
  if (fault === "latency") draft.hop("packet", "redis", "server", "The replica gets its answer and sends its reply later.");
  else {
    draft.touched.add("server");
    draft.hop("call", "server", "server", "Each replica needs Redis, thus each one has the same fault.");
  }
};

/** The faults of a cluster. */
const clusterPlay = (draft: Draft): void => {
  const { shape } = draft;
  const { fault } = shape;
  if (shape.at === "redis") return redisPlay(draft);
  const act = LEAVES[fault];
  if (act !== undefined) return leaves(draft, act);
  switch (fault) {
    case "rollout":
      draft.set("redis", "down");
      draft.set("replica-2", "unready");
      draft.bench.links.push(link("kubelet", "replica-2", "call"));
      draft.inject("kubelet", "The Kubernetes API starts a rollout, and Redis is down.");
      draft.hop("packet", "replica-2", "redis", "The new pod asks Redis, and Redis does not answer.", "no reply");
      draft.hop("call", "kubelet", "replica-2", "The readiness check of the new pod fails, thus the pod gets no address in the rules.", "not ready");
      draft.travel("client", "server", "The rollout waits. The old pod still gets the requests.");
      return;
    case "crash":
      draft.set("server", "unready");
      draft.inject("server", "The node stops the process with SIGKILL.");
      draft.travel("client", "b-tcp", "The rules still have the address, thus a request goes to this pod.", "reset");
      draft.travel("b-tcp", "client", "No process listens. The kernel of the pod answers with a reset.", "reset");
      toReplica(draft, "A new connection can get the other replica.");
      return;
    case "liveness-restart":
      draft.set("server", "unready");
      draft.inject("server", "The liveness check of one replica fails.");
      draft.touched.add("kubelet");
      draft.hop("call", "kubelet", "server", "After its threshold, the kubelet stops the container and starts it again.", "restart");
      toReplica(draft, "The other replica gets the new connections.");
      return;
    case "blackhole": {
      insert(draft.bench.way, node("lab-rules", "ruleset", "b"), "before", "b-tcp");
      draft.set("lab-rules", "drops");
      draft.inject("lab-rules", "The injector adds DROP rules in the namespace of the replica.");
      draft.travel("client", "lab-rules", "The client sends a request.", "drop");
      if (shape.mesh === undefined) draft.hop("call", "kubelet", "server", "The kubelet still gets an answer to its check, thus the address stays in the rules.");
      draft.detect("client");
      return;
    }
    case "rst":
      insert(draft.bench.way, node("lab-rules", "ruleset", "b"), "before", "b-tcp");
      draft.set("lab-rules", "rejects");
      draft.inject("lab-rules", "The injector adds a rule that answers with a reset.");
      draft.travel("client", "lab-rules", "The client sends a request.", "reject");
      draft.travel("lab-rules", "client", "The reset ends the connection at once.", "reset");
      return;
    case "zone-loss":
      draft.set("server", "unready");
      draft.cut("kubelet", "slice");
      draft.cut("bridge", "b-tcp");
      draft.inject("server", "The node drops each packet, and its processes freeze.");
      draft.travel("client", "bridge", "The rules still have the address, thus a request goes to the lost node.", "lost");
      draft.touched.add("slice").add("agent");
      draft.hop("call", "slice", "agent", "The control plane gets no sign from the node. After its timer, it removes the address.");
      draft.hop("call", "agent", "rules", "The agent changes the rules of each other node.");
      toReplica(draft, "The other replica gets the new connections.");
      return;
    case "dns-blackhole":
      draft.bench.beside.push(node("dns", "dns-server", undefined));
      draft.bench.links.push(link("client", "dns", "lookup"));
      draft.cut("client", "dns");
      draft.inject("client", "The injector drops each answer of DNS in the namespace of the client.");
      draft.hop("packet", "client", "dns", "The client asks for the address of the Service.");
      draft.hop("packet", "dns", "client", "The server answers, and the rule drops the answer.", "drop");
      draft.hop("call", "client", "client", "With no address, a client cannot open a new connection. An open connection continues.");
      return;
    case "freeze-process":
      draft.touched.add("agent").add("rules");
      draft.set("server", "unready");
      draft.inject("agent", `The injector freezes ${shape.how ?? "the agent of one node"}.`);
      draft.hop("call", "slice", "slice", "A pod leaves, and the endpoint slice changes.");
      draft.hop("call", "slice", "agent", "The agent does not operate, thus the rules stay as they are.", "no change");
      draft.travel("client", "server", "The old rules send a request to the pod that left.");
      return;
    case "cpu-throttle":
      draft.bench.beside.push(node("cgroup", "cgroup", "b"));
      draft.bench.links.push(link("server", "cgroup", "lookup"));
      draft.set("cgroup", "throttled");
      draft.inject("cgroup", "The injector writes a small cpu.max.");
      draft.touched.add("server");
      draft.hop("call", "server", "cgroup", "The tasks of the pod use their quota, and they wait for the next period.", "throttled");
      roundTrip(draft, "The reply comes late.");
      return;
    case "app-stall":
      draft.inject("server", "The injector blocks the event loop of one replica.");
      held(draft, "server", "The program does not read the request. Its kernel sends the ACK.");
      return;
    case "authorization-policy":
      draft.set("mesh-b", "refuses");
      draft.inject("mesh-b", "The mesh gets a policy that denies the clients.");
      draft.travel("client", "mesh-b", "The client makes a call.", "deny");
      draft.travel("mesh-b", "client", "The proxy answers with an error. The program does not see the call.", "error");
      return;
    case "ztunnel-restart":
      draft.set("mesh-a", "closes");
      draft.inject("mesh-a", "The proxy of the node gets SIGTERM, and a new one starts.");
      draft.hop("packet", "mesh-a", "client", "The connections in the old proxy end after its grace.", "close");
      roundTrip(draft, "A new connection goes through the new proxy.");
      return;
    case "certificate-expiry":
      draft.bench.beside.push(node("certificate", "certificate", "a"));
      draft.bench.links.push(link("mesh-a", "certificate", "lookup"));
      draft.set("certificate", "expired");
      draft.hop("call", "certificate", "certificate", "The last date of the certificate goes by. Nothing touches the connection.", "expired");
      roundTrip(draft, "The open connection does not read the certificate again, thus the call gets its reply.");
      return;
    case "idle":
      draft.touched.add("mesh-a").add("mesh-b");
      draft.hop("call", "client", "client", "The client makes no call for a time.");
      if (shape.how === "middlebox") {
        insert(draft.bench.way, node("flows", "conntrack", "b"), "before", "b-tcp");
        draft.set("flows", "forgot");
        draft.travel("mesh-a", "flows", "The proxy sends a PING. A middlebox forgot the idle flow, and it drops the PING.", "drop");
        draft.hop("call", "mesh-a", "mesh-a", "The proxy gets no answer to its PING, and it ends the connection.");
        return;
      }
      draft.travel("mesh-a", "mesh-b", "The proxy sends a PING on the idle connection.", "PING");
      roundTrip(draft, "The next call gets its reply.");
      return;
    default:
      throw new RangeError(`play: a cluster has no story for the fault ${fault}`);
  }
};

/** The faults of a disk. */
const diskPlay = (draft: Draft): void => {
  const power = "The power goes off, and the layer keeps only what a loss of power keeps.";
  const story: Readonly<Record<string, readonly [disk: string, act: string, result: string, verdict: string]>> = {
    "disk-lose-unsynced": ["lost", power, "The write had no fsync, thus the disk does not have it.", "lost"],
    "disk-torn-write": ["torn", power, "Only the first part of the write gets to the disk.", "torn"],
    "disk-fsync-error": ["lost", "The layer fails the next fsync.", "The fsync gives EIO, and the writes before it are gone.", "EIO"],
    "disk-full": ["full", "The layer fails each write.", "The write gives ENOSPC.", "ENOSPC"],
    "disk-slow": ["slow", "The layer adds time to each write and each fsync.", "The write takes more time, and it is complete.", "late"],
  };
  const [disk, act, result, verdict] = story[draft.shape.fault]!;
  draft.set("fuse", "faulty");
  draft.set("disk", disk);
  draft.travel("client", "page-cache", "The program writes. The bytes are in the memory only.", undefined, "call");
  draft.inject("fuse", act);
  draft.travel("page-cache", "disk", result, verdict, "descriptor");
  if (draft.shape.fault === "disk-fsync-error" || draft.shape.fault === "disk-full") draft.travel("disk", "client", "The program gets the error.", "error", "call");
};

/** The faults of a pair of hosts, with or with no hops. */
const pairPlay = (draft: Draft): void => {
  const { shape } = draft;
  const { from, to, socket } = endsOf(shape);
  const proxy = shape.at ?? shape.hops?.findLast((hop) => hop.kind === "proxy")?.name ?? "";
  switch (shape.fault) {
    case "none":
      for (const limit of shape.limits ?? []) draft.set(LIMIT_PARTS[limit], LIMIT_STATES[limit]);
      roundTrip(draft);
      return;
    case "freeze-process":
      draft.set(to, "frozen");
      draft.inject(to, "The injector freezes the process.");
      draft.travel(from, to === "server" ? "b-tcp" : "a-tcp", "The segment gets to the kernel of the other end.");
      draft.travel(to === "server" ? "b-tcp" : "a-tcp", socket, HOLDS["freeze-process"], "ACK");
      draft.detect(from);
      return;
    case "pulses":
      // the service is up again when the store stops: the scene ends in the second freeze
      draft.inject(proxy, "The injector freezes the service for a short time.");
      draft.travel("client", proxy, "The request waits for the end of the freeze.", "wait");
      draft.travel(proxy, "client", "The service continues, and the reply comes.");
      draft.set("server", "frozen");
      draft.hop("call", "server", "server", "Then the injector freezes the store for a short time.", "frozen");
      draft.travel("client", "server", "The request waits in the store.", "wait");
      return;
    case "app-stall":
      draft.set("server", "holds");
      held(draft, "server", HOLDS["app-stall"]);
      return;
    case "fin":
      draft.set(to, "down");
      draft.inject(to, "The injector stops the process with SIGKILL.");
      closed(draft, to, "The kernel closes the socket of the process.");
      return;
    case "server-close":
      draft.set("server", "closes");
      draft.inject("server", "The server gets a command to close the connection.");
      closed(draft, "server", "The server closes the connection.");
      return;
    case "netem": {
      const id = draft.filter("qdisc");
      draft.set(id, "faulty");
      draft.inject(id, `The injector sets a netem queue${shape.how === undefined ? "" : `: ${shape.how}`}.`);
      draft.travel("client", "server", "The client sends a request.");
      draft.travel("server", id, "The queue changes a share of the packets of the answer.", shape.how);
      draft.set("a-tcp", "retransmits");
      draft.travel(id, "client", "TCP repairs the stream, thus the reply comes later.");
      return;
    }
    case "middlebox-forget": {
      const router = shape.hops!.find((hop) => hop.kind === "router")!;
      const form = FORGOT[router.form ?? "none"] ?? FORGOT["none"]!;
      draft.set("flows", "forgot");
      draft.touched.add(router.name);
      draft.hop("call", "flows", "flows", "The flow is idle longer than the timeout of the router.", "forgot");
      draft.travel(from, "flows", form.label, form.verdict);
      if (form.answer) {
        draft.travel("flows", from, "The reset ends the connection.", "reset");
        draft.set(socket, "closed");
      } else draft.detect(from);
      return;
    }
    case "proxy-idle":
      draft.set(proxy, "closes");
      draft.hop("call", proxy, proxy, "The connection is idle for the idle timeout of the proxy.", "timeout");
      draft.travel(proxy, "client", "The proxy closes the connection.", "FIN");
      draft.set("a-tcp", "closed");
      return;
    case "toxic":
      draft.set(proxy, "faulty");
      draft.inject(proxy, `The injector adds a toxic${shape.how === undefined ? "" : `: ${shape.how}`}.`);
      draft.travel("client", "server", "The client sends a request.");
      draft.travel("server", proxy, "The reply gets to the proxy.");
      draft.travel(proxy, "client", "The toxic changes the bytes on their way to the client.", shape.how);
      return;
    case "hop-event":
      draft.set(proxy, shape.how === "stops" ? "closes" : shape.how === "waits" ? "holds" : "reloads");
      draft.inject(proxy, { stops: "The proxy gets a signal to stop.", waits: "The proxy gets an order to wait.", reloads: "The proxy reads its configuration again." }[shape.how ?? "reloads"]!);
      if (shape.how === "stops") {
        draft.travel(proxy, "client", "The exit of the proxy closes the connection.", "FIN");
        draft.set("a-tcp", "closed");
      } else if (shape.how === "waits") {
        draft.travel("client", proxy, "The request waits in the proxy.", "wait");
        draft.detect("client");
      } else roundTrip(draft, "The connection continues.");
      return;
    default:
      filtered(draft);
  }
};

/** The fault of a fabric: one router is silent. */
const fabricPlay = (draft: Draft): void => {
  if (draft.shape.fault === "none") return roundTrip(draft);
  if (draft.shape.fault !== "silence") return pairPlay(draft);
  draft.set("spine-1", "silent");
  draft.inject("spine-1", "One commit makes the router drop each packet.");
  draft.travel("client", "spine-1", "The routes still go through this router.", "lost");
  draft.touched.add("leaf-1");
  draft.hop("call", "leaf-1", "leaf-1", "The leaf gets no message from its neighbour. After its timer, it moves its routes.", "timer");
  draft.hop("packet", "leaf-1", "spine-2", "The kernel of the client sends the segment again, and it takes the new route.");
  draft.hop("packet", "spine-2", "leaf-2", "The segment passes.");
};

/** This function gives the scene, the story and the touched parts of a shape. */
export const play = (shape: LabShape): Play => {
  if (shape.lab === "disk") {
    const draft = new Draft(shape, diskBench());
    diskPlay(draft);
    return draft.done();
  }
  if (shape.lab === "cluster") {
    const draft = new Draft(shape, clusterBench(shape));
    clusterPlay(draft);
    return draft.done();
  }
  const draft = new Draft(shape, pairBench(shape));
  if (shape.lab === "fabric") fabricPlay(draft);
  else if (shape.lab === "group" && shape.fault !== "none") groupPlay(draft);
  else pairPlay(draft);
  return draft.done();
};

const NAT = [{ name: "nat", kind: "router", form: "reset-next" }] as const;
const PROXY = [{ name: "proxy", kind: "proxy" }] as const;

/** One shape for each fault alone, thus each fault has a visual with no cell. */
export const FAULT_SHAPES: Readonly<Record<FaultId, LabShape>> = Object.fromEntries(
  (Object.keys(FAULTS) as FaultId[]).map((fault): [FaultId, LabShape] => {
    if (fault.startsWith("disk-")) return [fault, { lab: "disk", fault }];
    const own: Partial<Record<FaultId, LabShape>> = {
      simplex: { lab: "pair", fault, drops: "to-client" },
      netem: { lab: "pair", fault, how: "loss" },
      "fin-ack": { lab: "pair", fault, at: "client" },
      "middlebox-forget": { lab: "pair", fault, hops: NAT },
      "proxy-idle": { lab: "pair", fault, hops: PROXY },
      toxic: { lab: "pair", fault, hops: PROXY, how: "latency" },
      "hop-event": { lab: "pair", fault, hops: PROXY, how: "stops" },
      pulses: { lab: "pair", fault, hops: PROXY },
      partition: { lab: "group", fault, cuts: "group" },
      "planned-failover": { lab: "group", fault },
      "step-down": { lab: "group", fault },
      drain: { lab: "group", fault },
      "freeze-process": { lab: "pair", fault, detector: "program" },
      "app-stall": { lab: "pair", fault, detector: "program" },
      silence: { lab: "fabric", fault },
      "peer-gone-without-close": { lab: "cluster", fault, at: "redis", redis: true },
      latency: { lab: "cluster", fault, at: "redis", redis: true },
      rollout: { lab: "cluster", fault, redis: true },
      "authorization-policy": { lab: "cluster", fault, mesh: "sidecar" },
      idle: { lab: "cluster", fault, mesh: "ambient" },
      "ztunnel-restart": { lab: "cluster", fault, mesh: "ambient" },
      "certificate-expiry": { lab: "cluster", fault, mesh: "ambient" },
    };
    const cluster: ReadonlySet<FaultId> = new Set(["pod-deletion", "rolling-update", "node-drain", "scale-in", "crash", "liveness-restart", "cpu-throttle", "cannot-serve", "zone-loss", "dns-blackhole"]);
    return [fault, own[fault] ?? { lab: cluster.has(fault) ? "cluster" : "pair", fault }];
  }),
) as Record<FaultId, LabShape>;

/** The scene of each fault alone, for the gauge. */
export const FAULT_SCENES: readonly Scene[] = (Object.keys(FAULT_SHAPES) as FaultId[]).map((fault) => ({ ...play(FAULT_SHAPES[fault]).scene, id: `fault-${fault}` }));
