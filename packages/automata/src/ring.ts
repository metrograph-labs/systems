/**
 * These functions give the law of the transmit ring of a network card (NIC) behind a pfifo. They cover
 * the byte queue limits of the kernel, the stop and the wake of the ring, and the wire. The sources are
 * Linux v7.0, with the driver `igb` as the example of a driver. Each length is the qdisc length, in
 * bytes. Each time is in nanoseconds, and each rate is in bytes per second.
 *
 * - The qdisc gives a frame to the driver only while the queue of the device is not stopped
 *   (`net/sched/sch_generic.c`, lines 233-308). A pfifo drops a packet when it holds `limit` packets
 *   (`net/sched/sch_fifo.c`, lines 29-36).
 * - The byte queue limits count the bytes from the hand-over to the completion. The queue stops when
 *   these bytes are above the limit (`include/linux/netdevice.h`, lines 3811-3839). The first frame
 *   above the limit still goes.
 * - The limit adapts at each completion (`lib/dynamic_queue_limits.c`, lines 83-187). It grows when the
 *   card had no more work, and it falls when the card had too much work for the hold time.
 * - `igb` stops the queue when a frame of the largest count of fragments does not fit: below 21 free
 *   descriptors (`igb_main.c`, lines 6238-6264 and 6378). It wakes the queue at 42 free descriptors
 *   (lines 8496-8514). One descriptor always stays free (`igb.h`, lines 451-458).
 * - A UDP frame takes two descriptors: one for its data, and one for the checksum that the card
 *   computes (`igb_main.c`, lines 6142-6183).
 * - The card gives an interrupt after a frame is done. The interval of the interrupts holds it back
 *   (lines 7136-7149). The handler frees each frame that is done, up to 128 in each poll (`igb.h`, line
 *   38).
 *
 * The model takes the time of the processor as 0. A frame is done at the end of its time on the wire. A
 * real card can report a frame earlier, when it has read the frame into its own memory. The interval is
 * constant here, and the default of `igb` moves it with the load (`igb_main.c`, lines 5810-6005).
 */
import { arrivalsOf, type EgressPacket } from "./egress.ts";
import { NSEC_PER_SEC, ceilDiv, count, positive, safe } from "./whole.ts";

// ---------------------------------------------------------------------------------------------
// the byte queue limits
// ---------------------------------------------------------------------------------------------

/** The kernel holds the slack for one second: `dql_init(&queue->dql, HZ)` (`net/core/dev.c`, line 11217). */
const HOLD_SECONDS = 1;

/** This value is the largest limit of the kernel, `DQL_MAX_LIMIT` (`include/linux/dynamic_queue_limits.h`, lines 84-85). */
export const DQL_MAX_LIMIT = 1_879_048_192;

/** This record is the settings of the byte queue limits: the files of `byte_queue_limits` in sysfs. */
export interface DqlSettings {
  /** This value is `limit_min`, in bytes. The default is 0. */
  readonly min?: number;
  /** This value is `limit_max`, in bytes. The default is `DQL_MAX_LIMIT`. */
  readonly max?: number;
  /** This value is the hold time of the slack, in ticks of the kernel. */
  readonly hold: number;
}

/** This record is the state of the byte queue limits (`struct dql`). Its counts of bytes do not wrap. */
export interface DqlState {
  /** This value is the limit, in bytes. */
  readonly limit: number;
  /** This value is the limit plus the bytes completed (`adj_limit`). */
  readonly adjusted: number;
  /** This value is each byte queued from the start. */
  readonly queued: number;
  /** This value is each byte completed from the start. */
  readonly completed: number;
  /** This value is the bytes of the last hand-over. */
  readonly last: number;
  /** This value is the bytes queued at the completion before (`prev_num_queued`). */
  readonly beforeQueued: number;
  /** This value is the bytes above the limit at the completion before (`prev_ovlimit`). */
  readonly beforeOver: number;
  /** This value is the last hand-over at the completion before (`prev_last_obj_cnt`). */
  readonly beforeLast: number;
  /** This value is the least slack since `slackSince`, or null with no slack yet. */
  readonly slack: number | null;
  /** This value is the tick that starts the hold of the slack. */
  readonly slackSince: number;
}

