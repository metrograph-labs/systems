/**
 * The whole path of one connection: the model behind the page `lab/path`. A client touches its memory and
 * takes a local port, and its handshake meets the accept queue of the target. Its request waits behind a
 * burst in front of the NIC, and then it meets a fault. Each part is a stage (`./lens.ts`) with the lenses
 * of its own page. The pages are the memory, the port range, the accept queue, the egress queue and the path
 * of one request. Each stage starts at the exit of the stage before it.
 *
 * The page follows one connection:
 *
 * - In the memory, the client is the first program of its cgroup. It connects when the programs have their
 *   memory. A kill of the client ends the story.
 * - In the port range, it is the first connect that gets EADDRNOTAVAIL. With no error, it is a connect
 *   that gets a port at 0 s.
 * - In the accept queue, it is the first connect whose SYN or final ACK overflows. With no overflow,
 *   it is the first new connect, and it is connected after one round trip.
 * - In front of the NIC, a burst of datagrams of the same host is before the request. The request goes to the
 *   wire after the last frame of the burst. The model adds no frame for the request, and a drop of the burst
 *   does not end the connection.
 * - The request starts then, and the fault starts with it.
 *
 * The client sends its request at once when it is connected. Thus the send of the accept queue comes
 * from the request: a request in flight sends at once, and an idle connection sends nothing.
 */
import { convert, quantity, valueIn, type Quantity } from "@mark1russell7/quantity";
import { bandOf, controlsOf, memo, sayBand, sequence, type Band, type Exit, type Lane, type Stage, type Staged } from "./lens.ts";
import { EGRESS_DEFAULTS, EGRESS_LENSES, egressModel, sec as egressTime, type EgressLaneId, type EgressSettings } from "./lenses/egress.ts";
import { MEMORY_DEFAULTS, MEMORY_LENSES, memoryModel, sec as memoryTime, type MemoryLaneId, type MemorySettings } from "./lenses/memory.ts";
import { QUEUE_DEFAULTS, QUEUE_LENSES, queueModel, type QueueLaneId, type QueueSettings } from "./lenses/accept-queue.ts";
import { PORT_DEFAULTS, PORT_LENSES, portModel, type PortLaneId, type PortSettings } from "./lenses/ports.ts";
import { ms, s } from "./path.ts";
import { DEFAULTS, LENSES, layerName, requestPath, type LayerId, type Settings } from "./request.ts";

/** The settings of the whole path: one value for each knob of each lens. A knob with one name in two lenses is one value. */
export type WholeSettings = Settings & MemorySettings & PortSettings & QueueSettings & EgressSettings;
export type WholeLaneId = LayerId | MemoryLaneId | PortLaneId | QueueLaneId | EgressLaneId;
export type StageId = "memory" | "ports" | "queue" | "nic" | "request";

/** The knobs that the whole path sets from other knobs. The send of the client comes from the request, thus the page shows no control for it. */
export const LINKED_KNOBS: ReadonlySet<string> = new Set(["send", "sendAt"]);

/** This function gives the settings of each stage. The client sends at once when the request is in flight, and it sends nothing on an idle connection. */
export const linked = memo((settings: WholeSettings): WholeSettings => ({ ...settings, send: settings.inFlight ? "connected" : "never" }));

/**
 * These are the defaults of Linux. They give a port from the whole range, a queue with room, and a request
 * with a deadline behind a black hole. The client connects each 10 ms. At the 1 ms of the page of the port range,
 * the range runs out in 28 s, before TIME_WAIT frees the first port.
 *
 * The client fits in its container, because the kernel takes page cache back. The burst in front of its request
 * comes from the page of the egress queue. It is 40 full frames into a pfifo, with a link of 1 Gbit/s.
 */
