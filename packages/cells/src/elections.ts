import type { AuthorityEvent, Lease } from "@mark1russell7/service/authority";
import type { ClaimHolder, Elected, VoterFrame } from "@mark1russell7/service/elected";
import { claimHolder, memoryDisk, openElected } from "@mark1russell7/service/elected";
import type { Clock } from "@mark1russell7/algebra/clock";
import { fakeClock, fakeWallClock } from "@mark1russell7/algebra/clock";
import { NO_FAULTS, messageChannel } from "@mark1russell7/harness/shares";
import type { FaultPlan } from "@mark1russell7/rigor-chaos";
import { faultPlan } from "@mark1russell7/rigor-chaos";
import { mulberry32, seedOf } from "@mark1russell7/rigor-generators";

/**
 * The lab of an elected arbiter (SYS-171). Three hosts share a queue of jobs, and each host is a voter of the arbiter. A
 * host operates a job only with a claim, and it renews its claims at the writer. The lab stops the writer, cuts the link of
 * a host and steps the wall clocks. A fourth host can take the place of a lost one. The messages also go through a fault plan.
 *
 * The voters, the arbiter and the owner of the claims are the code of the service package. The lab is on a virtual clock.
 * `electionFindings` reads only the trace, thus a lab of real hosts can write the same trace.
 */

export const ELECTION_HOSTS = ["host-a", "host-b", "host-c"] as const;
/** These names are the three first hosts, and the host that starts only with the act `add`. */
export const ELECTION_GROUP = [...ELECTION_HOSTS, "host-d"] as const;
export type ElectionHost = (typeof ELECTION_GROUP)[number];

/**
 * These names are the rules of the group. A test breaks one rule at a time.
 *
 * - `disk`: a voter keeps its log and its vote on its disk.
 * - `majority`: an event counts only when a majority has it.
 * - `newest`: a voter gives no vote to a host with an older log.
 * - `stop`: a host that cannot renew the claim of a job stops that job.
 * - `clock`: a host counts the life of a claim on its monotonic clock, not on its wall clock.
 * - `release`: a release names its claim, and the host does not claim the job again before the answer.
 */
export const ELECTION_RULES = ["disk", "majority", "newest", "stop", "clock", "release"] as const;
export type ElectionRule = (typeof ELECTION_RULES)[number];

/** These names are the checks of the lab. */
export const ELECTION_CHECKS = ["leader", "decision", "owner"] as const;
export type ElectionCheck = (typeof ELECTION_CHECKS)[number];

/**
 * This type is the host of an act. It is a name, or the host with the newest epoch (`leader`). A `follower` is a host that is
 * up, has its link and does not lead.
 */
export type ElectionTarget = ElectionHost | "leader" | "follower";

/**
 * This type is one act of the lab, at a time in ms.
 *
 * - `heal` gives the link back to each host, and `wake` starts each stopped host.
 * - `add` starts the fourth host, and the writer makes it a voter.
 * - `remove` takes the first host that is down out of the voters.
 */
export type ElectionAct =
  | { readonly at: number; readonly act: "stop" | "cut"; readonly host: ElectionTarget }
  | { readonly at: number; readonly act: "step"; readonly host: ElectionTarget; readonly by: number }
  | { readonly at: number; readonly act: "heal" | "wake" | "add" | "remove" };

/** This record is the inputs of one run. Each time is in ms. */
export interface ElectionRun {
  /** These times are the arrivals of the jobs in the queue. The number of a job is its position. */
  readonly jobs: readonly number[];
  /** This time is the work of a job. A job that stops starts again from its begin. */
  readonly work: number;
  readonly acts: readonly ElectionAct[];
  readonly plan: FaultPlan;
  readonly end: number;
  readonly latency: number;
  readonly heartbeat: number;
  readonly patience: number;
  readonly ttl: number;
  readonly grace: number;
  /** The seed of the election times. */
  readonly seed: string;
  /** The newest events that stay in each log. A snapshot has the place of the older ones. Without it, a log keeps each event. */
  readonly compactAfter?: number | undefined;
}

/** This value is the format of a trace. */
export const ELECTIONS_TRACE_FORMAT = "cells-elections/1";