const above = (a: number, b: number): number => Math.max(a - b, 0);

/** This function gives the state at the start of the device (`dql_init` and `dql_reset`, lines 190-216). */
export const dqlStart = (settings: DqlSettings, tick = 0): DqlState => ({
  limit: settings.min ?? 0,
  adjusted: 0,
  queued: 0,
  completed: 0,
  last: 0,
  beforeQueued: 0,
  beforeOver: 0,
  beforeLast: 0,
  slack: null,
  slackSince: tick,
});

/** This function gives the state after the driver takes a frame of `bytes` bytes (`dql_queued`). */
export const dqlQueued = (state: DqlState, bytes: number): DqlState => ({ ...state, queued: state.queued + bytes, last: bytes });

/** This function gives the bytes that the limit has free (`dql_avail`). Below 0, the queue is stopped. */
export const dqlFree = (state: DqlState): number => state.adjusted - state.queued;

/**
 * This function gives the state after a completion of `bytes` bytes at a tick (`dql_completed`). The
 * limit grows when the queue was above its limit and the card then had no more work. It falls by the
 * least slack when the card had work for longer than the hold time.
 */
export const dqlCompleted = (state: DqlState, bytes: number, settings: DqlSettings, tick: number): DqlState => {
  if (bytes > state.queued - state.completed) throw new Error(`a completion of ${bytes} bytes is more than the bytes in flight`);
  // the kernel returns before dql_completed when a poll freed no byte (netdevice.h, line 3897)
  if (bytes === 0) return state;
  const completed = state.completed + bytes;
  const busy = state.queued > completed;
  const allBefore = completed >= state.beforeQueued;
  let over = above(state.queued - state.completed, state.limit);
  let { limit, slack, slackSince } = state;
  if ((over > 0 && !busy) || (state.beforeOver > 0 && allBefore)) {
    limit += above(completed, state.beforeQueued) + state.beforeOver;
    slackSince = tick;
    slack = null;
  } else if (busy && state.beforeQueued !== state.completed && !allBefore) {
    const free = above(limit + state.beforeOver, 2 * bytes);
    const lastFree = state.beforeOver > 0 ? above(state.beforeLast, state.beforeOver) : 0;
    const least = Math.min(slack ?? Number.POSITIVE_INFINITY, Math.max(free, lastFree));
    slack = least;
    if (tick > slackSince + settings.hold) {
      limit = above(limit, least);
      slackSince = tick;
      slack = null;
    }
  }
  limit = Math.min(Math.max(limit, settings.min ?? 0), settings.max ?? DQL_MAX_LIMIT);
  if (limit !== state.limit) over = 0;
  return {
    limit,
    adjusted: limit + completed,
    queued: state.queued,
    completed,
    last: state.last,
    beforeQueued: state.queued,
    beforeOver: over,
    beforeLast: state.last,
    slack,
    slackSince,
  };
};

// ---------------------------------------------------------------------------------------------
// the wire
// ---------------------------------------------------------------------------------------------

/** Ethernet pads a frame to 60 bytes. Then the wire adds a checksum of 4, a preamble of 8 and a gap of 12 bytes. */
export const LEAST_FRAME = 60n;
export const WIRE_EXTRA = 24n;

const wireBytes = (length: bigint): bigint => (length < LEAST_FRAME ? LEAST_FRAME : length) + WIRE_EXTRA;

/**
 * This function gives the time of one frame on an Ethernet link, in nanoseconds, rounded up. The wire
 * adds 24 bytes to the qdisc length. A frame of 1,514 bytes at 1 Gbit/s takes 12,304 ns.
 */
export const ethernetWireTime = (length: number, rate: number): number =>
  safe(ceilDiv(wireBytes(count(length, "the length")) * NSEC_PER_SEC, positive(rate, "the rate")), "the time");

// ---------------------------------------------------------------------------------------------
// the ring
// ---------------------------------------------------------------------------------------------

/** The largest count of descriptors of one frame in `igb`: `DESC_NEEDED`, at 17 fragments (`igb.h`, line 245). */
const DESCRIPTORS_NEEDED = 21;
const DESCRIPTORS_WAKE = 2 * DESCRIPTORS_NEEDED;
/** `igb_xmit_frame_ring` keeps 3 descriptors more than a frame takes (`igb_main.c`, lines 6526-6615). */
const DESCRIPTORS_APART = 3;