export const WHOLE_DEFAULTS: WholeSettings = {
  ...MEMORY_DEFAULTS,
  ...EGRESS_DEFAULTS,
  ...PORT_DEFAULTS,
  ...QUEUE_DEFAULTS,
  ...DEFAULTS,
  programs: [{ name: "the client", size: quantity(150, "MiB"), adj: 0 }],
  pace: quantity(1000, "MiB/s"),
  connectGap: ms(10),
  queued: 0,
  connections: 1,
  send: "connected",
  qdisc: "pfifo",
  train: [{ at: ms(0), frames: 40, payload: quantity(1472, "B") }],
  rate: EGRESS_DEFAULTS.rate,
};

// ---------------------------------------------------------------------------------------------
// the exits
// ---------------------------------------------------------------------------------------------

const ZERO_BAND = bandOf(s(0));
const at = (time: number, band: Band | null): Band => band ?? bandOf(s(time));

/** The exit of the memory: the programs of the cgroup have their memory, or the OOM killer takes the client. A kill of a different program does not end the story. */
export const memoryExit = (settings: WholeSettings): Exit => {
  const { kills, sleeps, end } = memoryModel(settings);
  const kill = kills.find((each) => each.victim === null || each.victim === 0);
  if (kill !== undefined) return { kind: "end", at: bandOf(memoryTime(kill.t)), label: "The OOM killer takes the client" };
  return { kind: "pass", at: bandOf(memoryTime(end)), label: sleeps.length === 0 ? "The client has its memory" : "The client has its memory after its sleeps" };
};

/** The exit of the port range: the connect gets a port at once, or the connect gets EADDRNOTAVAIL. */
export const portExit = (settings: WholeSettings): Exit => {
  const { error } = portModel(settings);
  return error === null ? { kind: "pass", at: ZERO_BAND, label: "The connect gets a port" } : { kind: "end", at: error, label: "The connect gets EADDRNOTAVAIL" };
};

/** The exit of the accept queue: the connection holds a place, or its SYN, its reset or its silence ends it. */
export const queueExit = (settings: WholeSettings): Exit => {
  const { first, syn, ack } = queueModel(settings);
  if (first === null) return { kind: "pass", at: bandOf(convert(settings.rtt, "s")), label: "The connect finds a place" };
  if (first.what === "syn" && syn !== null) {
    const when = at(syn.end.at, syn.end.band);
    return syn.end.kind === "timeout"
      ? { kind: "end", at: when, label: `Connect ${syn.connection} gets ETIMEDOUT` }
      : { kind: "pass", at: when, label: `A later SYN of connect ${syn.connection} finds a place` };
  }
  if (ack === null) throw new Error("an overflow of a final ACK with no story");
  const { end } = ack;
  if (end.kind === "connected" && end.at !== null) return { kind: "pass", at: at(end.at, end.band), label: `Connect ${ack.connection} finds a place after the accept` };
  if (end.kind === "reset" && end.at !== null) return { kind: "end", at: at(end.at, end.band), label: `Connect ${ack.connection} gets ECONNRESET` };
  return { kind: "end", at: null, label: `Connect ${ack.connection} stays connected to nothing` };
};

/** The exit of the egress queue: the last frame of the burst leaves, and the wire is free for the request. A drop of the burst does not end the connection. */
export const nicExit = (settings: WholeSettings): Exit => {
  const { drain, end } = egressModel(settings);
  return drain === null ? { kind: "pass", at: bandOf(egressTime(end)), label: "No frame of the burst leaves" } : { kind: "pass", at: bandOf(egressTime(drain)), label: "The last frame of the burst leaves" };
};

/** The exit of the request: the reply comes after a partition, a layer knows first, or no layer finds the fault. */
export const requestExit = (settings: WholeSettings): Exit => {
  const result = requestPath(settings);
  const program = result.layers.find((layer) => layer.id === "process");
  if (settings.fault === "partition" && program?.verdict === "recovers" && program.band !== null) return { kind: "pass", at: program.band, label: "The reply comes" };
  if (result.first === null) return { kind: "end", at: null, label: "No layer finds the fault" };
  return { kind: "end", at: result.first.band, label: `${layerName(result.first.layer)} knows first` };
};