/** This type is one line of a trace. Each time is in ms, on one clock. */
export type ElectionEvent =
  | { readonly ev: "act"; readonly at: number; readonly act: ElectionAct["act"]; readonly host?: ElectionHost | undefined; readonly by?: number | undefined }
  /** The host became the writer of an epoch. */
  | { readonly ev: "epoch"; readonly at: number; readonly host: ElectionHost; readonly epoch: number }
  /** The host told that the event `what` counts at the position `seq` of the log. */
  | { readonly ev: "kept"; readonly at: number; readonly host: ElectionHost; readonly seq: number; readonly what: string }
  /** A job started, came to its end, or stopped before its end. */
  | { readonly ev: "job"; readonly at: number; readonly host: ElectionHost; readonly job: number; readonly act: "start" | "end" | "stop" }
  /** The events that count on a host at the end of the run. With a snapshot, they start behind the position `base`, and `old` is the events of the snapshot. */
  | { readonly ev: "log"; readonly at: number; readonly host: ElectionHost; readonly events: readonly string[]; readonly base?: number | undefined; readonly old?: readonly PlacedText[] | undefined };

/** This record is an event of a snapshot: its position in the log, and its text. */
export interface PlacedText {
  readonly seq: number;
  readonly what: string;
}

/** This record is one break of a check. */
export interface ElectionFinding {
  readonly check: ElectionCheck;
  readonly at: number;
  readonly why: string;
}

/**
 * This function gives each break of the three checks in a trace.
 *
 * - `leader`: no epoch has two leaders.
 * - `decision`: each event that counted is in the log of each host at its position, and one or more logs have it. A snapshot can have
 *   no event at a position, but it has no different one.
 * - `owner`: no job operates on two hosts at the same time.
 */
export const electionFindings = (events: readonly ElectionEvent[]): readonly ElectionFinding[] => {
  const findings: ElectionFinding[] = [];
  const leaders = new Map<number, ElectionHost>();
  const kept = new Map<number, string>();
  const active = new Map<number, Set<ElectionHost>>();
  const lost = (at: number, seq: number, before: string, now: string | undefined): void => {
    findings.push({ check: "decision", at, why: `the event ${seq} was "${before}", and it is ${now === undefined ? "in no log" : `"${now}"`}` });
  };
  let longest: { readonly at: number; readonly head: number } | undefined;
  for (const event of events) {
    const { at } = event;
    if (event.ev === "epoch") {
      const before = leaders.get(event.epoch);
      if (before !== undefined && before !== event.host) findings.push({ check: "leader", at, why: `the epoch ${event.epoch} has the leaders ${before} and ${event.host}` });
      leaders.set(event.epoch, event.host);
    } else if (event.ev === "kept") {
      const before = kept.get(event.seq);
      if (before !== undefined && before !== event.what) lost(at, event.seq, before, event.what);
      kept.set(event.seq, event.what);
    } else if (event.ev === "job") {
      const on = active.get(event.job) ?? new Set();
      active.set(event.job, on);
      if (event.act !== "start") on.delete(event.host);
      else {
        const other = [...on].find((host) => host !== event.host);
        if (other !== undefined) findings.push({ check: "owner", at, why: `the job ${event.job} starts on ${event.host}, and it operates on ${other}` });
        on.add(event.host);
      }
    } else if (event.ev === "log") {
      const { base = 0, old = [] } = event;
      for (const { seq, what } of [...old, ...event.events.map((each, index) => ({ seq: base + index + 1, what: each }))]) {
        const before = kept.get(seq);
        if (before !== undefined && before !== what) lost(at, seq, before, what);
        kept.set(seq, what);
      }
      const head = base + event.events.length;
      if (longest === undefined || head > longest.head) longest = { at, head };
    }
  }
  if (longest !== undefined) for (const [seq, what] of kept) if (seq > longest.head) lost(longest.at, seq, what, undefined);
  return findings;
};

/** This record is the trace of one run. */
export interface ElectionTrace {
  readonly format: typeof ELECTIONS_TRACE_FORMAT;
  readonly events: readonly ElectionEvent[];
  /** These jobs did not come to their end in the run. */
  readonly waiting: readonly number[];
}

/** This record is a claim of a job in a message: the job, and the position of the event in the log. */
interface Held {
  readonly job: string;
  readonly seq: number;
}