/** This record is the defaults of the driver `igb` (`igb.h`, lines 37-40). */
export const IGB_RING = { descriptors: 256, least: 64, most: 4096, descriptorsPerFrame: 2, poll: 128 } as const;

/** This record is a pfifo in front of the transmit ring of a network card. */
export interface NicQueue {
  /** This value is the most packets that the pfifo holds. */
  readonly limit: number;
  /** This value is the rate of the link, in bytes per second. */
  readonly rate: number;
  /** This value is the descriptors of the ring: `ethtool -G <device> tx <n>`. The default is 256. */
  readonly descriptors?: number;
  /** This value is the descriptors of one frame. The default is 2. */
  readonly descriptorsPerFrame?: number;
  /** This value is the least time between two interrupts, in nanoseconds. The default is 0. */
  readonly interval?: number;
  /** This choice sets the byte queue limits. The value null turns them off. The default is on, with the values of the kernel. */
  readonly bql?: { readonly min?: number; readonly max?: number } | null;
  /** This value is the ticks of the kernel in each second. The default is 1000. */
  readonly hz?: number;
}

/** This record is what the queue and the ring do with one packet. */
export type RingOutcome =
  | {
      readonly kind: "sent";
      /** This value is the time that the packet leaves the pfifo and enters the ring. */
      readonly at: number;
      /** This value is the packets in the pfifo at the arrival of the packet. */
      readonly ahead: number;
      /** This value is the bytes in the pfifo at the arrival of the packet. */
      readonly bytes: number;
      /** This value is the start of the packet on the wire, rounded up. */
      readonly starts: number;
      /** This value is the end of the packet on the wire, rounded up. */
      readonly ends: number;
      /** This value is the time that the driver frees the descriptors of the packet. */
      readonly freed: number;
    }
  | { readonly kind: "dropped"; readonly why: "limit"; readonly ahead: number; readonly bytes: number };

/** This record is one completion: the frames that one poll of the driver frees. */
export interface RingCompletion {
  /** This value is the time of the poll, in nanoseconds. */
  readonly at: number;
  /** This count is the number of frames that the poll frees. */
  readonly frames: number;
  /** This count is the number of bytes of those frames. */
  readonly bytes: number;
  /** This value is the byte limit after the completion, or null with no byte queue limits. */
  readonly limit: number | null;
}

/** This record is the story of a train of packets through the pfifo and the ring. */
export interface RingSchedule {
  /** These are the outcomes of the packets, in the order of the packets. */
  readonly outcomes: readonly RingOutcome[];
  /** These are the completions, in the order of time. */
  readonly completions: readonly RingCompletion[];
}

/** This record is a frame that the ring holds. */
interface Posted {
  readonly index: number;
  readonly length: number;
  readonly ends: bigint;
}

type Sent = Extract<RingOutcome, { kind: "sent" }>;

/**
 * This function gives the outcome of each packet in a pfifo in front of the ring of a network card,
 * and each completion. A packet leaves the pfifo when the ring has room and the byte queue limits have
 * room. Each packet that arrives at the time of a completion comes after it.
 *
 * Take a link of 1 Gbit/s and 40 full frames at once. With the byte queue limits, the first frame goes
 * alone, because the limit starts at 0. The other frames wait in the pfifo. With no byte queue limits,
 * all 40 frames enter the ring at once, and the pfifo stays empty.
 */
