// A voter of a group: one process of three or more that keep one log together (the Raft algorithm). A majority picks the
// leader of a term, and an event counts only when a majority has it on its disk.
//
// The rules that keep a decision:
// - A voter gives one vote in a term, and it puts the vote on its disk before it answers.
// - A voter gives no vote to a process whose log is older than its own log.
// - A leader counts an event of an older term only together with an event of its own term.
// - The voters change by one process at a time, and each change is an event of the log. A majority of the voters before the
//   change and a majority of the voters after it thus have one voter in common.
// - A snapshot has only events that a majority has. The voter thus never removes an event that another leader can replace.
//
// No rule here depends on a clock: a clock that is wrong only makes an election early or late. A voter asks for support
// before it takes a new term (the pre-vote). Thus a voter that comes back from a cut does not stop a leader that operates.
//
// The disk, the messages, the clock and the random numbers are parameters. The entry loads no `node:` module and no OpenTelemetry.

import { type Clock, realClock } from "@mark1russell7/algebra/clock";
import type { Transition } from "@mark1russell7/algebra/replay";
import type { Logger } from "./logger.ts";

/** The roles of a voter. An `asking` voter asks for support, and a `candidate` asks for the votes of a new term. */
export const VOTER_ROLES = ["follower", "asking", "candidate", "leader"] as const;

/** The role of a voter. */
export type VoterRole = (typeof VOTER_ROLES)[number];

/** One entry of the log of a group: the event, and the term of the leader that made it. The events of the seed have the term 0. */
export interface VoterEntry<E> {
  readonly term: number;
  readonly event: E;
}

/** An entry with its place in the log. The first entry of a log has the place 1. */
export interface PlacedEntry<E> extends VoterEntry<E> {
  readonly place: number;
}

/**
 * The start of a log after a compaction. It has the entries up to `index` that still have an effect, each at its own place.
 * The voter removed the others.
 */
export interface VoterSnapshot<E> {
  readonly index: number;
  /** The term of the entry at `index`. */
  readonly term: number;
  /** This text names the seed of the group, because the seed can go in the compaction. */
  readonly seed: string;
  /** The voters at `index`. */
  readonly voters: readonly string[];
  readonly entries: readonly PlacedEntry<E>[];
}

/** The rule for the compaction of a log. */
export interface VoterCompaction<E> {
  /**
   * This count is the newest decided events that stay in the log. A compaction starts when the log has two times this count.
   * A voter that is behind by less gets the usual entries, and else the snapshot.
   */
  readonly after: number;
  /**
   * This function gets the decided entries up to the new index, in the order of the log. It gives the ones that still have an
   * effect, in the same order. It gives the same result on each voter for the same entries.
   */
  readonly keep: (entries: readonly PlacedEntry<E>[]) => readonly PlacedEntry<E>[];
}

/**
 * The disk of a voter. Each method returns only when the data stays after a loss of power. A voter that loses its disk
 * must not come back with an empty one: it can then give a second vote in a term.
 */
export interface VoterDisk<E> {
  /** With a snapshot, `entries` are only the entries behind it. */
  load(): { readonly term: number; readonly vote: string | undefined; readonly entries: readonly VoterEntry<E>[]; readonly snapshot?: VoterSnapshot<E> | undefined };
  /** This method keeps the term and the vote in it. A write that throws keeps the earlier ones, and the voter sends no answer. */
  vote(term: number, vote: string | undefined): void;
  /**
   * This method keeps the entries up to the place `after`, removes each other entry and puts `entries` behind them. The
   * place `after` is not below the index of the snapshot.
   */
  write(after: number, entries: readonly VoterEntry<E>[]): void;
  /**
   * This method puts a snapshot in the place of the entries up to its index, in one write. With `rest`, the entries behind the
   * index stay. Without it, they go. A disk without this method cannot compact, and it takes no snapshot of a leader.
   */
  compact?(snapshot: VoterSnapshot<E>, rest: boolean): void;
}

