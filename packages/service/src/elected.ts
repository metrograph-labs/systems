// @mark1russell7/service/elected: the arbiter of the kind `elected`.
//
// Three or more voters keep the log of the arbiter together. A majority picks the writer, and an event counts only when a
// majority has it. The rules of the arbiter are the rules of `openAuthority`: this entry gives it the log of the voters, and
// it holds each answer until a majority has the event. Thus each action gives a promise.
//
// A group changes its kind with no change of its log. Give the events of the old log to the disk of each voter as the seed.
// The next epoch is one above the last epoch of the seed. Voters with different seeds do not elect a writer.
//
// The entry loads only the clock of the algebra. The entry `/otel` gives the metrics and the spans.

import { type Clock, realClock } from "@mark1russell7/algebra/clock";
import type { Arbiter, Authority, AuthorityAction, AuthorityEvent, AuthorityLog, AuthorityOptions, AuthorityRecord, AuthorityResult, AuthorityState, BoxState, GrantFrame, JobClaim, Refusal, Resources } from "./authority.ts";
import { arbiterOf, liveEvents, openAuthority, walkLeases } from "./authority.ts";
import type { Voter, VoterDisk, VoterFrame, VoterOptions } from "./voter.ts";
import { openVoter } from "./voter.ts";

export type { ClaimHolder, ClaimHolderOptions, HolderRecord, StopReason } from "./claim-holder.ts";
export { claimHolder } from "./claim-holder.ts";
export type { PlacedEntry, Settled, Voter, VoterCompaction, VoterDisk, VoterEntry, VoterFrame, VoterOptions, VoterPlace, VoterRecord, VoterRole, VoterSnapshot, VotersProblem } from "./voter.ts";
export { memoryDisk, openVoter, VOTER_ROLES } from "./voter.ts";

/** The life of the claims of an owner. The arbiter and each owner use the same `ttl`. */
export interface ClaimLife {
  /** This time is the life of a claim with no renewal, in milliseconds. At its end, the owner stops its jobs. */
  readonly ttl: number;
  /**
   * This time is more life at the arbiter, in milliseconds. It covers the time to stop a job and the difference in speed of
   * two clocks. After `ttl + grace`, the arbiter can give the jobs to another owner.
   */
  readonly grace: number;
}

/** The options of `openElected`. */
export interface ElectedOptions extends Omit<AuthorityOptions, "log" | "instance" | "clock">, Pick<VoterOptions<AuthorityEvent>, "heartbeat" | "patience" | "random"> {
  readonly disk: VoterDisk<AuthorityEvent>;
  readonly send: (to: string, frame: VoterFrame<AuthorityEvent>) => void;
  readonly claims: ClaimLife;
  /**
   * This value permits a process that is not in the record of the lease. A new host sets it to `true` at each start: its log
   * then tells if it is a voter. Without it, such a process gives an error at the open.
   */
  readonly joins?: boolean | undefined;
  /**
   * This count is the newest decided events that stay in the log. The voter puts a snapshot in the place of the older ones: the
   * events that still have an effect. It does this when the log has two times this count.
   *
   * - Without it, the log grows without an end.
   * - Set it only when each host has a version with snapshots. An older version does not read the message `snapshot`.
   */
  readonly compactAfter?: number | undefined;
  /** This time is the longest wait of an action for the majority, in milliseconds. The default is two times the patience. */
  readonly wait?: number | undefined;
  readonly clock?: Clock | undefined;
  /** This function gets the epoch when this process becomes the writer, and undefined when it loses the epoch. */
  readonly onEpoch?: ((epoch: number | undefined) => void) | undefined;
  /** This function gets each record of the voter. `electedMetrics` of the entry `/otel` takes them. */
  readonly recordVoter?: VoterOptions<AuthorityEvent>["record"];
}