/** This type is a message between two hosts: a message of a voter, a question of an owner to the writer, or its answer. */
type Frame =
  | { readonly kind: "voter"; readonly frame: VoterFrame<AuthorityEvent> }
  | { readonly kind: "ask"; readonly id: number; readonly owner: string; readonly does: "claim" | "renew" | "release"; readonly job: string; readonly seq?: number | undefined }
  /** `held` is the claims of the owner. It is null when the writer refuses, or when the host is not the writer. */
  | { readonly kind: "answer"; readonly id: number; readonly owner: string; readonly held: readonly Held[] | null; readonly gone: boolean };

const TREE: Lease = {
  id: "group",
  size: { vms: 48 },
  holder: "group",
  arbiter: { kind: "elected", voters: ELECTION_HOSTS },
  children: ELECTION_HOSTS.map((host) => ({ id: `box-${host}`, size: { vms: 16 }, holder: host, machine: host, children: [] })),
};

/** This function gives the text of an event in a trace. */
const eventText = (event: AuthorityEvent): string => {
  if (event.type === "epoch") return `epoch ${event.epoch} ${event.writer}`;
  if (event.type === "voters") return `voters ${event.voters.join(" ")}`;
  return event.type === "grant" ? `grant ${event.child}` : `${event.type} ${event.job} ${event.owner}`;
};

/** This function gives the next step from the current voters to the wanted hosts: one new host first, and then one removal. */
const nextVoters = (now: readonly string[], wanted: ReadonlySet<string>): readonly string[] | undefined => {
  const fresh = [...wanted].find((name) => !now.includes(name));
  if (fresh !== undefined) return [...now, fresh];
  const lost = now.find((name) => !wanted.has(name));
  return lost === undefined ? undefined : now.filter((name) => name !== lost);
};

/** This record is what a host needs from the lab. */
interface World {
  readonly clock: Clock;
  /** The wall clock of each host. A step moves it. */
  readonly wall: (host: ElectionHost) => { now(): number };
  readonly run: ElectionRun;
  readonly listed: () => readonly { readonly job: number; readonly since: number }[];
  readonly send: (from: ElectionHost, to: ElectionHost, frame: Frame) => void;
  readonly done: (job: number) => void;
  /** These hosts are the voters that the operator wants. The writer changes its voters to them. */
  readonly wanted: ReadonlySet<string>;
  readonly tell: (event: ElectionEvent) => void;
}

