/**
 * The laws of the path between the memory of a program and a network card. They give the time of PCIe, the steps of one
 * send and of one receive, and the receive ring with the coalescing of its interrupts.
 *
 * The costs of a step are inputs. Each machine has its own costs, thus this package has no default for them. A time is
 * in nanoseconds, and a rate is in bytes per second.
 */
import { NSEC_PER_SEC, ceilDiv, count, positive, safe } from "./whole.ts";

// ---------------------------------------------------------------------------------------------
// PCIe
// ---------------------------------------------------------------------------------------------

/** A PCIe link: its generation, its lanes and the largest payload of one packet, in bytes. */
export interface PcieLink {
  readonly generation: 1 | 2 | 3 | 4 | 5;
  readonly lanes: number;
  readonly payload: number;
}

/** The transfers of one lane in one second. The generations 1 and 2 use 8b/10b, and the later ones use 128b/130b. */
const TRANSFERS: Readonly<Record<PcieLink["generation"], bigint>> = { 1: 2_500_000_000n, 2: 5_000_000_000n, 3: 8_000_000_000n, 4: 16_000_000_000n, 5: 32_000_000_000n };

/**
 * The bytes that PCIe adds to each packet with a payload. A write has 24 bytes and the reply of a read has 20 bytes
 * (Neugebauer and others, "Understanding PCIe performance for end host networking", SIGCOMM 2018, section 3).
 */
const HEADER = { write: 24n, read: 20n } as const;

/** This function gives the rate of a PCIe link in one direction, before the headers. Generation 3 with 8 lanes gives 7,876,923,076 bytes per second. */
export const pcieRate = (link: PcieLink): number => {
  const [data, line] = link.generation < 3 ? [8n, 10n] : [128n, 130n];
  return safe((TRANSFERS[link.generation] * positive(link.lanes, "the lanes") * data) / (line * 8n), "the rate");
};

/** This function gives the time that the packets of a DMA transfer take on the link. A read has also the round trip of its request, which is a cost of the machine. */
export const pcieTime = (bytes: number, link: PcieLink, kind: "read" | "write"): number => {
  const length = count(bytes, "the length");
  const packets = ceilDiv(length, positive(link.payload, "the payload"));
  return safe(ceilDiv((length + packets * HEADER[kind]) * NSEC_PER_SEC, BigInt(pcieRate(link))), "the time");
};

// ---------------------------------------------------------------------------------------------
// one send and one receive
// ---------------------------------------------------------------------------------------------

/** The costs of one machine, in nanoseconds. A measurement or a data sheet gives them. */
export interface HostCosts {
  /** a system call: the entry and the exit */
  readonly call: number;
  /** the work of TCP, IP and the qdisc for one packet */
  readonly stack: number;
  /** one access to a line in the cache of the core */
  readonly cache: number;
  /** one access to a line in the memory of the same node */
  readonly memory: number;
  /** the time that a move between two nodes adds */
  readonly cross: number;
  /** a write to a register of the card. The core does not wait for the card */
  readonly mmio: number;
  /** the round trip of a DMA read, with no data */
  readonly dmaRead: number;
  /** a DMA write, with no data */
  readonly dmaWrite: number;
  /** from the interrupt message to the first instruction of NAPI */
  readonly interrupt: number;
  /** from the call that wakes a thread to its first instruction */
  readonly wake: number;
  /** the rate of a copy by a core, in bytes per second */
  readonly copyRate: number;
}

/** The NUMA node of each part. The ring and the receive buffers are in the memory of the node of the card. */
export interface HostPlaces {
  readonly program: number;
  readonly interrupt: number;
  readonly card: number;
}

export interface HostPath {
  readonly bytes: number;
  readonly costs: HostCosts;
  readonly places: HostPlaces;
  readonly link: PcieLink;
  /** the time that the card holds an interrupt for this frame */
  readonly held: number;
}

export type SendStepId = "call" | "copy" | "stack" | "descriptor" | "doorbell" | "read-descriptor" | "read-data" | "completion" | "held" | "interrupt" | "free";
export type ReceiveStepId = "write-data" | "write-descriptor" | "held" | "interrupt" | "poll" | "stack" | "wake" | "copy" | "call";

/** One step of a path: its time, the bytes that a core copies, and a move between two nodes. */
export interface HostStep<Id extends string> {
  readonly id: Id;
  readonly takes: number;
  readonly copies: number;
  readonly cross: boolean;
}

const checked = (path: HostPath): HostPath => {
  for (const [name, cost] of Object.entries(path.costs)) if (name !== "copyRate") count(cost, `the cost ${name}`);
  for (const [name, node] of Object.entries(path.places)) count(node, `the node of ${name}`);
  count(path.held, "the time that the card holds the interrupt");
  return path;
};

/** This function gives one step. A cross adds its cost. */
const stepOf = <Id extends string>(path: HostPath, id: Id, takes: number, more: { readonly from?: number; readonly to?: number; readonly copies?: number } = {}): HostStep<Id> => {
  const cross = more.from !== more.to;
  return { id, takes: takes + (cross ? path.costs.cross : 0), copies: more.copies ?? 0, cross };
};

const copyTime = (path: HostPath): number => safe(ceilDiv(count(path.bytes, "the length") * NSEC_PER_SEC, positive(path.costs.copyRate, "the rate of a copy")), "the time");

/**
 * This function gives the steps of one send, from the call of the program to the free of the buffers. The core copies the
 * data one time, into the buffer of the socket. The card is the bus master: it reads the descriptor and the data.
 */
