/**
 * One connect, from the local port of the client to the accept of the server. The counts of the two queues and of the
 * ports come from the laws of `@mark1russell7/automata`. The times of the retries are on the lenses of the lab.
 */
import { acceptQueueHeld, acceptQueueLimit } from "@mark1russell7/automata";
import type { PartFact } from "./part.ts";
import type { Scene, SceneNode } from "./scene.ts";
import { inSequence, type Step, type Story } from "./story.ts";

export interface ConnectSettings {
  /** the ports of `ip_local_port_range` */
  readonly ports: number;
  /** the ports that connections to the same destination hold, also in TIME_WAIT */
  readonly used: number;
  readonly backlog: number;
  readonly somaxconn: number;
  /** the connections in the accept queue when the SYN arrives */
  readonly waiting: number;
  /** the connections that enter the accept queue between the SYN and the last ACK */
  readonly joined: number;
  /** `tcp_abort_on_overflow` */
  readonly abort: boolean;
}

export const CONNECT_DEFAULTS: ConnectSettings = { ports: 28_232, used: 100, backlog: 128, somaxconn: 4096, waiting: 0, joined: 0, abort: false };

export const CONNECT_PRESETS: ReadonlyArray<{ readonly id: string; readonly label: string; readonly settings: Partial<ConnectSettings> }> = [
  { id: "accepted", label: "A connect", settings: {} },
  { id: "ports", label: "No free port", settings: { used: 28_232 } },
  { id: "syn", label: "The SYN meets a full queue", settings: { waiting: 129 } },
  { id: "ack", label: "The last ACK meets a full queue", settings: { waiting: 128, joined: 1 } },
  { id: "abort", label: "The same, with a reset", settings: { waiting: 128, joined: 1, abort: true } },
];

export type ConnectEnd = "accepted" | "no port" | "syn dropped" | "ack dropped" | "reset";

/** This function gives the end of a connect. */
export const connectEnd = (settings: ConnectSettings): ConnectEnd => {
  const { ports, used, backlog, somaxconn, waiting, joined, abort } = settings;
  if (used >= ports) return "no port";
  const held = acceptQueueHeld(backlog, somaxconn);
  if (waiting >= held) return "syn dropped";
  if (waiting + joined >= held) return abort ? "reset" : "ack dropped";
  return "accepted";
};

const ENDS: Readonly<Record<ConnectEnd, string>> = {
  accepted: "The connection waits in the accept queue until the server calls accept.",
  "no port": "Each local port has a connection to this destination, thus connect fails with EADDRNOTAVAIL. No packet leaves the client.",
  "syn dropped": "The accept queue is full, thus the server drops the SYN. The client sends it again, and it knows no reason.",
  "ack dropped": "The queue filled after the SYN. The client has a connection, but the server dropped the last ACK and sends its SYN-ACK again.",
  reset: "The queue filled after the SYN. The server sends a reset, thus the client gets ECONNRESET.",
};

const PAGE = { text: "The settings of this page" };
const LAW = { text: "The laws of this site, `@mark1russell7/automata`" };

/** This function gives the scene and the story of one connect. The client is the left half, and the server is the right half. */
export const connectOf = (settings: ConnectSettings): { readonly scene: Scene; readonly story: Story; readonly end: ConnectEnd } => {
  const end = connectEnd(settings);
  const limit = acceptQueueLimit(settings.backlog, settings.somaxconn);
  const fact = (label: string, value: number, source: PartFact["source"]): PartFact => ({ label, value: value.toLocaleString("en-US"), source });
  const node = (id: string, part: string, side: "a" | "b", more: Partial<SceneNode> = {}): SceneNode => ({ id, part, side, ...more });
  const scene: Scene = {
    id: "connect",
    title: "One connect, from the client to the accept queue of the server",
    kind: "sample",
    nodes: [
      node("client", "program", "a", { label: "Client" }),
      node("server", "program", "b", { label: "Server" }),
      node("ports", "port-range", "a", { state: end === "no port" ? "used" : "free", facts: [fact("Ports of the range", settings.ports, PAGE), fact("Ports to this destination", settings.used, PAGE)] }),
      node("tcp-a", "tcp", "a", { label: "TCP, client", state: end === "no port" || end === "reset" ? "closed" : end === "syn dropped" ? "retransmits" : "established" }),
      node("listener", "listener", "b"),
      node("syn-queue", "syn-queue", "b", { state: end === "ack dropped" ? "waits" : "up" }),
      node("accept-queue", "accept-queue", "b", {
        state: end === "accepted" || end === "no port" ? "up" : "full",
        facts: [fact("Its limit", limit, LAW), fact("Connections that it holds", limit + 1, LAW), fact("Connections at the last packet", settings.waiting + (end === "syn dropped" ? 0 : settings.joined), PAGE)],
      }),
      node("epoll", "epoll", "b", { state: end === "accepted" ? "ready" : "waits" }),
      { id: "cable", part: "cable" },
    ],
    links: [
      { from: "client", to: "ports", kind: "lookup" },
      { from: "client", to: "tcp-a", kind: "call" },
      { from: "ports", to: "tcp-a", kind: "call" },
      { from: "tcp-a", to: "cable", kind: "wire" },
      { from: "cable", to: "listener", kind: "wire" },
      { from: "listener", to: "syn-queue", kind: "call" },
      { from: "listener", to: "accept-queue", kind: "call" },
      { from: "syn-queue", to: "accept-queue", kind: "call" },
      { from: "accept-queue", to: "epoll", kind: "call" },
      { from: "epoll", to: "server", kind: "call" },
      { from: "server", to: "accept-queue", kind: "call" },
    ],
  };
  const step = (from: string, to: string, label: string, more: Partial<Step> = {}): Step => ({ token: "packet", from, to, label, takes: 0, ...more });
  const steps: Step[] = [step("client", "ports", "The program calls connect, and the kernel looks for a free local port.", { token: "call", ...(end === "no port" ? { verdict: "EADDRNOTAVAIL" } : {}) })];
  if (end !== "no port") {
    steps.push(step("ports", "tcp-a", "TCP takes the port."), step("tcp-a", "listener", "The client sends a SYN.", { via: ["cable"] }));
    if (end === "syn dropped") steps.push(step("listener", "accept-queue", "The listener looks at the accept queue first. It is full.", { verdict: "drops the SYN" }), step("tcp-a", "listener", "The client sends the SYN again.", { via: ["cable"], verdict: "drops the SYN" }));
    else {
      steps.push(step("listener", "syn-queue", "The listener keeps a small record of the request."), step("listener", "tcp-a", "The server sends a SYN-ACK.", { via: ["cable"] }), step("tcp-a", "listener", "The client is ESTABLISHED, and it sends the last ACK.", { via: ["cable"] }));
      if (end === "accepted") {
        steps.push(
          step("syn-queue", "accept-queue", "The connection goes into the accept queue."),
          step("accept-queue", "epoll", "The listener has news.", { token: "call" }),
          step("epoll", "server", "epoll_wait returns.", { token: "call" }),
          step("server", "accept-queue", "The program calls accept and gets the socket.", { token: "call" }),
        );
      } else {
        steps.push(step("syn-queue", "accept-queue", "The accept queue filled after the SYN.", { verdict: end === "reset" ? "sends a reset" : "drops the ACK" }));
        steps.push(step("listener", "tcp-a", end === "reset" ? "The reset ends the connection." : "The server sends its SYN-ACK again.", { via: ["cable"] }));
      }
    }
  }
  return { scene, story: { headline: ENDS[end], hops: inSequence(steps) }, end };
};