/** This function makes one host: a voter, the arbiter and an owner of jobs. `broken` names the rules that it does not follow. */
const openHost = (self: ElectionHost, world: World, broken: readonly ElectionRule[]) => {
  const { clock, run } = world;
  const keeps = (rule: ElectionRule): boolean => !broken.includes(rule);
  const place = ELECTION_GROUP.indexOf(self);
  let disk = memoryDisk<AuthorityEvent>();
  // a host that starts again is a new owner: its old jobs are gone, and an old message has no claim of the new owner
  let life = 0;
  let stopLife: (() => void) | undefined;
  let current: { readonly elected: Elected; readonly receive: (from: ElectionHost, frame: Frame) => void } | undefined;

  const start = (): void => {
    life += 1;
    const owner = `${self}#${life}`;
    if (!keeps("disk")) disk = memoryDisk();
    let on = true;
    const tell = (seq: number): void => {
      const { voter } = elected;
      // a second claim of one owner gives its first event, and that event can be in the snapshot
      const event = seq > voter.base() ? voter.entries(seq - 1, seq)[0]?.event : voter.snapshot()?.entries.find((entry) => entry.place === seq)?.event;
      if (event !== undefined) world.tell({ ev: "kept", at: clock.now(), host: self, seq, what: eventText(event) });
    };
    const elected = openElected({
      tree: TREE,
      lease: "group",
      process: self,
      joins: place >= ELECTION_HOSTS.length,
      disk,
      claims: { ttl: run.ttl, grace: run.grace },
      heartbeat: run.heartbeat,
      patience: run.patience,
      compactAfter: run.compactAfter,
      clock,
      wall: world.wall(self),
      random: mulberry32(seedOf(`${run.seed}/${owner}`)),
      send: (to, frame) => {
        world.send(self, to as ElectionHost, { kind: "voter", frame: frame.kind === "ask" && !keeps("newest") ? { ...frame, index: Number.MAX_SAFE_INTEGER, last: Number.MAX_SAFE_INTEGER } : frame });
        if (frame.kind !== "append" || keeps("majority")) return;
        const { group, seed, term, round, sent } = frame;
        const forged = { kind: "kept", ok: true, group, seed, term, round, sent, from: to, index: frame.index + frame.entries.length } as const;
        clock.after(0, () => elected.voter.receive(forged));
      },
      onEpoch: (epoch) => {
        if (epoch === undefined) return;
        world.tell({ ev: "epoch", at: clock.now(), host: self, epoch });
        const entries = elected.voter.entries();
        const seq = entries.findLastIndex(({ event }) => event.type === "epoch" && event.epoch === epoch);
        tell(elected.voter.base() + seq + 1);
      },
    });

    /** The questions of this owner that have no answer. A question ends at the end of the life of its claim. */
    const asked = new Map<number, (held: readonly Held[] | null, gone: boolean) => void>();
    let ids = 0;
    const ask = (does: "claim" | "renew" | "release", job: string, seq?: number): Promise<{ readonly held: readonly Held[] | null; readonly gone: boolean }> =>
      new Promise((resolve) => {
        const writer = elected.epoch() === undefined ? elected.voter.leader() : self;
        const id = (ids += 1);
        const cancel = clock.after(run.ttl, () => end(null, false));
        const end = (held: readonly Held[] | null, gone: boolean): void => {
          cancel();
          asked.delete(id);
          if (on) resolve({ held, gone });
        };
        asked.set(id, end);
        if (writer !== undefined) world.send(self, writer as ElectionHost, { kind: "ask", id, owner, does, job, seq });
      });
    /** The writer does the question of an owner. */
    const answer = async (frame: Extract<Frame, { readonly kind: "ask" }>): Promise<{ readonly held: readonly Held[] | null; readonly gone: boolean }> => {
      if (frame.does === "renew") return { held: (await elected.renew(frame.owner)) ?? null, gone: false };
      if (frame.does === "claim") {
        const result = await elected.claim(frame.job, frame.owner);
        if (result.ok && on) tell(result.claim.seq);
        return { held: result.ok ? [result.claim] : null, gone: false };
      }
      const result = await elected.release(frame.job, frame.owner, frame.seq);
      if (result.ok && on) tell(result.seq);
      return { held: null, gone: result.ok || result.refusal.kind === "claimed" };
    };

    const claiming = new Set<string>();
    const leaving = new Set<string>();
    const operating = new Map<string, () => void>();
    /** This function asks for the release of a claim until the writer answers. */
    const leave = async (job: string, seq: number): Promise<void> => {
      if (leaving.has(job)) return;
      leaving.add(job);
      while (!(await ask("release", job, keeps("release") ? seq : undefined)).gone) await new Promise<void>((resolve) => clock.after(1_000, resolve));
      leaving.delete(job);
    };
    const seqs = new Map<string, number>();
    const halt = (job: string): void => {
      const cancel = operating.get(job);
      if (cancel === undefined) return;
      cancel();
      operating.delete(job);
      world.tell({ ev: "job", at: clock.now(), host: self, job: Number(job), act: "stop" });
    };
    const holder: ClaimHolder = claimHolder({
      owner,
      ttl: run.ttl,
      clock: keeps("clock") ? clock : { now: world.wall(self).now, after: clock.after },
      renew: async () => {
        const { held } = await ask("renew", "");
        if (held === null) return undefined;
        // a claim of a job that this host does not operate goes back
        for (const { job, seq } of held) if (!operating.has(job) && !claiming.has(job)) void leave(job, seq);
        return held.map(({ job }) => job);
      },
      stop: (job) => (keeps("stop") ? halt(job) : undefined),
    });
    const now = keeps("clock") ? clock.now : world.wall(self).now;
    const take = async (job: number): Promise<void> => {
      const name = String(job);
      claiming.add(name);
      const began = now();
      const { held } = await ask("claim", name);
      claiming.delete(name);
      const [claim] = held ?? [];
      if (claim === undefined) return;
      if (!world.listed().some((each) => each.job === job) || !holder.add(name, began)) {
        void leave(name, claim.seq);
        return;
      }
      seqs.set(name, claim.seq);
      world.tell({ ev: "job", at: clock.now(), host: self, job, act: "start" });
      operating.set(
        name,
        clock.after(run.work, () => {
          operating.delete(name);
          holder.remove(name);
          world.tell({ ev: "job", at: clock.now(), host: self, job, act: "end" });
          world.done(job);
          void leave(name, seqs.get(name)!);
        }),
      );
    };
    let changing = false;
    /** The writer changes its voters by one host at a time, until they are the wanted hosts. A refusal is not the end: the next tick asks again. */
    const changeVoters = async (): Promise<void> => {
      const next = nextVoters(elected.voter.voters(), world.wanted);
      if (changing || next === undefined || elected.epoch() === undefined) return;
      changing = true;
      const result = await elected.changeVoters(next);
      changing = false;
      if (result.ok && on) tell(result.seq);
    };
    const tick = (): void => {
      if (!on) return;
      clock.after(1_000, tick);
      void changeVoters();
      for (const silent of elected.expired()) void elected.takeBack(silent);
      for (const { job, since } of world.listed()) {
        const name = String(job);
        if (operating.has(name) || claiming.has(name) || (leaving.has(name) && keeps("release"))) continue;
        // each job has a first host, and each other host asks for a job that waits for a long time
        if (job % ELECTION_HOSTS.length === place || clock.now() - since > run.ttl) void take(job);
      }
    };
    clock.after(100 * place, tick);
    elected.start();

    current = {
      elected,
      receive: (from, frame) => {
        if (frame.kind === "voter") elected.voter.receive(frame.frame);
        else if (frame.kind === "answer") {
          if (frame.owner === owner) asked.get(frame.id)?.(frame.held, frame.gone);
        } else
          void answer(frame).then(({ held, gone }) => {
            if (on) world.send(self, from, { kind: "answer", id: frame.id, owner: frame.owner, held, gone });
          });
      },
    };
    stopLife = () => {
      for (const job of [...operating.keys()]) halt(job);
      on = false;
      holder.close();
      elected.stop();
      current = undefined;
    };
  };

  return {
    self,
    start,
    stop: () => stopLife?.(),
    up: () => current !== undefined,
    receive: (from: ElectionHost, frame: Frame) => current?.receive(from, frame),
    log: () => {
      if (current === undefined) return undefined;
      const { voter } = current.elected;
      const snapshot = voter.snapshot();
      return {
        events: voter.entries(voter.base(), voter.commit()).map(({ event }) => eventText(event)),
        ...(snapshot === undefined ? {} : { base: snapshot.index, old: snapshot.entries.map(({ place: seq, event }) => ({ seq, what: eventText(event) })) }),
      };
    },
  };
};