/** This function makes a disk in memory. The seed is the log that the group had before it had voters. */
export const memoryDisk = <E>(seed: readonly E[] = []): VoterDisk<E> => {
  let term = 0;
  let vote: string | undefined;
  let entries: readonly VoterEntry<E>[] = seed.map((event) => ({ term: 0, event }));
  let snapshot: VoterSnapshot<E> | undefined;
  const from = (place: number): number => place - (snapshot?.index ?? 0);
  return {
    load: () => (snapshot === undefined ? { term, vote, entries } : { term, vote, entries, snapshot }),
    vote: (nextTerm, nextVote) => {
      term = nextTerm;
      vote = nextVote;
    },
    write: (after, more) => {
      if (from(after) < 0) throw new RangeError(`the log has a snapshot up to the place ${snapshot?.index}, thus no entry goes behind the place ${after}`);
      entries = [...entries.slice(0, from(after)), ...more];
    },
    compact: (next, rest) => {
      entries = rest ? entries.slice(from(next.index)) : [];
      snapshot = next;
    },
  };
};

/** The fields of each message. A voter drops a message of another group, of another seed or of a process that is no voter. */
interface FrameBase {
  readonly group: string;
  /** This text names the seed: its count of events, and its last event. */
  readonly seed: string;
  readonly from: string;
  readonly term: number;
}

/** A message between two voters. Each message is data, thus it can go over each transport. */
export type VoterFrame<E> =
  /** A process asks for support (`pre`) or for a vote. `index` and `last` are the length of its log and the term of its last entry. */
  | (FrameBase & { readonly kind: "ask"; readonly pre: boolean; readonly index: number; readonly last: number })
  | (FrameBase & { readonly kind: "vote"; readonly pre: boolean; readonly granted: boolean })
  /** The leader sends the entries behind the position `index`, whose entry has the term `last`. With no entries, it tells that it leads. */
  | (FrameBase & {
      readonly kind: "append";
      readonly index: number;
      readonly last: number;
      readonly entries: readonly VoterEntry<E>[];
      readonly commit: number;
      readonly round: number;
      readonly sent: number;
    })
  /** The leader sends its snapshot to a voter that is behind it. `last` is the term of the entry at `index`. */
  | (FrameBase & {
      readonly kind: "snapshot";
      readonly index: number;
      readonly last: number;
      readonly voters: readonly string[];
      readonly entries: readonly PlacedEntry<E>[];
      readonly round: number;
      readonly sent: number;
    })
  /** A voter has the log of the leader up to `index`, or it tells the leader to send from `index` when `ok` is false. */
  | (FrameBase & { readonly kind: "kept"; readonly ok: boolean; readonly index: number; readonly round: number; readonly sent: number });

/** The place of an event in the log of a group. */
export interface VoterPlace {
  readonly index: number;
  readonly term: number;
}

/**
 * The end of a proposal. A majority has the event (`kept`), or another event has its place (`lost`). With `open`, the voter
 * did not learn it in time, and the event can count later. A place before the snapshot also gives `open`.
 */
export type Settled = "kept" | "lost" | "open";

/** One record of a voter, for metrics and tests. */
export type VoterRecord =
  | { readonly kind: "role"; readonly group: string; readonly process: string; readonly term: number; readonly from: VoterRole; readonly to: VoterRole }
  /** `ms` is the time from the proposal to its end. */
  | { readonly kind: "settled"; readonly group: string; readonly process: string; readonly term: number; readonly outcome: Settled; readonly ms: number }
  /** A majority has a change of the voters, and this process knows it. `voters` is the new list. */
  | { readonly kind: "voters"; readonly group: string; readonly process: string; readonly term: number; readonly voters: readonly string[] }
  /** The voter compacted its log up to `index`, or the disk threw an error (`ok` is false). `entries` is the count that the snapshot keeps. */
  | { readonly kind: "compacted"; readonly group: string; readonly process: string; readonly term: number; readonly ok: boolean; readonly index: number; readonly entries: number }
  /** A leader sent its snapshot to a voter that is behind it, or this voter installed the snapshot of its leader. */
  | { readonly kind: "snapshot"; readonly group: string; readonly process: string; readonly term: number; readonly way: "sent" | "installed"; readonly index: number }
  | { readonly kind: "dropped"; readonly group: string; readonly process: string; readonly why: "group" | "seed" | "stranger" | "snapshot" };