export const ringSchedule = (packets: readonly EgressPacket[], queue: NicQueue): RingSchedule => {
  const limit = safe(count(queue.limit, "the limit"), "the limit");
  const rate = positive(queue.rate, "the rate");
  const descriptors = safe(count(queue.descriptors ?? IGB_RING.descriptors, "the ring"), "the ring");
  if (descriptors < IGB_RING.least || descriptors > IGB_RING.most) throw new Error(`the ring has no size from ${IGB_RING.least} to ${IGB_RING.most}: ${descriptors}`);
  const each = safe(positive(queue.descriptorsPerFrame ?? IGB_RING.descriptorsPerFrame, "the descriptors of a frame"), "the descriptors of a frame");
  if (each > DESCRIPTORS_NEEDED - DESCRIPTORS_APART) throw new Error(`a frame does not take ${each} descriptors`);
  const interval = count(queue.interval ?? 0, "the interval");
  const hz = positive(queue.hz ?? 1000, "HZ");
  const settings: DqlSettings | null = queue.bql === null ? null : { ...queue.bql, hold: safe(hz, "HZ") * HOLD_SECONDS };

  const arrivals = arrivalsOf(packets);
  const outcomes: RingOutcome[] = [];
  const completions: RingCompletion[] = [];
  /** the frames of the pfifo, by their index */
  const fifo: number[] = [];
  let fifoBytes = 0;
  /** the frames of the ring, in the order of the wire */
  const ring: Posted[] = [];
  let dql = settings === null ? null : dqlStart(settings);
  let stopped = false;
  /** the end of the last frame on the wire, in nanoseconds times the rate. Thus no rounding adds up */
  let wire = 0n;
  let interrupt: bigint | null = null;

  const unused = (): number => descriptors - ring.length * each - 1;

  /** This function gives frames of the pfifo to the ring, until the ring or the byte limit stops the queue. */
  const transmit = (time: bigint): void => {
    while (fifo.length > 0 && !stopped && (dql === null || dqlFree(dql) >= 0)) {
      const index = fifo.shift()!;
      const { length } = packets[index]!;
      fifoBytes -= length;
      const starts = time * rate > wire ? time * rate : wire;
      wire = starts + wireBytes(BigInt(length)) * NSEC_PER_SEC;
      const ends = ceilDiv(wire, rate);
      const before = outcomes[index] as Sent;
      outcomes[index] = { ...before, at: safe(time, "the time"), starts: safe(ceilDiv(starts, rate), "the start"), ends: safe(ends, "the end") };
      ring.push({ index, length, ends });
      if (dql !== null) dql = dqlQueued(dql, length);
      stopped = unused() < DESCRIPTORS_NEEDED;
    }
  };

  /** This function gives the time of the next interrupt, or null when the ring is empty. */
  const nextInterrupt = (): bigint | null => {
    const first = ring[0];
    if (first === undefined) return null;
    return interrupt !== null && interrupt + interval > first.ends ? interrupt + interval : first.ends;
  };

  /** This function frees each frame that is done, one poll at a time, and starts the queue again. */
  const complete = (time: bigint): void => {
    interrupt = time;
    const at = safe(time, "the time");
    const tick = Number((time * hz) / NSEC_PER_SEC);
    while (ring.length > 0 && ring[0]!.ends <= time) {
      let done = 0;
      while (done < IGB_RING.poll && done < ring.length && ring[done]!.ends <= time) done += 1;
      const freed = ring.splice(0, done);
      for (const frame of freed) outcomes[frame.index] = { ...(outcomes[frame.index] as Sent), freed: at };
      const bytes = freed.reduce((sum, frame) => sum + frame.length, 0);
      if (dql !== null && settings !== null) dql = dqlCompleted(dql, bytes, settings, tick);
      if (unused() >= DESCRIPTORS_WAKE) stopped = false;
      completions.push({ at, frames: done, bytes, limit: dql?.limit ?? null });
      transmit(time);
    }
  };

  /** This function starts each interrupt up to a time. With null, it starts each one until the ring is empty. */
  const runTo = (time: bigint | null): void => {
    for (let next = nextInterrupt(); next !== null && (time === null || next <= time); next = nextInterrupt()) complete(next);
  };

  arrivals.forEach(({ at }, index) => {
    runTo(at);
    const place = { ahead: fifo.length, bytes: fifoBytes };
    if (fifo.length >= limit) {
      outcomes[index] = { kind: "dropped", why: "limit", ...place };
      return;
    }
    // transmit and complete write the times of this frame
    outcomes[index] = { kind: "sent", at: 0, ...place, starts: 0, ends: 0, freed: 0 };
    fifo.push(index);
    fifoBytes += packets[index]!.length;
    transmit(at);
  });
  runTo(null);
  return { outcomes, completions };
};