export const hostSend = (path: HostPath): ReadonlyArray<HostStep<SendStepId>> => {
  const { costs, places, bytes, link } = checked(path);
  const { program, interrupt, card } = places;
  return [
    stepOf(path, "call", costs.call),
    stepOf(path, "copy", copyTime(path), { copies: bytes }),
    stepOf(path, "stack", costs.stack),
    stepOf(path, "descriptor", costs.cache, { from: program, to: card }),
    stepOf(path, "doorbell", costs.mmio, { from: program, to: card }),
    stepOf(path, "read-descriptor", costs.dmaRead + pcieTime(16, link, "read")),
    stepOf(path, "read-data", costs.dmaRead + pcieTime(bytes, link, "read"), { from: program, to: card }),
    stepOf(path, "completion", costs.dmaWrite + pcieTime(16, link, "write")),
    stepOf(path, "held", path.held),
    stepOf(path, "interrupt", costs.interrupt, { from: card, to: interrupt }),
    stepOf(path, "free", costs.memory, { from: card, to: interrupt }),
  ];
};

/**
 * This function gives the steps of one receive, from the card to the program. The card writes the frame into a buffer
 * that the driver gave it before. The core copies the data one time, from that buffer to the program.
 */
export const hostReceive = (path: HostPath): ReadonlyArray<HostStep<ReceiveStepId>> => {
  const { costs, places, bytes, link } = checked(path);
  const { program, interrupt, card } = places;
  return [
    stepOf(path, "write-data", costs.dmaWrite + pcieTime(bytes, link, "write")),
    stepOf(path, "write-descriptor", costs.dmaWrite + pcieTime(16, link, "write")),
    stepOf(path, "held", path.held),
    stepOf(path, "interrupt", costs.interrupt, { from: card, to: interrupt }),
    stepOf(path, "poll", costs.memory, { from: card, to: interrupt }),
    stepOf(path, "stack", costs.stack),
    stepOf(path, "wake", costs.wake, { from: interrupt, to: program }),
    stepOf(path, "copy", copyTime(path), { from: card, to: program, copies: bytes }),
    stepOf(path, "call", costs.call),
  ];
};

// ---------------------------------------------------------------------------------------------
// the receive ring
// ---------------------------------------------------------------------------------------------

/** A receive ring, and the core that empties it. */
export interface ReceiveRing {
  /** the descriptors of the ring: each one holds one frame */
  readonly descriptors: number;
  /** `rx-usecs`, in nanoseconds: the card holds an interrupt for this time after the first frame. 0 holds nothing */
  readonly delay: number;
  /** `rx-frames`: the card stops the wait at this count of frames. 0 is no limit */
  readonly frames: number;
  /** from the interrupt message to the first poll */
  readonly interrupt: number;
  /** the time of NAPI for one frame. The descriptor is free after it */
  readonly perFrame: number;
}

export type ReceiveOutcome = { readonly kind: "received"; readonly at: number; readonly done: number; readonly interrupt: number } | { readonly kind: "dropped"; readonly at: number };

export interface ReceiveSchedule {
  /** the outcome of each frame, in the sequence of the arrivals */
  readonly outcomes: readonly ReceiveOutcome[];
  /** the time of each interrupt message */
  readonly interrupts: readonly number[];
  /** the largest count of frames in the ring */
  readonly most: number;
}

/**
 * This function gives the time that the kernel is done with each frame, or its drop. NAPI turns the interrupts off, and
 * it polls until the ring is empty. Thus a fast train of frames gives few interrupts. A frame that arrives at a full ring
 * is lost: the card counts it as `rx_missed`. One core polls the ring, with no other work.
 *
 * The arrivals are in nanoseconds, in their sequence. A frame that arrives at the end of a poll finds the descriptor free.
 */
export const receiveSchedule = (arrivals: readonly number[], ring: ReceiveRing): ReceiveSchedule => {
  const { descriptors, delay, frames, interrupt, perFrame } = ring;
  positive(descriptors, "the count of the descriptors");
  for (const [value, what] of [[delay, "the delay"], [frames, "the count of the frames"], [interrupt, "the time of the interrupt"], [perFrame, "the time of a frame"]] as const) count(value, what);
  arrivals.forEach((at, index) => {
    count(at, "an arrival");
    if (index > 0 && at < arrivals[index - 1]!) throw new Error(`the arrivals are not in their sequence: ${at}`);
  });
  const outcomes: ReceiveOutcome[] = [];
  const interrupts: number[] = [];
  const held: number[] = [];
  let next = 0;
  let head = 0;
  let most = 0;
  const admit = (arrives: (at: number) => boolean): void => {
    for (; next < arrivals.length && arrives(arrivals[next]!); next += 1) {
      if (held.length - head >= descriptors) outcomes[next] = { kind: "dropped", at: arrivals[next]! };
      else held.push(next);
      most = Math.max(most, held.length - head);
    }
  };
  while (next < arrivals.length) {
    const first = arrivals[next]!;
    // a ring with fewer descriptors than the count never holds that count
    const last = frames > 0 && frames <= descriptors ? arrivals[next + frames - 1] : undefined;
    const fire = Math.min(first + delay, last ?? Number.POSITIVE_INFINITY);
    const index = interrupts.push(fire) - 1;
    admit((at) => at <= fire);
    let now = fire + interrupt;
    admit((at) => at < now);
    while (head < held.length) {
      now += perFrame;
      const done = now;
      admit((at) => at < done);
      const frame = held[head]!;
      head += 1;
      outcomes[frame] = { kind: "received", at: arrivals[frame]!, done, interrupt: index };
    }
  }
  return { outcomes, interrupts, most };
};