/**
 * The reasons that a leader does not change its voters:
 *
 * - `not-leader`: this voter does not lead, or no majority answered it in the patience.
 * - `not-one`: the new list does not differ from the current list by one process.
 * - `open-change`: no majority has the last change of the voters.
 * - `no-kept-event`: no majority has an event of the term of this leader.
 * - `behind`: the new process does not have the log. Call `teach` first.
 */
export type VotersProblem = "not-leader" | "not-one" | "open-change" | "no-kept-event" | "behind";

/** The options of `openVoter`. */
export interface VoterOptions<E> {
  /** This text names the group. Each voter of the group has the same one. */
  readonly group: string;
  /** This text names this process. */
  readonly process: string;
  /**
   * These names are the first voters of the group. Each voter has the same list, also after a change. With no `votersOf`,
   * this process is one of them.
   */
  readonly voters: readonly string[];
  /**
   * This function gives the new list of the voters when an event changes them, and undefined for each other event. The last
   * such event in the log gives the voters, also before a majority has it. A process outside `voters` can then join: it
   * starts no election until its log names it. Without this function, the voters do not change.
   */
  readonly votersOf?: ((event: E) => readonly string[] | undefined) | undefined;
  readonly disk: VoterDisk<E>;
  /**
   * This rule compacts the log. Without it, the log grows without an end. Before you set it, give each voter a version with
   * snapshots: an older version does not read the message `snapshot`.
   */
  readonly compact?: VoterCompaction<E> | undefined;
  /**
   * This function sends a message to a voter. It does not wait, and a lost message is permitted. A program that receives a
   * message gives it to `receive` in a later task, not in this call.
   */
  readonly send: (to: string, frame: VoterFrame<E>) => void;
  /** This time is the interval between two messages of a leader, in milliseconds. The default is 100. */
  readonly heartbeat?: number | undefined;
  /**
   * This time is the silence after which a leader is lost, in milliseconds. The default is 10 heartbeats. A voter starts an
   * election after 1 to 2 of these times. A leader with no answer of a majority in this time stops itself.
   */
  readonly patience?: number | undefined;
  readonly clock?: Clock | undefined;
  /** This function gives the random numbers of the election times, from 0 up to 1. The default is `Math.random`. */
  readonly random?: (() => number) | undefined;
  /** This function gets each change of the role. */
  readonly onRole?: ((role: VoterRole) => void) | undefined;
  /** This function gets the count of the events that a majority has, at each change. */
  readonly onCommit?: ((commit: number) => void) | undefined;
  readonly record?: ((record: VoterRecord) => void) | undefined;
  /** This function gets each transition of the machine `AUTHORITY_VOTER_MACHINE`. */
  readonly onTransition?: ((transition: Transition) => void) | undefined;
  readonly logger?: Logger | undefined;
}

/** A voter of a group: a handle with a state. */
export interface Voter<E> {
  readonly process: string;
  /** This method starts the timers. Before it, the voter answers messages and starts no election. */
  start(): void;
  /** This method stops the timers, and each open proposal ends as `open`. The voter then drops each message. */
  stop(): void;
  receive(frame: VoterFrame<E>): void;
  role(): VoterRole;
  term(): number;
  /** This method gives the leader that the voter knows. */
  leader(): string | undefined;
  /** This method tells if this voter leads, and a majority answered it in the patience. */
  leads(): boolean;
  /** This method gives the length of the log on the disk. Its last events can disappear until a majority has them. */
  head(): number;
  /** This method gives the count of the events that a majority has. These events stay. */
  commit(): number;
  /** This method gives the index of the snapshot: the count of the events that `entries` does not have. Without a snapshot, it is 0. */
  base(): number;
  /** This method gives the snapshot of the log. */
  snapshot(): VoterSnapshot<E> | undefined;
  /**
   * This method gives the entries from the position `after`, up to the position `to`. The default of `after` is `base()`. It
   * throws a `RangeError` for a position before it.
   */
  entries(after?: number, to?: number): readonly VoterEntry<E>[];
  /** This method gives the voters: the list of the last change in the log, or the first list. */
  voters(): readonly string[];
  /** This method tells why this voter does not change the voters to a new list. It gives undefined when a proposal can do it. */
  votersProblem(voters: readonly string[]): VotersProblem | undefined;
  /**
   * This method sends the log to a process that is no voter yet, for `ms` milliseconds or less. It gives true when the
   * process has each event that the log had at the first call. The leader then continues to send the new events.
   */
  teach(process: string, ms: number): Promise<boolean>;
  /**
   * This method puts an event in the log of the leader and sends it. It gives undefined on a voter that does not lead, and
   * for a change of the voters with a `votersProblem`.
   */
  propose(event: E): VoterPlace | undefined;
  /** This method waits until a majority decides the place of an event, for `ms` milliseconds or less. */
  settled(place: VoterPlace, ms: number): Promise<Settled>;
  /**
   * This method asks a majority if this voter leads at a time after the call. Only `true` permits a read of the newest
   * state. A leader with no kept event of its own term gives false.
   */
  confirm(ms: number): Promise<boolean>;
}