/** This function does one run of the lab on a virtual clock, and gives its trace. */
export const electionsTrace = async (run: ElectionRun, broken: readonly ElectionRule[] = []): Promise<ElectionTrace> => {
  const events: ElectionEvent[] = [];
  const clock = fakeClock();
  const channel = messageChannel(run.plan, run.latency);
  const frames = new Map<string, number>();
  const cut = new Set<ElectionHost>();
  const wanted = new Set<string>(ELECTION_HOSTS);
  const done = new Set<number>();
  const isCut = (from: ElectionHost, to: ElectionHost): boolean => cut.has(from) !== cut.has(to);
  const walls = Object.fromEntries(ELECTION_GROUP.map((host) => [host, fakeWallClock(1_000_000_000, clock)])) as Record<ElectionHost, ReturnType<typeof fakeWallClock>>;
  const world: World = {
    clock,
    wall: (host) => walls[host],
    run,
    listed: () => run.jobs.flatMap((since, job) => (since <= clock.now() && !done.has(job) ? [{ job, since }] : [])),
    send: (from, to, frame) => {
      const receive = (): unknown => hosts.find((host) => host.self === to)!.receive(from, frame);
      if (from === to) {
        clock.after(0, receive);
        return;
      }
      const [a, b] = [ELECTION_GROUP.indexOf(from), ELECTION_GROUP.indexOf(to)];
      // each pair of hosts has its own link: 0 to 2 between the first three, and 3 to 5 to the fourth
      const [link, direction] = [Math.max(a, b) < ELECTION_HOSTS.length ? a + b - 1 : Math.min(a, b) + ELECTION_HOSTS.length, a < b ? "up" : "down"] as const;
      const count = frames.get(`${link}/${direction}`) ?? 0;
      frames.set(`${link}/${direction}`, count + 1);
      const arrivals = channel(link, direction, count, clock.now());
      if (isCut(from, to)) return;
      // a cut also loses each message that is on the link
      for (const at of arrivals) clock.after(at - clock.now(), () => (isCut(from, to) ? undefined : receive()));
    },
    done: (job) => done.add(job),
    wanted,
    tell: (event) => events.push(event),
  };
  const hosts = ELECTION_GROUP.map((host) => openHost(host, world, broken));
  /** The fourth host is a host of the lab only after the act `add`. */
  const isIn = (host: ElectionHost): boolean => wanted.has(host);
  const find = (target: ElectionTarget): ElectionHost | undefined => {
    const leader = events.findLast((event) => event.ev === "epoch")?.host;
    if (target === "leader") return leader;
    return target === "follower" ? hosts.find((host) => host.self !== leader && host.up() && !cut.has(host.self))?.self : target;
  };
  for (const act of run.acts)
    clock.after(act.at, () => {
      const host = "host" in act ? find(act.host) : undefined;
      events.push({ ev: "act", at: act.at, act: act.act, ...(host === undefined ? {} : { host }), ...("by" in act ? { by: act.by } : {}) });
      if (act.act === "heal") cut.clear();
      else if (act.act === "wake") {
        for (const each of hosts) if (!each.up() && isIn(each.self)) each.start();
      } else if (act.act === "add") {
        for (const each of hosts)
          if (!isIn(each.self)) {
            wanted.add(each.self);
            if (!each.up()) each.start();
          }
      } else if (act.act === "remove") {
        const lost = hosts.find((each) => !each.up() && isIn(each.self));
        if (lost !== undefined) wanted.delete(lost.self);
      }
      if (host === undefined) return;
      if (act.act === "cut") cut.add(host);
      else if (act.act === "stop") hosts.find((each) => each.self === host)!.stop();
      else if (act.act === "step") walls[host].set(walls[host].now() + act.by);
    });
  for (const host of hosts) if (isIn(host.self)) host.start();
  // each advance also removes the old timers, thus small steps keep the queue short
  for (let at = 0; at < run.end; at += 500) await clock.advance(500);
  for (const host of hosts) {
    const log = host.log();
    if (log !== undefined) events.push({ ev: "log", at: clock.now(), host: host.self, ...log });
    host.stop();
  }
  return { format: ELECTIONS_TRACE_FORMAT, events, waiting: run.jobs.map((_, job) => job).filter((job) => !done.has(job)) };
};