/** A process of an elected arbiter: a handle with a state. */
export interface Elected {
  readonly lease: string;
  readonly process: string;
  readonly arbiter: Arbiter;
  /** This voter keeps the log. Give each message of another voter to its method `receive`. */
  readonly voter: Voter<AuthorityEvent>;
  start(): undefined;
  stop(): void;
  /** This method gives the epoch that this process holds. A process that lost its majority holds none. */
  epoch(): number | undefined;
  /** This method gives the state from the events that a majority has. On a voter that does not lead, it can be behind. */
  state(): AuthorityState;
  read(child: string): BoxState | undefined;
  boxes(): ReadonlyMap<string, BoxState>;
  grant(split: string, child: string, size: Resources): Promise<AuthorityResult<{ readonly frame: GrantFrame }>>;
  /** This method gives a job to an owner. It is also a renewal of the claims of the owner. */
  claim(job: string, owner: string): Promise<AuthorityResult<{ readonly claim: JobClaim }>>;
  /**
   * This method ends the claim of an owner on a job that does not operate. The owner asks for it at the end of the job. An
   * owner behind a network gives the `seq` of its claim, and it does not claim the job again before the answer.
   */
  release(job: string, owner: string, seq?: number): Promise<AuthorityResult<object>>;
  /**
   * This method renews all the claims of an owner, and gives them. It gives undefined on a process that is not the writer.
   * The writer asks a majority first, thus an old writer renews nothing.
   */
  renew(owner: string): Promise<readonly JobClaim[] | undefined>;
  /**
   * This method changes the voters by one process: it adds one or removes one. The writer first sends the log to a new
   * process, and then a majority decides the change. The voters operate all the time.
   *
   * - A new process operates with the option `joins` and with the seed of the group on its disk.
   * - To replace a lost host, add the new host first. Then remove the lost one.
   * - A writer that removes itself stops after the change. The other voters pick the next one.
   * - After the refusal `open`, call the method again with the same list. The answer tells if the change counts.
   */
  changeVoters(voters: readonly string[]): Promise<AuthorityResult<{ readonly voters: readonly string[] }>>;
  /** This method gives each owner that did not renew its claims in `ttl + grace`. The arbiter has no timer: call it at an interval. */
  expired(): readonly string[];
  /** This method ends each claim of an owner in `expired`. It gives the jobs, and another owner can then claim them. */
  takeBack(owner: string): Promise<AuthorityResult<{ readonly jobs: readonly string[] }>>;
}

/**
 * This function opens one process of an elected arbiter. It throws a `RangeError` for a lease whose arbiter is not
 * `elected`. A process that is not one of its voters also gives one, but not with the option `joins`. A tree with
 * problems also gives one.
 */