/** The most entries in one message. A voter that is far behind gets the rest in the next messages. A snapshot is one message. */
const BATCH = 512;

/**
 * This function opens a voter of a group. It throws a `RangeError` when a name is there two times. Without the option
 * `votersOf`, a process that is not one of the voters gives one. A time that is not above 0 also gives one. The option
 * `compact` gives one with a disk that cannot compact, or with a count that is not whole and above 0.
 */
export const openVoter = <E>(options: VoterOptions<E>): Voter<E> => {
  const { group, process, voters, votersOf, disk, compact, send, heartbeat = 100, patience = heartbeat * 10, clock = realClock, random = Math.random, logger } = options;
  if ((votersOf === undefined && !voters.includes(process)) || new Set(voters).size !== voters.length) throw new RangeError(`the process ${process} is not one time in the voters ${voters.join(", ")}`);
  if (!(heartbeat > 0 && patience > heartbeat && Number.isFinite(patience))) throw new RangeError(`the patience is a finite time above the heartbeat, and the heartbeat is above 0, not ${patience} and ${heartbeat}`);
  if (compact !== undefined && !(Number.isSafeInteger(compact.after) && compact.after > 0)) throw new RangeError(`a compaction keeps a whole count of events above 0, not ${compact.after}`);
  if (compact !== undefined && disk.compact === undefined) throw new RangeError("the disk has no method compact, thus the voter cannot compact its log");

  const loaded = disk.load();
  let { term, vote } = loaded;
  /** The log starts behind the snapshot: `log[0]` has the place `base() + 1`. */
  let snapshot = loaded.snapshot;
  const log = [...loaded.entries];
  const base = (): number => snapshot?.index ?? 0;
  const head = (): number => base() + log.length;
  const later = log.findIndex((entry) => entry.term > 0);
  // each voter has the seed, thus each event of the seed counts from the start
  const seeded = later === -1 ? log.length : later;
  const seed = snapshot?.seed ?? JSON.stringify([seeded, log[seeded - 1]?.event ?? null]);
  // a snapshot has only events that a majority has, and events of the seed can be behind it
  let commit = base() + seeded;

  // the first voters, and each change of them in the log, also a change that no majority has yet
  let changes: { readonly at: number; readonly voters: readonly string[] }[] = [{ at: base(), voters: snapshot?.voters ?? voters }];
  /** This function reads the changes of the voters again behind the position `after`. */
  const readChanges = (after: number): void => {
    while (changes.at(-1)!.at > after) changes.pop();
    if (votersOf === undefined) return;
    for (let at = after; at < head(); at += 1) {
      const next = votersOf(log[at - base()]!.event);
      if (next !== undefined) changes.push({ at: at + 1, voters: next });
    }
  };
  readChanges(base());
  const members = (): readonly string[] => changes.at(-1)!.voters;
  /** This function gives the voters that a majority decided. A process that leaves can be necessary until a majority has its removal. */
  const decided = (): readonly string[] => changes.findLast((each) => each.at <= commit)!.voters;
  const majority = (): number => Math.floor(members().length / 2) + 1;
  const isElected = (): boolean => members().filter((each) => supporters.has(each)).length >= majority();

  let role: VoterRole = "follower";
  let leader: string | undefined;
  let heard = Number.NEGATIVE_INFINITY;
  let on = false;
  let cancel: (() => void) | undefined;
  let supporters = new Set<string>();
  let round = 0;
  /** The index of the last compaction that failed. */
  let tried = 0;
  interface Peer {
    match: number;
    next: number;
    round: number;
    sent: number;
    /** Before this time, the voter waits for the answer to a snapshot, and it sends no second copy. */
    copy?: number | undefined;
    /** A process that is no voter yet: the length of the log that it must have first. */
    goal?: number | undefined;
    /** A process that left the voters gets the log until this time. Thus it learns that a majority has its removal. */
    until?: number | undefined;
  }
  let peersOf = new Map<string, Peer>();
  const newPeer = (): Peer => ({ match: 0, next: head() + 1, round: 0, sent: clock.now() });
  const waiting = new Set<{ readonly check: () => boolean; readonly end: () => void }>();

  /** The disk has the term and the vote before the voter does. A write that throws thus changes neither, and no message leaves. */
  const keep = (nextTerm: number, nextVote: string | undefined): void => {
    disk.vote(nextTerm, nextVote);
    term = nextTerm;
    vote = nextVote;
  };

  /** The term of the entry at a place: 0 for the place 0, and -1 for a place that the log does not have. */
  const termAt = (index: number): number => (index === base() ? (snapshot?.term ?? 0) : (log[index - base() - 1]?.term ?? -1));
  const fields = () => ({ group, seed, from: process, term });
  const arm = (ms: number, run: () => void): void => {
    cancel?.();
    cancel = on ? clock.after(ms, run) : undefined;
  };
  const armElection = (): void => arm(patience * (1 + random()), campaign);
  const settle = (): void => {
    for (const each of [...waiting]) if (each.check()) waiting.delete(each);
  };
  const change = (to: VoterRole, event: string): void => {
    const from = role;
    role = to;
    options.onTransition?.({ machine: "service.machine.authority-voter", instance: `${group}#${process}`, from, on: event, to });
    options.record?.({ kind: "role", group, process, term, from, to });
    if (from === "leader" || to === "leader") logger?.log("info", to === "leader" ? "the voter leads its group" : "the voter does not lead its group", { group, process, term, on: event });
    options.onRole?.(to);
  };
  /** The voter follows: a newer term, or the leader of this term. */
  const follow = (next: number, who: string | undefined, event: string): void => {
    if (next > term) keep(next, undefined);
    leader = who;
    if (role !== "follower") change("follower", event);
    armElection();
    settle();
  };
  const setCommit = (to: number): void => {
    if (to <= commit) return;
    const before = commit;
    commit = to;
    settle();
    options.onCommit?.(commit);
    const { at, voters: now } = changes.at(-1)!;
    if (at > before && at <= commit) changed(now);
    shorten();
  };
  /** This function removes the old decided entries that have no effect. An error of the disk changes nothing, and a later event tries again. */
  const shorten = (): void => {
    if (compact === undefined || commit - Math.max(base(), tried) < compact.after * 2) return;
    const index = commit - compact.after;
    const old = log.slice(0, index - base()).map((entry, at): PlacedEntry<E> => ({ place: base() + at + 1, ...entry }));
    const at = changes.findLastIndex((each) => each.at <= index);
    const next: VoterSnapshot<E> = { index, term: termAt(index), seed, voters: changes[at]!.voters, entries: compact.keep([...(snapshot?.entries ?? []), ...old]) };
    try {
      disk.compact!(next, true);
    } catch (error) {
      tried = commit - compact.after;
      options.record?.({ kind: "compacted", group, process, term, ok: false, index, entries: next.entries.length });
      logger?.log("warn", "the voter did not compact its log", { group, process, term, index, error });
      return;
    }
    log.splice(0, index - base());
    snapshot = next;
    changes = [{ at: index, voters: next.voters }, ...changes.slice(at + 1)];
    options.record?.({ kind: "compacted", group, process, term, ok: true, index, entries: next.entries.length });
  };
  /** The voter takes the snapshot of its leader in the place of its log. */
  const install = (next: VoterSnapshot<E>): void => {
    disk.compact!(next, false);
    const before = members();
    snapshot = next;
    log.length = 0;
    changes = [{ at: next.index, voters: next.voters }];
    commit = next.index;
    options.record?.({ kind: "snapshot", group, process, term, way: "installed", index: next.index });
    logger?.log("info", "the voter took the snapshot of its leader", { group, process, term, index: next.index });
    settle();
    options.onCommit?.(commit);
    if (before.join("\n") !== next.voters.join("\n")) changed(next.voters);
  };
  /** A majority has the last change of the voters. A leader that left the voters tells it to the others, and stops. */
  const changed = (now: readonly string[]): void => {
    options.record?.({ kind: "voters", group, process, term, voters: now });
    logger?.log("info", "the voters of the group changed", { group, process, term, voters: now.join(" ") });
    if (role !== "leader") return;
    for (const [name, peer] of peersOf) if (!now.includes(name) && peer.goal === undefined) peer.until = clock.now() + patience;
    if (now.includes(process)) return;
    broadcast();
    follow(term, undefined, "leave");
  };

  /** The voter asks if a majority supports an election. Its term does not change. */
  const campaign = (): void => {
    leader = undefined;
    // a process that joins or that left starts no election. The next message of a leader starts its timer again
    if (!members().includes(process) && !decided().includes(process)) return;
    change("asking", "timeout");
    supporters = new Set([process]);
    armElection();
    for (const to of members()) if (to !== process) send(to, { ...fields(), kind: "ask", term: term + 1, pre: true, index: head(), last: termAt(head()) });
    if (isElected()) stand();
  };
  /** The voter takes a new term and asks for the votes. */
  const stand = (): void => {
    keep(term + 1, process);
    change("candidate", "support");
    supporters = new Set([process]);
    armElection();
    for (const to of members()) if (to !== process) send(to, { ...fields(), kind: "ask", pre: false, index: head(), last: termAt(head()) });
    if (isElected()) lead();
  };
  const lead = (): void => {
    leader = process;
    peersOf = new Map([...new Set([...members(), ...decided()])].filter((name) => name !== process).map((name) => [name, newPeer()]));
    arm(heartbeat, beat);
    change("leader", "win");
    broadcast();
  };

  const append = (to: string): void => {
    const peer = peersOf.get(to)!;
    const now = clock.now();
    if (snapshot !== undefined && isBehind(peer) && !waits(peer)) {
      peer.copy = now + patience;
      options.record?.({ kind: "snapshot", group, process, term, way: "sent", index: snapshot.index });
      send(to, { ...fields(), kind: "snapshot", index: snapshot.index, last: snapshot.term, voters: snapshot.voters, entries: snapshot.entries, round, sent: now });
      return;
    }
    // while the snapshot is on its way, the message has no entries and only tells that this process leads
    const index = Math.max(peer.next - 1, base());
    send(to, { ...fields(), kind: "append", index, last: termAt(index), entries: isBehind(peer) ? [] : log.slice(index - base(), index - base() + BATCH), commit, round, sent: now });
  };
  /** The log does not have the next entry of this process any more, thus the process needs the snapshot. */
  const isBehind = (peer: Peer): boolean => peer.next <= base();
  const waits = (peer: Peer): boolean => peer.copy !== undefined && clock.now() < peer.copy;
  const broadcast = (): void => {
    round += 1;
    for (const to of peersOf.keys()) append(to);
  };
  /** This function gives the value that a majority of the voters has or passes, when this process has `own`. */
  const byMajority = (own: number, of: (peer: Peer) => number): number =>
    members()
      .map((name) => (name === process ? own : of(peersOf.get(name)!)))
      .sort((a, b) => b - a)[majority() - 1]!;
  // the time counts from the send of the newest message that a majority answered, thus it ends before another voter can win
  const leads = (): boolean => on && role === "leader" && clock.now() - byMajority(clock.now(), (peer) => peer.sent) < patience;
  const beat = (): void => {
    if (!leads()) {
      follow(term, undefined, "alone");
      return;
    }
    arm(heartbeat, beat);
    for (const [name, peer] of peersOf) if (peer.until !== undefined && clock.now() >= peer.until) peersOf.delete(name);
    broadcast();
  };
  const advance = (): void => {
    const index = byMajority(head(), (peer) => peer.match);
    // an event of an older term counts only with an event of this term behind it
    if (termAt(index) === term) setCommit(index);
  };

  const receive = (frame: VoterFrame<E>): void => {
    if (!on) return;
    const why = frame.group !== group ? "group" : frame.seed !== seed ? "seed" : frame.from !== process && (votersOf !== undefined || voters.includes(frame.from)) ? undefined : "stranger";
    if (why !== undefined) {
      options.record?.({ kind: "dropped", group, process, why });
      return;
    }
    const { from } = frame;
    switch (frame.kind) {
      case "ask": {
        const last = termAt(head());
        const fresh = frame.last > last || (frame.last === last && frame.index >= head());
        if (frame.pre) {
          // a voter with a leader supports no election, thus a voter that comes back does not stop that leader
          const granted = fresh && frame.term > term && role !== "leader" && clock.now() - heard >= patience;
          send(from, { ...fields(), kind: "vote", pre: true, granted, term: granted ? frame.term : term });
          return;
        }
        if (frame.term > term) follow(frame.term, undefined, "yield");
        const granted = fresh && frame.term === term && (vote === undefined || vote === from);
        if (granted) {
          keep(term, from);
          armElection();
        }
        send(from, { ...fields(), kind: "vote", pre: false, granted });
        return;
      }
      case "vote":
        if (frame.pre && frame.granted) {
          if (role !== "asking" || frame.term !== term + 1) return;
          supporters.add(from);
          if (isElected()) stand();
          return;
        }
        if (frame.term > term) follow(frame.term, undefined, "yield");
        else if (frame.granted && role === "candidate" && frame.term === term) {
          supporters.add(from);
          if (isElected()) lead();
        }
        return;
      case "append":
      case "snapshot": {
        const { round: asked, sent } = frame;
        const answer = (ok: boolean, index: number): void => send(from, { ...fields(), kind: "kept", ok, index, round: asked, sent });
        if (frame.term < term) {
          answer(false, 0);
          return;
        }
        heard = clock.now();
        follow(frame.term, from, "yield");
        if (frame.kind === "snapshot") {
          // a log that has the entry at the index has each entry before it too
          if (frame.index <= commit || termAt(frame.index) === frame.last) setCommit(frame.index);
          else if (disk.compact === undefined) {
            options.record?.({ kind: "dropped", group, process, why: "snapshot" });
            logger?.log("warn", "the disk of the voter takes no snapshot, thus the voter stays behind", { group, process, term, index: frame.index });
            return;
          } else install({ index: frame.index, term: frame.last, seed, voters: frame.voters, entries: frame.entries });
          answer(true, frame.index);
          return;
        }
        // the snapshot has each entry up to its index, and a majority has these entries
        const skip = Math.max(0, base() - frame.index);
        const start = frame.index + skip;
        const entries = frame.entries.slice(skip);
        if (skip === 0 && termAt(start) !== frame.last) {
          // the leader sends again from a position that the two can share: before the term that does not agree
          let index = Math.min(head(), start - 1);
          const wrong = termAt(start);
          while (index > commit && termAt(index) === wrong) index -= 1;
          answer(false, index);
          return;
        }
        const known = entries.findIndex((entry, at) => termAt(start + at + 1) !== entry.term);
        if (known !== -1) {
          const after = start + known;
          const more = entries.slice(known);
          disk.write(after, more);
          log.splice(after - base(), log.length, ...more);
          readChanges(after);
        }
        const index = start + entries.length;
        setCommit(Math.min(frame.commit, index));
        answer(true, index);
        return;
      }
      case "kept": {
        if (frame.term > term) {
          follow(frame.term, undefined, "yield");
          return;
        }
        const peer = role === "leader" && frame.term === term ? peersOf.get(from) : undefined;
        if (peer === undefined) return;
        peer.round = Math.max(peer.round, frame.round);
        peer.sent = Math.max(peer.sent, frame.sent);
        if (frame.ok) {
          peer.match = Math.max(peer.match, frame.index);
          peer.next = Math.max(peer.next, peer.match + 1);
          if (!isBehind(peer)) peer.copy = undefined;
          advance();
        } else peer.next = Math.max(peer.match, Math.min(peer.next - 1, frame.index)) + 1;
        settle();
        // a process that waits for its snapshot gets the next message at the next heartbeat
        if (role === "leader" && peer.next <= head() && !(isBehind(peer) && waits(peer)) && (!frame.ok || peer.match === frame.index)) append(from);
      }
    }
  };

  /** This function waits until `check` gives an answer, or gives `late` after `ms` milliseconds or at the stop. */
  const wait = <T>(ms: number, late: T, check: () => T | undefined): Promise<T> =>
    new Promise((resolve) => {
      const first = on ? check() : late;
      if (first !== undefined) {
        resolve(first);
        return;
      }
      const end = (value: T): void => {
        stopTimer();
        waiting.delete(each);
        resolve(value);
      };
      const each = {
        check: () => {
          const value = check();
          if (value !== undefined) end(value);
          return value !== undefined;
        },
        end: () => end(late),
      };
      const stopTimer = clock.after(ms, each.end);
      waiting.add(each);
    });

  const votersProblem = (next: readonly string[]): VotersProblem | undefined => {
    if (!leads()) return "not-leader";
    const now = members();
    const [more, fewer] = [next.filter((each) => !now.includes(each)), now.filter((each) => !next.includes(each))];
    if (more.length + fewer.length !== 1 || next.length === 0 || new Set(next).size !== next.length) return "not-one";
    if (changes.at(-1)!.at > commit) return "open-change";
    // without an event of this term, an older leader can have a different change of the voters that is not decided
    if (termAt(commit) !== term) return "no-kept-event";
    const [fresh] = more;
    if (fresh === undefined || fresh === process) return undefined;
    const peer = peersOf.get(fresh);
    return peer?.goal !== undefined && peer.match >= peer.goal ? undefined : "behind";
  };

  return {
    process,
    start: () => {
      if (on) return;
      on = true;
      // a voter that starts does not know if a leader operates, thus it waits as after a message of a leader
      heard = clock.now();
      armElection();
    },
    stop: () => {
      if (!on) return;
      if (role !== "follower") change("follower", "stop");
      on = false;
      leader = undefined;
      cancel?.();
      for (const each of [...waiting]) each.end();
    },
    receive,
    role: () => role,
    term: () => term,
    leader: () => leader,
    leads,
    head,
    commit: () => commit,
    base,
    snapshot: () => snapshot,
    entries: (after = base(), to = head()) => {
      if (after < base()) throw new RangeError(`the log has a snapshot up to the place ${base()}, thus it does not have each entry behind ${after}`);
      return log.slice(after - base(), Math.max(0, to - base()));
    },
    voters: members,
    votersProblem,
    teach: (name, ms) => {
      if (!leads() || name === process) return Promise.resolve(false);
      const at = term;
      let peer = peersOf.get(name);
      if (peer === undefined) {
        peer = newPeer();
        peersOf.set(name, peer);
      }
      const learner = peer;
      if (!members().includes(name)) {
        learner.goal ??= head();
        learner.until = undefined;
      }
      append(name);
      const goal = learner.goal ?? head();
      return wait(ms, false, () => (role !== "leader" || term !== at ? false : learner.match >= goal ? true : undefined));
    },
    propose: (event) => {
      if (!leads()) return undefined;
      const next = votersOf?.(event);
      if (next !== undefined && votersProblem(next) !== undefined) return undefined;
      const entry = { term, event };
      disk.write(head(), [entry]);
      log.push(entry);
      if (next !== undefined) {
        changes.push({ at: head(), voters: next });
        for (const name of next) if (peersOf.has(name)) peersOf.get(name)!.goal = undefined;
      }
      const place = { index: head(), term };
      for (const [to, peer] of peersOf) if (peer.next === head()) append(to);
      advance();
      return place;
    },
    settled: async (place, ms) => {
      const began = clock.now();
      const outcome = await wait<Settled>(ms, "open", () => (commit < place.index ? undefined : place.index < base() ? "open" : termAt(place.index) === place.term ? "kept" : "lost"));
      options.record?.({ kind: "settled", group, process, term: place.term, outcome, ms: clock.now() - began });
      return outcome;
    },
    confirm: (ms) => {
      if (!leads() || termAt(commit) !== term) return Promise.resolve(false);
      const at = term;
      broadcast();
      const asked = round;
      return wait(ms, false, () => (role !== "leader" || term !== at ? false : byMajority(asked, (peer) => peer.round) >= asked ? true : undefined));
    },
  };
};