/** The five stages of one connection, in their order. */
export const STAGES: ReadonlyArray<Stage<WholeSettings, WholeLaneId>> = [
  { id: "memory", title: "The memory of the client", short: "Memory", lenses: [MEMORY_LENSES.programs, MEMORY_LENSES.cache, MEMORY_LENSES.throttle, MEMORY_LENSES.pressure, MEMORY_LENSES.oom], exit: memoryExit },
  { id: "ports", title: "The port of the client", short: "Port", lenses: [PORT_LENSES.search, PORT_LENSES.hold], exit: portExit },
  { id: "queue", title: "The accept queue", short: "Queue", lenses: [QUEUE_LENSES.queue, QUEUE_LENSES.syn, QUEUE_LENSES.ack], exit: queueExit },
  { id: "nic", title: "The queue in front of the NIC", short: "NIC", lenses: [EGRESS_LENSES.program, EGRESS_LENSES.qdisc, EGRESS_LENSES.ring, EGRESS_LENSES.device], exit: nicExit },
  { id: "request", title: "The request and the fault", short: "Request", lenses: LENSES, exit: requestExit },
];

// ---------------------------------------------------------------------------------------------
// the whole path
// ---------------------------------------------------------------------------------------------

export interface WholeResult {
  readonly stages: ReadonlyArray<Staged<WholeSettings, WholeLaneId>>;
  /** the lanes of each stage that the connection reaches, on the whole timeline */
  readonly lanes: ReadonlyArray<Lane<WholeLaneId>>;
  /** the fault on the whole timeline, from the start of the request, or null when the connection does not reach the request */
  readonly fault: { readonly start: Quantity; readonly end: Quantity | null } | null;
  /** the lane that acts first in each stage, by the id of the stage */
  readonly first: Readonly<Record<StageId, WholeLaneId | null>>;
  /** one or two sentences that tell how the connection ends */
  readonly headline: string;
}

/** This function computes the whole path of one connection for the settings. */
export const wholePath = memo((settings: WholeSettings): WholeResult => {
  const linkedSettings = linked(settings);
  const stages = sequence(STAGES, linkedSettings);
  const [memory, ports, queue, nic, request] = stages;
  if (memory === undefined || ports === undefined || queue === undefined || nic === undefined || request === undefined) throw new Error("the whole path has five stages");
  const path = requestPath(linkedSettings);
  const start = request.start === null ? null : request.start.low;
  const fault = start === null ? null : { start, end: path.heal === null ? null : quantity(valueIn(start, "s") + valueIn(path.heal, "s"), "s") };
  const detects = (staged: Staged<WholeSettings, WholeLaneId>): WholeLaneId | null => staged.own.find((lane) => lane.verdict === "detects")?.id ?? null;
  const first = { memory: detects(memory), ports: detects(ports), queue: detects(queue), nic: detects(nic), request: path.first?.layer ?? null };
  let headline: string;
  if (memory.exit?.kind === "end") {
    headline = `${memory.exit.label}${memory.exit.at === null ? "" : ` at ${sayBand(memory.exit.at)}`}. The client opens no connection.`;
  } else if (ports.exit?.kind === "end") {
    headline = `${ports.exit.label} at ${ports.exit.at === null ? "an unknown time" : sayBand(ports.exit.at)}. The connection never reaches the target.`;
  } else if (queue.exit?.kind === "end") {
    headline = `${queue.exit.label}${queue.exit.at === null ? "" : ` at ${sayBand(queue.exit.at)}`}. The request never starts.`;
  } else {
    // an idle connection sends no request, thus only its connection is ready
    const ready = settings.inFlight ? "The request goes to the wire" : "The connection is ready";
    headline = `${ready} at ${request.start === null ? "an unknown time" : sayBand(request.start)}, and the fault starts then. From the fault: ${path.headline}`;
  }
  return { stages, lanes: stages.flatMap((staged) => staged.lanes), fault, first, headline };
});