export const openElected = (options: ElectedOptions): Elected => {
  const { tree, lease, process, claims: life, clock = realClock, logger, heartbeat = 100, patience = heartbeat * 10, wait = patience * 2 } = options;
  const placed = walkLeases(tree).find((each) => each.lease.id === lease);
  const arbiter = placed === undefined ? undefined : arbiterOf(placed.lease, placed.parent);
  if (arbiter?.kind !== "elected") throw new RangeError(`the arbiter of the lease ${lease} is not elected`);
  if (options.joins !== true && !arbiter.voters.includes(process)) throw new RangeError(`the process ${process} is not one of the voters ${arbiter.voters.join(", ")}`);
  if (!(life.ttl > 0 && life.grace >= 0 && Number.isFinite(life.ttl + life.grace))) throw new RangeError(`the life of a claim is a finite time above 0, not ${life.ttl} and ${life.grace}`);

  /** The writer of the epoch that this process took. It is there from the win of the election to its loss. */
  let mine: { readonly writer: Authority; readonly term: number; seq: number; epoch: number; began: number | undefined } | undefined;
  /** The time of the last renewal of each owner in this epoch. */
  const seen = new Map<string, number>();
  let caught: AuthorityRecord[] = [];

  const settleEpoch = (): void => {
    if (mine === undefined || mine.began !== undefined || voter.commit() < mine.seq) return;
    mine.began = clock.now();
    options.record?.({ kind: "epoch", lease, arbiter: "elected", process, epoch: mine.epoch, reason: "elected" });
    logger?.log("info", "the arbiter took an epoch", { lease, process, epoch: mine.epoch, reason: "elected" });
    options.onEpoch?.(mine.epoch);
  };
  const lose = (): void => {
    const had = mine?.began !== undefined;
    mine = undefined;
    seen.clear();
    if (had) options.onEpoch?.(undefined);
  };
  const voter = openVoter<AuthorityEvent>({
    group: lease,
    process,
    voters: arbiter.voters,
    votersOf: (event) => (event.type === "voters" && event.lease === lease ? event.voters : undefined),
    disk: options.disk,
    compact: options.compactAfter === undefined ? undefined : { after: options.compactAfter, keep: liveEvents },
    send: options.send,
    heartbeat,
    patience,
    clock,
    random: options.random,
    record: options.recordVoter,
    onTransition: options.onTransition,
    logger,
    onCommit: settleEpoch,
    onRole: (role) => {
      if (role === "leader") win();
      else if (mine !== undefined) lose();
    },
  });

  /** The log up to a position. The view of the writer has also the events that no majority has. */
  const viewOf = (to: () => number, append: AuthorityLog["append"]): AuthorityLog => ({
    append,
    head: to,
    base: voter.base,
    entries: (range) => {
      const after = range?.after ?? 0;
      const from = Math.max(after, voter.base());
      const old = after < from ? voter.snapshot()!.entries.flatMap(({ place, event }) => (place > after ? [{ seq: place, event }] : [])) : [];
      return [...old, ...voter.entries(from, to()).map(({ event }, at) => ({ seq: from + at + 1, event }))];
    },
  });
  const open = (log: AuthorityLog, own: Partial<AuthorityOptions>): Authority => openAuthority({ tree, lease, process, log, clock, wall: options.wall, interval: options.interval, granted: options.granted, ...own });
  const reader = open(
    viewOf(voter.commit, () => {
      throw new Error("the view of the kept events takes no event");
    }),
    {},
  );
  const win = (): void => {
    const writer = open(
      // each id has the epoch and a count, thus the log of a new epoch has no event with the same id
      viewOf(voter.head, <P>(event: AuthorityEvent, accept?: (event: AuthorityEvent) => P | undefined) => {
        const problem = accept?.(event);
        if (problem !== undefined) return { kind: "refused", problem };
        const place = voter.propose(event);
        return place === undefined ? { kind: "refused", problem: { kind: "no-epoch" } as P } : { kind: "added", seq: place.index };
      }),
      {
        instance: String(voter.term()),
        onTransition: options.onTransition,
        // a refusal is final, and a kept event is a record only when a majority has it
        record: (record) => (record.kind === "refused" || record.kind === "box" ? options.record?.(record) : caught.push(record)),
        logger: logger === undefined ? undefined : { log: (level, message, fields) => (level === "info" ? undefined : logger.log(level, message, fields)) },
      },
    );
    mine = { writer, term: voter.term(), seq: Number.POSITIVE_INFINITY, epoch: 0, began: undefined };
    const started = writer.start();
    caught = [];
    if (started.ok) {
      mine.epoch = started.epoch;
      mine.seq = started.seq;
      settleEpoch();
    }
  };

  const epoch = (): number | undefined => (mine?.began !== undefined && voter.leads() ? mine.epoch : undefined);
  const refuse = (action: AuthorityAction, refusal: Refusal): { readonly ok: false; readonly refusal: Refusal } => {
    options.record?.({ kind: "refused", lease, arbiter: "elected", process, action, refusal });
    logger?.log("warn", "the arbiter refused an action", { lease, process, action, refusal: refusal.kind });
    return { ok: false, refusal };
  };
  const noWriter = (): Refusal => {
    const leader = voter.leader();
    return leader === undefined || leader === process ? { kind: "no-epoch" } : { kind: "not-writer", writer: leader };
  };
  /** This function does an action of the writer, and waits until a majority has its event. */
  const decide = async <T>(action: AuthorityAction, run: (writer: Authority) => AuthorityResult<T>): Promise<AuthorityResult<T>> => {
    if (mine === undefined || !voter.leads()) return refuse(action, noWriter());
    const { writer, term } = mine;
    const head = voter.head();
    caught = [];
    const result = run(writer);
    const records = caught;
    caught = [];
    if (!result.ok) return result;
    // an answer with no new event is a read, thus a majority must tell that this process is the writer
    const added = voter.head() > head;
    // an event that a majority has can be in the snapshot, and then the log does not have its term
    const known = !added && (result.seq <= voter.commit() || (await voter.settled({ index: result.seq, term: voter.entries(result.seq - 1, result.seq)[0]!.term }, wait)) === "kept");
    const kept = added ? await voter.settled({ index: result.seq, term }, wait) : known && (await voter.confirm(wait)) ? "kept" : "open";
    if (kept !== "kept") {
      const now = reader.state();
      return refuse(action, kept === "open" ? { kind: "open", epoch: result.epoch } : { kind: "stale-epoch", epoch: now.epoch, writer: now.writer });
    }
    for (const record of records) options.record?.(record);
    return result;
  };
  const isExpired = (owner: string): boolean => mine?.began !== undefined && clock.now() - Math.max(mine.began, seen.get(owner) ?? mine.began) >= life.ttl + life.grace;

  return {
    lease,
    process,
    arbiter,
    voter,
    start: () => {
      voter.start();
      return undefined;
    },
    stop: voter.stop,
    epoch,
    state: reader.state,
    read: (child) => {
      const kept = reader.read(child);
      return epoch() === undefined ? kept : mine!.writer.read(child);
    },
    boxes: () => (epoch() === undefined ? reader : mine!.writer).boxes(),
    grant: (split, child, size) => decide("grant", (writer) => writer.grant(split, child, size)),
    claim: (job, owner) =>
      decide("claim", (writer) => {
        const result = writer.claim(job, owner);
        if (result.ok) seen.set(owner, clock.now());
        return result;
      }),
    release: (job, owner, seq) => decide("release", (writer) => writer.release(job, owner, seq)),
    renew: async (owner) => {
      const at = mine;
      if (at === undefined || epoch() === undefined || !(await voter.confirm(wait)) || mine !== at) return undefined;
      seen.set(owner, clock.now());
      // the view of the writer has no job with a release that waits for its majority
      return [...at.writer.state().claims.values()].filter((claim) => claim.owner === owner && claim.seq <= voter.commit());
    },
    changeVoters: async (voters) => {
      if (mine === undefined || !voter.leads()) return refuse("voters", noWriter());
      const now = voter.voters();
      const fresh = voters.filter((name) => !now.includes(name));
      // an equal list is a question for the last change, for example after the refusal `open`
      if (fresh.length > 0 || voters.length !== now.length) {
        let why = voter.votersProblem(voters);
        if (why === "behind" && voters.length >= 3) {
          await voter.teach(fresh[0]!, wait);
          why = voter.votersProblem(voters);
        }
        if (why === "not-leader") return refuse("voters", noWriter());
        if (why !== undefined && voters.length >= 3) return refuse("voters", { kind: "voters", why });
      } else if (mine.writer.state().voters === undefined) return refuse("voters", { kind: "voters", why: "not-one" });
      return decide("voters", (writer) => writer.changeVoters(voters));
    },
    expired: () => (epoch() === undefined ? [] : [...new Set([...mine!.writer.state().claims.values()].map((claim) => claim.owner))].filter(isExpired)),
    takeBack: async (owner) => {
      if (epoch() === undefined) return refuse("release", noWriter());
      if (!isExpired(owner)) return refuse("release", { kind: "renewed", owner });
      const jobs = [...mine!.writer.state().claims.values()].filter((claim) => claim.owner === owner).map((claim) => claim.job);
      // the writer proposes each release before the first wait, thus no renewal gets between them
      const results = await Promise.all(jobs.map((job) => decide("release", (writer) => writer.release(job, owner))));
      const bad = results.find((result) => !result.ok);
      if (bad !== undefined) return bad as { readonly ok: false; readonly refusal: Refusal };
      const last = results.at(-1);
      return { ok: true, epoch: last?.ok === true ? last.epoch : (epoch() ?? 0), seq: last?.ok === true ? last.seq : voter.commit(), jobs };
    },
  };
};