/** These inputs are a run with no act of the lab: a job each two seconds, for one minute. */
export const ELECTIONS_RUN: Omit<ElectionRun, "acts" | "plan"> = {
  jobs: Array.from({ length: 30 }, (_, job) => job * 2_000),
  work: 12_000,
  end: 120_000,
  latency: 20,
  heartbeat: 300,
  patience: 1_500,
  ttl: 6_000,
  grace: 1_000,
  seed: "elections",
};

/** These acts are the base of the lab: the writer stops, then a link cut and a step of a clock, then all come back. */
export const ELECTIONS_ACTS: readonly ElectionAct[] = [
  { at: 15_000, act: "stop", host: "leader" },
  { at: 25_000, act: "wake" },
  { at: 32_000, act: "cut", host: "leader" },
  { at: 33_000, act: "step", host: "leader", by: -60_000 },
  { at: 50_000, act: "heal" },
];

/**
 * This function gives the acts of a sweep, each at eight points of a second.
 *
 * 1. The writer stops, and it comes back.
 * 2. The link of the writer is cut, and the wall clock of the writer steps back.
 * 3. The link of a follower is cut, and its wall clock steps back. It comes back when the writer stops.
 * 4. The third host starts again while a follower is cut and the writer is down. Then the two old hosts are a majority.
 * 5. The writer stops for a short time, and each clock steps forward or back.
 * 6. A follower stops for ever, and the fourth host takes its place. Then the writer also stops for ever.
 */