/**
 * This function gives the knobs of each card: each knob once, on the first card that shows it, and no knob that the path
 * sets. A lens with no lane in a reached stage has no card. Its knobs go to the next card that reads them. For example,
 * the rate of the link goes from the ring to the NIC when the qdisc has no ring behind it.
 */
export const cardKnobs = (result: WholeResult): ReadonlyMap<string, ReadonlyArray<keyof WholeSettings & string>> => {
  const cards = result.stages.flatMap(({ stage, start, own }) => (start === null ? stage.lenses : stage.lenses.filter((lens) => own.some((lane) => lane.id === lens.id))));
  return new Map([...controlsOf(cards)].map(([id, knobs]) => [id, knobs.filter((knob) => !LINKED_KNOBS.has(knob))]));
};

// ---------------------------------------------------------------------------------------------
// the presets
// ---------------------------------------------------------------------------------------------

export interface WholePreset {
  readonly id: string;
  readonly label: string;
  /** one sentence: what the preset shows */
  readonly note: string;
  readonly settings: WholeSettings;
}

/** a full queue of a backlog of 4 and a burst of three connects: the settings of the cell AQ.5 */
const FULL = { backlog: 4, queued: 4, connections: 3, arrival: "once" } as const;

export const WHOLE_PRESETS: readonly WholePreset[] = [
  { id: "defaults", label: "Linux defaults", note: "A client that fits in its container, a port from the whole range, a queue with room, and a burst of 40 frames at the NIC. The call has a deadline of 10 s behind a black hole.", settings: WHOLE_DEFAULTS },
  {
    id: "oom",
    label: "OOM kill",
    note: "The client needs 250 MiB, and its container has 200 MiB. The throttle of memory.high at 180 MiB comes first, and then the OOM killer. The story ends in the memory.",
    settings: { ...WHOLE_DEFAULTS, programs: [{ name: "the client", size: quantity(250, "MiB"), adj: 0 }], memoryHigh: quantity(180, "MiB") },
  },
  {
    id: "ports",
    label: "No port",
    note: "Each connection stays open, thus a range of 16 ports runs out. The story ends at the port.",
    settings: { ...WHOLE_DEFAULTS, portRange: 16, close: "open" },
  },
  {
    id: "syn",
    label: "SYN drop",
    note: "The queue is full before the connect, and the program does not accept. The SYN ladder ends the connect.",
    settings: { ...WHOLE_DEFAULTS, backlog: 1, queued: 2, connections: 1 },
  },
  {
    id: "abort",
    label: "Reset",
    note: "The final ACK finds a full queue, and tcp_abort_on_overflow 1 sends a reset.",
    settings: { ...WHOLE_DEFAULTS, ...FULL, abort: true },
  },
  {
    id: "drain",
    label: "Drain",
    note: "The final ACK finds a full queue, and the program accepts at 2.5 s. The request starts after the accept.",
    settings: { ...WHOLE_DEFAULTS, ...FULL, accept: true, acceptAt: ms(2500) },
  },
  {
    id: "nic",
    label: "Slow queue",
    note: "A burst of 20 frames meets a qdisc at 1 Mbit/s with room for 10, as in the cell EQ.2. Ten frames drop, and the request waits behind the others.",
    settings: { ...WHOLE_DEFAULTS, qdisc: "netem", shapeRate: quantity(1, "Mbit/s"), packetLimit: 10, train: [{ at: ms(0), frames: 20, payload: quantity(1472, "B") }] },
  },
  {
    id: "partition",
    label: "Drain and partition",
    note: "The connection finds a place after the accept, and a partition of 3.5 s starts with its request.",
    settings: { ...WHOLE_DEFAULTS, ...FULL, accept: true, acceptAt: ms(2500), fault: "partition", heal: s(3.5) },
  },
];
