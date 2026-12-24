/**
 * The laws of the paths that a card or a hypervisor gives to a guest. One law gives the path of each packet with a table
 * of flows on the card. The other law gives the path of the traffic while a virtual function goes away and comes back.
 *
 * Each time is in nanoseconds. The time to install an entry and the time to see a change are inputs, because each driver
 * has its own values.
 */
import { count, positive } from "./whole.ts";

// ---------------------------------------------------------------------------------------------
// the table of flows on the card
// ---------------------------------------------------------------------------------------------

/** A packet of a flow. */
export interface FlowPacket {
  readonly at: number;
  readonly flow: string;
}

export interface FlowTableSettings {
  /** the entries that the card holds */
  readonly capacity: number;
  /** the time from the first packet of a flow to its entry on the card */
  readonly install: number;
  /** the time with no packet after which the entry goes away */
  readonly idle: number;
}

/**
 * The reason of a path. A `hit` has an entry. A `first` packet has no entry, thus the host asks for one. A packet that is
 * `installing` comes before its entry operates. A `full` table takes no more entries.
 */
export type FlowReason = "hit" | "first" | "installing" | "full";

export interface FlowOutcome extends FlowPacket {
  /** the card does all the work, or the packet goes to the slow path */
  readonly path: "card" | "slow";
  readonly reason: FlowReason;
}

export interface FlowTableSchedule {
  /** the path of each packet with its reason, in the sequence of the packets */
  readonly outcomes: readonly FlowOutcome[];
  /** the largest count of entries, with the entries that do not operate yet */
  readonly most: number;
  /** the entries that the host installed */
  readonly installs: number;
}

/**
 * This function gives the path of each packet. The packets are in the sequence of their times. A packet with no entry
 * takes the slow path, and it asks for an entry when the table has room. A full table keeps its entries: it does not
 * remove an entry that is in use for a new flow. A flow that got no entry asks again with its next packet.
 */
export const flowTableSchedule = (packets: readonly FlowPacket[], settings: FlowTableSettings): FlowTableSchedule => {
  count(settings.capacity, "the capacity");
  count(settings.install, "the time to install");
  positive(settings.idle, "the idle time");
  /** each entry: when it starts to operate, and the last time that keeps it */
  const entries = new Map<string, { readonly ready: number; last: number }>();
  const outcomes: FlowOutcome[] = [];
  let most = 0;
  let installs = 0;
  let before = 0;
  for (const { at, flow } of packets) {
    count(at, "the time of a packet");
    if (at < before) throw new Error(`the packet at ${at} is before the packet at ${before}`);
    before = at;
    for (const [name, entry] of entries) if (at - entry.last >= settings.idle) entries.delete(name);
    const entry = entries.get(flow);
    let reason: FlowReason;
    if (entry !== undefined) {
      reason = at >= entry.ready ? "hit" : "installing";
      entry.last = Math.max(entry.last, at);
    } else if (entries.size < settings.capacity) {
      reason = "first";
      const ready = at + settings.install;
      entries.set(flow, { ready, last: ready });
      installs += 1;
    } else reason = "full";
    most = Math.max(most, entries.size);
    outcomes.push({ at, flow, path: reason === "hit" ? "card" : "slow", reason });
  }
  return { outcomes, most, installs };
};

// ---------------------------------------------------------------------------------------------
// the fallback of the hypervisor
// ---------------------------------------------------------------------------------------------

/** A change of the primary path: it goes away, or it comes back. The primary path operates at the time 0. */
export interface PathChange {
  readonly at: number;
  readonly up: boolean;
}

/** One span of time with one path. In a `lost` span, the traffic still goes to the primary path, and that path is away. */
export interface PathSpan {
  readonly from: number;
  readonly to: number;
  readonly path: "primary" | "standby" | "lost";
}

/**
 * This function gives the path of one direction of the traffic from the time 0 to `until`. The side that selects the path
 * sees each change `delay` later. For a send, that side is the failover device of the guest. For a receive, it is the
 * switch in the card or in the network. While that side does not know that the primary path is away, the traffic is lost.
 */
export const failoverSpans = (changes: readonly PathChange[], delay: number, until: number): PathSpan[] => {
  count(delay, "the delay");
  count(until, "the end");
  changes.forEach((change, index) => {
    count(change.at, "the time of a change");
    if (index > 0 && change.at <= changes[index - 1]!.at) throw new Error(`the change at ${change.at} is not after the change at ${changes[index - 1]!.at}`);
  });
  const upAt = (time: number): boolean => changes.findLast((change) => change.at <= time)?.up ?? true;
  const edges = [...new Set([0, ...changes.flatMap((change) => [change.at, change.at + delay])])].filter((time) => time < until).sort((a, b) => a - b);
  const spans: PathSpan[] = [];
  edges.forEach((from, index) => {
    const to = edges[index + 1] ?? until;
    const path = !upAt(from - delay) ? "standby" : upAt(from) ? "primary" : "lost";
    const last = spans.at(-1);
    if (last?.path === path) spans[spans.length - 1] = { ...last, to };
    else spans.push({ from, to, path });
  });
  return spans;
};
