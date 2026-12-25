/** The faults of the labs, in plain words: who puts each fault in, and what it does. The ids are the names of the harness, of kind and of the disk tier. */

export interface FaultRecord {
  readonly title: string;
  /** the tool that puts the fault in, or "nothing" for a fault that a part makes itself */
  readonly by: string;
  readonly what: string;
}

export const FAULTS = {
  blackhole: { title: "A black hole", by: "two DROP rules in one namespace", what: "Each packet goes away with no answer. Only a timer can find it." },
  "freeze-process": { title: "A frozen process", by: "the freezer of the cgroup, or SIGSTOP", what: "The process stops, and its kernel continues. Thus the peer still gets ACKs." },
  rst: { title: "A reset", by: "a REJECT rule with a TCP reset", what: "The next segment gets a reset, thus the sender knows at once." },
  stall: { title: "A short black hole", by: "two DROP rules, with a time", what: "The path drops each packet for a time, and then it operates again." },
  fin: { title: "A stopped process", by: "SIGKILL", what: "The process is gone. Its kernel closes each socket with a FIN, or with a reset for unread data." },
  unreachable: { title: "An ICMP unreachable", by: "a REJECT rule with an ICMP answer", what: "Each segment gets an ICMP error. An open connection keeps it as a soft error and sends again." },
  simplex: { title: "A one-way black hole", by: "one DROP rule", what: "One direction loses each packet, and the other direction operates." },
  "mtu-blackhole": { title: "A black hole for long packets", by: "a DROP rule with a length", what: "Short packets pass. Each long packet goes away with no answer." },
  netem: { title: "A bad link", by: "a netem queue", what: "The queue loses, copies, mixes or damages a share of the packets." },
  "fin-ack": { title: "A lost ACK of a FIN", by: "one DROP rule for one packet", what: "The kernel sends its FIN again, thus the socket stays open longer." },
  "middlebox-forget": { title: "A router that forgets", by: "nothing: the router does it", what: "A router with NAT drops the record of an idle flow. The next packet of the flow finds no record." },
  "proxy-idle": { title: "A proxy that closes an idle connection", by: "nothing: the proxy does it", what: "The idle timeout of the proxy fires, and the proxy closes the connection." },
  toxic: { title: "A toxic of Toxiproxy", by: "the HTTP API of Toxiproxy", what: "The proxy delays, cuts, limits or stops the bytes of one direction." },
  "server-close": { title: "A server that closes the connection", by: "a command of the server", what: "The server closes the connection of one client and continues to operate." },
  partition: { title: "A partition", by: "DROP rules for some peers", what: "One part of a group does not get the packets of some of its peers." },
  "planned-failover": { title: "A planned failover", by: "a command to the group", what: "The group gives the role to another member, with no fault." },
  "app-stall": { title: "A stalled program", by: "a request that holds the reply", what: "The program is busy and does not answer, while its kernel stays up." },
  "step-down": { title: "A step-down", by: "a command to the primary", what: "The primary gives its role away, and the group elects a new one." },
  drain: { title: "A drain", by: "a command to one node", what: "The node closes its client connections and moves its roles to other nodes." },
  "hop-event": { title: "An event at a proxy", by: "a signal, a console command or a new file", what: "The proxy reads its configuration again, waits or stops." },
  pulses: { title: "A chaos schedule", by: "SIGSTOP and SIGCONT at seeded times", what: "Each program of the path stops for a short time in turn. A request in a freeze waits for its end." },
  silence: { title: "A silent router", by: "one commit on the router", what: "The router drops each packet, and its links stay up. The routes move only after a timer." },
  none: { title: "No fault", by: "nothing", what: "The cell measures the path or a limit of the kernel." },
  "pod-deletion": { title: "A deleted pod", by: "the Kubernetes API", what: "The pod gets SIGTERM while each node still removes its address from the rules." },
  "rolling-update": { title: "A rolling update", by: "the Kubernetes API", what: "New pods replace the old pods in turn. Each old pod leaves as a deleted pod does." },
  "node-drain": { title: "A drain of a node", by: "the Kubernetes API", what: "Each pod of one node leaves, and the scheduler puts new pods on other nodes." },
  "scale-in": { title: "A scale-in", by: "the Kubernetes API", what: "The count of the replicas goes down, thus a pod leaves." },
  crash: { title: "A crash", by: "SIGKILL from the node", what: "The process is gone with no shutdown. The rules still send requests to its address." },
  "liveness-restart": { title: "A restart by the kubelet", by: "a liveness check that fails", what: "The kubelet stops the container and starts it again." },
  "peer-gone-without-close": { title: "A peer that goes away with no close", by: "DROP rules, then a stop", what: "No FIN and no reset gets to the client. Its socket stays open." },
  rollout: { title: "A rollout while Redis is down", by: "the Kubernetes API", what: "New pods start, and their check of Redis fails. Thus they do not become ready." },
  "cpu-throttle": { title: "A throttled pod", by: "a small cpu.max", what: "The cgroup uses its quota, and its tasks wait for the next period." },
  "authorization-policy": { title: "A policy that denies the clients", by: "a policy of the mesh", what: "The proxy of the server refuses each call before the program sees it." },
  idle: { title: "An idle time", by: "clients that stop their calls", what: "No call comes for a time. A keepalive or a middlebox acts on the idle connection." },
  "ztunnel-restart": { title: "A restart of the node proxy", by: "the Kubernetes API", what: "The proxy of the node stops with its grace, and the connections in it end." },
  "certificate-expiry": { title: "A certificate that expires", by: "nothing: the time goes on", what: "The certificate gets old while a connection is open. No act touches the connection." },
  "cannot-serve": { title: "A replica that cannot serve", by: "a flag file in one pod", what: "Its readiness check fails, thus its address leaves the rules." },
  "zone-loss": { title: "A lost zone", by: "DROP rules on the node, and a frozen node", what: "A node with its kubelet goes away. The control plane finds it by a timer." },
  latency: { title: "A slow dependency", by: "a netem queue with a delay", what: "Each reply of Redis comes later, but it comes." },
  "dns-blackhole": { title: "Lost answers of DNS", by: "a DROP rule for the answers", what: "The DNS server answers, but no answer gets to the client." },
  "disk-lose-unsynced": { title: "Lost writes", by: "LazyFS, as at a loss of power", what: "Each write after the last fsync is gone." },
  "disk-torn-write": { title: "A torn write", by: "LazyFS, as at a loss of power", what: "Only the first part of one write is on the disk." },
  "disk-fsync-error": { title: "An fsync that fails", by: "faultfs", what: "The fsync gives an error, and the writes before it are lost." },
  "disk-full": { title: "A full disk", by: "faultfs", what: "Each write gives the error ENOSPC." },
  "disk-slow": { title: "A slow disk", by: "faultfs", what: "Each write and each fsync takes more time." },
} as const satisfies Readonly<Record<string, FaultRecord>>;

export type FaultId = keyof typeof FAULTS;

/** This function tells if a text is the id of a fault. */
export const isFault = (id: string): id is FaultId => Object.hasOwn(FAULTS, id);