export const electionActs = (): readonly (readonly ElectionAct[])[] =>
  Array.from({ length: 8 }, (_, index) => 15_000 + index * 130).flatMap((at): (readonly ElectionAct[])[] => [
    [
      { at, act: "stop", host: "leader" },
      { at: at + 12_000, act: "wake" },
    ],
    [
      { at, act: "cut", host: "leader" },
      { at: at + 500, act: "step", host: "leader", by: -60_000 },
      { at: at + 25_000, act: "heal" },
    ],
    [
      { at, act: "cut", host: "follower" },
      { at: at + 400, act: "step", host: "host-b", by: -60_000 },
      { at: at + 400, act: "step", host: "host-c", by: -60_000 },
      { at: at + 20_000, act: "heal" },
      { at: at + 20_010, act: "stop", host: "leader" },
      { at: at + 40_000, act: "wake" },
    ],
    [
      { at, act: "cut", host: "follower" },
      { at: at + 10_000, act: "stop", host: "leader" },
      { at: at + 10_100, act: "stop", host: "follower" },
      { at: at + 10_200, act: "wake" },
      { at: at + 10_210, act: "stop", host: "leader" },
      { at: at + 10_300, act: "heal" },
      { at: at + 30_000, act: "wake" },
    ],
    [
      { at, act: "stop", host: "leader" },
      { at: at + 300, act: "wake" },
      ...ELECTION_HOSTS.map((host, each): ElectionAct => ({ at: at + 5_000, act: "step", host, by: (each - 1) * 3_600_000 })),
    ],
    [
      { at, act: "stop", host: "follower" },
      { at: at + 1_000, act: "add" },
      { at: at + 1_100, act: "remove" },
      { at: at + 16_000, act: "stop", host: "leader" },
    ],
  ]);

/** This record is the answer of a sweep. */
export interface ElectionSweep {
  readonly runs: number;
  /** These counts are the runs with a break of each check. */
  readonly broken: Readonly<Record<ElectionCheck, number>>;
  /** This count is the runs with two or more epochs. A sweep with none does not test an election. */
  readonly moved: number;
  /** This count is the runs in which a host stopped a job before its end. A sweep with none does not test the claims. */
  readonly halted: number;
  /** This count is the runs in which a job did not come to its end. */
  readonly stuck: number;
  /** This count is the runs in which each host that is up at the end has a snapshot in the place of its old events. */
  readonly shortened: number;
  readonly first: { readonly acts: readonly ElectionAct[]; readonly plan: FaultPlan; readonly findings: readonly ElectionFinding[] } | null;
}

/** These options are the faults of a sweep, their seed, and the length of the logs. */
export interface ElectionSweepOptions {
  readonly drawn?: number;
  readonly seed?: string;
  readonly compactAfter?: number | undefined;
}

/** This function operates the lab with each set of acts, one time with no other fault and `drawn` times with faults of the messages. */
export const sweepElections = async (broken: readonly ElectionRule[] = [], options: ElectionSweepOptions = {}): Promise<ElectionSweep> => {
  const { drawn = 2, seed = "elections", compactAfter } = options;
  const counts: Record<ElectionCheck, number> = { leader: 0, decision: 0, owner: 0 };
  let [runs, moved, halted, stuck, shortened] = [0, 0, 0, 0, 0];
  let first: ElectionSweep["first"] = null;
  for (const [index, acts] of electionActs().entries()) {
    const plans = Array.from({ length: drawn }, (_, draw) =>
      faultPlan(
        {
          connections: acts.some((act) => act.act === "add") ? 6 : 3,
          perConnection: 16,
          kinds: { drop: 3, duplicate: 3, delay: 3, reorder: 3 },
          within: { frame: ELECTIONS_RUN.end / ELECTIONS_RUN.heartbeat },
          ranges: { dropCount: [1, 6], delayMs: [100, 9_000], delayForMs: [1, 3_000], reorderHoldMs: [100, 5_000] },
        },
        `${seed}/${index}/${draw}`,
      ),
    );
    for (const [draw, plan] of [NO_FAULTS, ...plans].entries()) {
      const { events, waiting } = await electionsTrace({ ...ELECTIONS_RUN, acts, plan, compactAfter, seed: `${seed}/${index}/${draw}` }, broken);
      const findings = electionFindings(events);
      runs += 1;
      for (const check of ELECTION_CHECKS) if (findings.some((finding) => finding.check === check)) counts[check] += 1;
      if (events.filter((event) => event.ev === "epoch").length > 1) moved += 1;
      if (events.some((event, at) => event.ev === "job" && event.act === "stop" && events[at - 1]?.ev !== "act")) halted += 1;
      if (waiting.length > 0) stuck += 1;
      if (events.every((event) => event.ev !== "log" || event.base !== undefined)) shortened += 1;
      if (findings.length > 0) first ??= { acts, plan, findings };
    }
  }
  return { runs, broken: counts, moved, halted, stuck, shortened, first };
};
