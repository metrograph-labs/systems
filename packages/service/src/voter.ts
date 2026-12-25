// A voter of a group: one process of three or more that keep one log together (the Raft algorithm). A majority picks the
// leader of a term, and an event counts only when a majority has it on its disk.
//
// The rules that keep a decision:
// - A voter gives one vote in a term, and it puts the vote on its disk before it answers.
// - A voter gives no vote to a process whose log is older than its own log.
// - A leader counts an event of an older term only together with an event of its own term.
// - The voters change by one process at a time, and each change is an event of the log. A majority of the voters before the
//   change and a majority of the voters after it thus have one voter in common.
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

/**
 * The disk of a voter. Each method returns only when the data stays after a loss of power. A voter that loses its disk
 * must not come back with an empty one: it can then give a second vote in a term.
 */
export interface VoterDisk<E> {
  load(): { readonly term: number; readonly vote: string | undefined; readonly entries: readonly VoterEntry<E>[] };
  /** This method keeps the term and the vote in it. A write that throws keeps the earlier ones, and the voter sends no answer. */
  vote(term: number, vote: string | undefined): void;
  /** This method keeps the first `after` entries, removes each other entry and puts `entries` behind them. */
  write(after: number, entries: readonly VoterEntry<E>[]): void;
}

/** This function makes a disk in memory. The seed is the log that the group had before it had voters. */
export const memoryDisk = <E>(seed: readonly E[] = []): VoterDisk<E> => {
  let term = 0;
  let vote: string | undefined;
  let entries: readonly VoterEntry<E>[] = seed.map((event) => ({ term: 0, event }));
  return {
    load: () => ({ term, vote, entries }),
    vote: (nextTerm, nextVote) => {
      term = nextTerm;
      vote = nextVote;
    },
    write: (after, more) => {
      entries = [...entries.slice(0, after), ...more];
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
  /** A voter has the log of the leader up to `index`, or it tells the leader to send from `index` when `ok` is false. */
  | (FrameBase & { readonly kind: "kept"; readonly ok: boolean; readonly index: number; readonly round: number; readonly sent: number });

/** The place of an event in the log of a group. */
export interface VoterPlace {
  readonly index: number;
  readonly term: number;
}

/**
 * The end of a proposal. A majority has the event (`kept`), or another event has its place (`lost`). With `open`, the voter
 * did not learn it in time, and the event can count later.
 */
export type Settled = "kept" | "lost" | "open";

/** One record of a voter, for metrics and tests. */
export type VoterRecord =
  | { readonly kind: "role"; readonly group: string; readonly process: string; readonly term: number; readonly from: VoterRole; readonly to: VoterRole }
  /** `ms` is the time from the proposal to its end. */
  | { readonly kind: "settled"; readonly group: string; readonly process: string; readonly term: number; readonly outcome: Settled; readonly ms: number }
  /** A majority has a change of the voters, and this process knows it. `voters` is the new list. */
  | { readonly kind: "voters"; readonly group: string; readonly process: string; readonly term: number; readonly voters: readonly string[] }
  | { readonly kind: "dropped"; readonly group: string; readonly process: string; readonly why: "group" | "seed" | "stranger" };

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
  /** This method gives the entries from the position `after`, up to the position `to`. */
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

/** The most entries in one message. A voter that is far behind gets the rest in the next messages. */
const BATCH = 512;

/**
 * This function opens a voter of a group. It throws a `RangeError` when a name is there two times. Without the option
 * `votersOf`, a process that is not one of the voters gives one. A time that is not above 0 also gives one.
 */
export const openVoter = <E>(options: VoterOptions<E>): Voter<E> => {
  const { group, process, voters, votersOf, disk, send, heartbeat = 100, patience = heartbeat * 10, clock = realClock, random = Math.random, logger } = options;
  if ((votersOf === undefined && !voters.includes(process)) || new Set(voters).size !== voters.length) throw new RangeError(`the process ${process} is not one time in the voters ${voters.join(", ")}`);
  if (!(heartbeat > 0 && patience > heartbeat && Number.isFinite(patience))) throw new RangeError(`the patience is a finite time above the heartbeat, and the heartbeat is above 0, not ${patience} and ${heartbeat}`);

  const loaded = disk.load();
  let { term, vote } = loaded;
  const log = [...loaded.entries];
  const old = log.findIndex((entry) => entry.term > 0);
  // each voter has the seed, thus each event of the seed counts from the start
  const seeded = old === -1 ? log.length : old;
  const seed = JSON.stringify([seeded, log[seeded - 1]?.event ?? null]);
  let commit = seeded;

  // the first voters, and each change of them in the log, also a change that no majority has yet
  const changes: { readonly at: number; readonly voters: readonly string[] }[] = [{ at: 0, voters }];
  /** This function reads the changes of the voters again behind the position `after`. */
  const readChanges = (after: number): void => {
    while (changes.at(-1)!.at > after) changes.pop();
    if (votersOf === undefined) return;
    for (let at = after; at < log.length; at += 1) {
      const next = votersOf(log[at]!.event);
      if (next !== undefined) changes.push({ at: at + 1, voters: next });
    }
  };
  readChanges(0);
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
  interface Peer {
    match: number;
    next: number;
    round: number;
    sent: number;
    /** A process that is no voter yet: the length of the log that it must have first. */
    goal?: number | undefined;
    /** A process that left the voters gets the log until this time. Thus it learns that a majority has its removal. */
    until?: number | undefined;
  }
  let peersOf = new Map<string, Peer>();
  const newPeer = (): Peer => ({ match: 0, next: log.length + 1, round: 0, sent: clock.now() });
  const waiting = new Set<{ readonly check: () => boolean; readonly end: () => void }>();

  /** The disk has the term and the vote before the voter does. A write that throws thus changes neither, and no message leaves. */
  const keep = (nextTerm: number, nextVote: string | undefined): void => {
    disk.vote(nextTerm, nextVote);
    term = nextTerm;
    vote = nextVote;
  };

  const termAt = (index: number): number => (index === 0 ? 0 : (log[index - 1]?.term ?? -1));
  const base = () => ({ group, seed, from: process, term });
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
    for (const to of members()) if (to !== process) send(to, { ...base(), kind: "ask", term: term + 1, pre: true, index: log.length, last: termAt(log.length) });
    if (isElected()) stand();
  };
  /** The voter takes a new term and asks for the votes. */
  const stand = (): void => {
    keep(term + 1, process);
    change("candidate", "support");
    supporters = new Set([process]);
    armElection();
    for (const to of members()) if (to !== process) send(to, { ...base(), kind: "ask", pre: false, index: log.length, last: termAt(log.length) });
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
    const index = peer.next - 1;
    send(to, { ...base(), kind: "append", index, last: termAt(index), entries: log.slice(index, index + BATCH), commit, round, sent: clock.now() });
  };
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
    const index = byMajority(log.length, (peer) => peer.match);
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
        const last = termAt(log.length);
        const fresh = frame.last > last || (frame.last === last && frame.index >= log.length);
        if (frame.pre) {
          // a voter with a leader supports no election, thus a voter that comes back does not stop that leader
          const granted = fresh && frame.term > term && role !== "leader" && clock.now() - heard >= patience;
          send(from, { ...base(), kind: "vote", pre: true, granted, term: granted ? frame.term : term });
          return;
        }
        if (frame.term > term) follow(frame.term, undefined, "yield");
        const granted = fresh && frame.term === term && (vote === undefined || vote === from);
        if (granted) {
          keep(term, from);
          armElection();
        }
        send(from, { ...base(), kind: "vote", pre: false, granted });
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
      case "append": {
        const { round: asked, sent } = frame;
        if (frame.term < term) {
          send(from, { ...base(), kind: "kept", ok: false, index: 0, round: asked, sent });
          return;
        }
        heard = clock.now();
        follow(frame.term, from, "yield");
        if (termAt(frame.index) !== frame.last) {
          // the leader sends again from a position that the two can share: before the term that does not agree
          let index = Math.min(log.length, frame.index - 1);
          const wrong = termAt(frame.index);
          while (index > commit && termAt(index) === wrong) index -= 1;
          send(from, { ...base(), kind: "kept", ok: false, index, round: asked, sent });
          return;
        }
        const known = frame.entries.findIndex((entry, at) => termAt(frame.index + at + 1) !== entry.term);
        if (known !== -1) {
          const after = frame.index + known;
          const more = frame.entries.slice(known);
          disk.write(after, more);
          log.splice(after, log.length, ...more);
          readChanges(after);
        }
        const index = frame.index + frame.entries.length;
        setCommit(Math.min(frame.commit, index));
        send(from, { ...base(), kind: "kept", ok: true, index, round: asked, sent });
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
          advance();
        } else peer.next = Math.max(peer.match, Math.min(peer.next - 1, frame.index)) + 1;
        settle();
        if (role === "leader" && peer.next <= log.length && (!frame.ok || peer.match === frame.index)) append(from);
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
    head: () => log.length,
    commit: () => commit,
    entries: (after = 0, to = log.length) => log.slice(after, to),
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
        learner.goal ??= log.length;
        learner.until = undefined;
      }
      append(name);
      const goal = learner.goal ?? log.length;
      return wait(ms, false, () => (role !== "leader" || term !== at ? false : learner.match >= goal ? true : undefined));
    },
    propose: (event) => {
      if (!leads()) return undefined;
      const next = votersOf?.(event);
      if (next !== undefined && votersProblem(next) !== undefined) return undefined;
      const entry = { term, event };
      disk.write(log.length, [entry]);
      log.push(entry);
      if (next !== undefined) {
        changes.push({ at: log.length, voters: next });
        for (const name of next) if (peersOf.has(name)) peersOf.get(name)!.goal = undefined;
      }
      const place = { index: log.length, term };
      for (const [to, peer] of peersOf) if (peer.next === log.length) append(to);
      advance();
      return place;
    },
    settled: async (place, ms) => {
      const began = clock.now();
      const outcome = await wait<Settled>(ms, "open", () => (commit < place.index ? undefined : termAt(place.index) === place.term ? "kept" : "lost"));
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
