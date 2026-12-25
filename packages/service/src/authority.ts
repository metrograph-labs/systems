// @mark1russell7/service/authority: the arbiter of a lease as data.
//
// A lease can have child leases, and a child lease can have its own children, at any depth. A lease with children has an
// arbiter: the thing that splits it among its children. The arbiter is a record of one of these kinds:
//
// - `inline`: no process of its own. The arbiter of the parent lease splits this lease too.
// - `local`: one process on one machine.
// - `dedicated`: one primary and one or more standby processes on other machines. A person promotes a standby.
// - `elected`: three or more voters on other machines. A majority picks the writer. The entry `/elected` operates the voters.
//
// Each kind gives the same two things to the code above it: a log with one writer, and an epoch that goes up when the
// writer changes. A start, a restart, a promote and an election take the next epoch. The log refuses each write of an older epoch,
// thus an old writer that wakes up changes nothing. A holder of a child lease keeps the newest grant, by the epoch and
// then by the position in the log. The code knows no count of levels: the same record and the same check apply at each lease.
//
// The log is a port. `memoryLog` is a log in memory, and the entry `/authority-sqlite` gives a log in a file of
// `@mark1russell7/sqlite`. The entry loads only the clock of the algebra: no `node:` module, no
// zod and no OpenTelemetry. The entry `/otel` gives the metrics and the spans of an arbiter.
//
// The arbiter knows a state for each box, which is a child lease that it grants: `live`, `frozen` or `silent`. A box that is
// not live keeps its last grant.

import { type Clock, realClock, type WallClock, wallClock } from "@mark1russell7/algebra/clock";
import type { Transition } from "@mark1russell7/algebra/replay";
import type { Logger } from "./logger.ts";
import type { VotersProblem } from "./voter.ts";

export { AUTHORITY_BOX_MACHINE, AUTHORITY_HOLDER_MACHINE, AUTHORITY_MACHINES, AUTHORITY_VOTER_MACHINE, AUTHORITY_WRITER_MACHINE } from "./authority-machines.ts";

/**
 * An amount of each resource of a lease, by the name of the resource. Each amount is a whole count of the base unit of
 * its resource, for example bytes of memory, millicores of processors or slots. A resource that a lease does not name has
 * the amount 0.
 */
export type Resources = Readonly<Record<string, number>>;

/** The kinds of an arbiter. The entry `/elected` operates the voters of the kind `elected`. */
export const ARBITER_KINDS = ["inline", "local", "dedicated", "elected"] as const;

/** The kind of an arbiter. */
export type ArbiterKind = (typeof ARBITER_KINDS)[number];

/** The arbiter of a lease with children: who splits the lease among its children. */
export type Arbiter =
  | { readonly kind: "inline" }
  | { readonly kind: "local"; readonly at: string }
  | { readonly kind: "dedicated"; readonly primary: string; readonly standby: readonly string[]; readonly promote: "by-hand" }
  | { readonly kind: "elected"; readonly voters: readonly string[] };

/** One record for each lease, at each depth. Nothing in the record counts the levels. */
export interface Lease {
  readonly id: string;
  readonly size: Resources;
  /** This value names the job or the broker that uses the lease. */
  readonly holder: string;
  /** This value names the machine that the lease is: a host or a VM, with its own kernel. A lease in a machine has none. */
  readonly machine?: string | undefined;
  /** This record tells who splits the lease. Without it, `defaultArbiter` gives the arbiter. */
  readonly arbiter?: Arbiter | undefined;
  readonly children: readonly Lease[];
}

/** The rules of `leaseProblems`. */
export type LeaseRule = "fits" | "whole-size" | "unique-id" | "top-arbiter" | "standby" | "voters";

/** One problem of a tree of leases: the lease, the rule that it breaks and a text for a person. */
export interface LeaseFinding {
  readonly lease: string;
  readonly rule: LeaseRule;
  readonly text: string;
}

/** One lease of a tree, with its parent and its depth. The top lease has the depth 0. */
export interface Placed {
  readonly lease: Lease;
  readonly parent: Lease | undefined;
  readonly depth: number;
}

/** This function gives each lease of a tree, the top lease first, in depth-first order. It has no recursion, thus no limit of depth. */
export const walkLeases = (top: Lease): Placed[] => {
  const out: Placed[] = [];
  const stack: Placed[] = [{ lease: top, parent: undefined, depth: 0 }];
  while (stack.length > 0) {
    const at = stack.pop()!;
    out.push(at);
    for (let i = at.lease.children.length - 1; i >= 0; i -= 1) stack.push({ lease: at.lease.children[i]!, parent: at.lease, depth: at.depth + 1 });
  }
  return out;
};

/** This function gives the machine of each process of an arbiter. An inline arbiter has no process. */
export const processesOf = (arbiter: Arbiter): readonly string[] => {
  switch (arbiter.kind) {
    case "inline":
      return [];
    case "local":
      return [arbiter.at];
    case "dedicated":
      return [arbiter.primary, ...arbiter.standby];
    case "elected":
      return arbiter.voters;
  }
};

/**
 * This function tells if the processes of an arbiter must agree on the writer: two or more processes on two or more
 * machines. Two processes on one machine stop together, thus an agreement between them protects nothing.
 */
export const needsAgreement = (arbiter: Arbiter): boolean => {
  const machines = processesOf(arbiter);
  return machines.length >= 2 && new Set(machines).size >= 2;
};

/** This function gives the sum of each resource of a list of amounts. */
export const totalOf = (amounts: Iterable<Resources>): Resources => {
  const out: Record<string, number> = {};
  for (const amount of amounts) for (const [name, value] of Object.entries(amount)) out[name] = (out[name] ?? 0) + value;
  return out;
};

/** This function gives the first resource of `used` that is more than its amount in `size`, or `undefined` when `used` fits. */
export const overflowOf = (used: Resources, size: Resources): { readonly resource: string; readonly used: number; readonly size: number } | undefined => {
  for (const [resource, value] of Object.entries(used)) {
    const room = size[resource] ?? 0;
    if (value > room) return { resource, used: value, size: room };
  }
  return undefined;
};

/** This function gives each amount of `size`, but not more than the amount of the same resource in `limit`. */
const capped = (size: Resources, limit: Resources): Resources =>
  Object.fromEntries(Object.entries(size).map(([name, value]) => [name, Math.min(value, limit[name] ?? 0)]));

/** This function tells if each amount is a whole count, 0 or more. */
const isWhole = (amount: Resources): boolean => Object.values(amount).every((value) => Number.isSafeInteger(value) && value >= 0);

/**
 * This function gives the arbiter of a lease when its record has none: the cellular rule.
 * - The top lease gets `dedicated` when its children are on two or more machines, and else `local`.
 * - A lease that is a machine gets `local` on that machine.
 * - Another lease is on the machine of its parent, thus it gets `inline`.
 */
export const defaultArbiter = (lease: Lease, parent: Lease | undefined): Arbiter => {
  if (parent === undefined) {
    const machines = [...new Set(lease.children.flatMap((child) => (child.machine === undefined ? [] : [child.machine])))];
    if (machines.length >= 2) return { kind: "dedicated", primary: machines[0]!, standby: machines.slice(1), promote: "by-hand" };
    return { kind: "local", at: machines[0] ?? lease.machine ?? lease.holder };
  }
  if (lease.machine !== undefined) return { kind: "local", at: lease.machine };
  return { kind: "inline" };
};

/** This function gives the arbiter of a lease: its record, or else the default rule. */
export const arbiterOf = (lease: Lease, parent: Lease | undefined): Arbiter => lease.arbiter ?? defaultArbiter(lease, parent);

/**
 * This function gives each problem of a tree of leases. It checks the same rules at each lease, at each depth:
 * - `fits`: the sizes of the children of a lease fit in the size of the lease, for each resource.
 * - `whole-size`: each amount is a whole count, 0 or more.
 * - `unique-id`: no two leases have the same id.
 * - `top-arbiter`: the top lease has no parent, thus its arbiter is not `inline`.
 * - `standby`: a dedicated arbiter has one or more standby machines, each different from the primary and from the others.
 * - `voters`: an elected arbiter has three or more voters, each on its own machine. With two, the loss of one stops the group.
 */
export const leaseProblems = (top: Lease): LeaseFinding[] => {
  const findings: LeaseFinding[] = [];
  const seen = new Set<string>();
  for (const { lease, parent } of walkLeases(top)) {
    if (seen.has(lease.id)) findings.push({ lease: lease.id, rule: "unique-id", text: `two leases have the id ${JSON.stringify(lease.id)}` });
    seen.add(lease.id);
    if (!isWhole(lease.size)) findings.push({ lease: lease.id, rule: "whole-size", text: `the size of ${lease.id} has an amount that is not a whole count` });
    const over = overflowOf(totalOf(lease.children.map((child) => child.size)), lease.size);
    if (over !== undefined)
      findings.push({ lease: lease.id, rule: "fits", text: `the children of ${lease.id} use ${over.used} of ${over.resource}, and the lease has ${over.size}` });
    const arbiter = arbiterOf(lease, parent);
    if (parent === undefined && arbiter.kind === "inline")
      findings.push({ lease: lease.id, rule: "top-arbiter", text: `the top lease ${lease.id} has no parent, thus no other arbiter splits it` });
    if (arbiter.kind === "dedicated") {
      const machines = processesOf(arbiter);
      if (arbiter.standby.length === 0 || new Set(machines).size !== machines.length)
        findings.push({ lease: lease.id, rule: "standby", text: `the dedicated arbiter of ${lease.id} needs standby machines that are different from each other and from the primary` });
    }
    if (arbiter.kind === "elected" && (arbiter.voters.length < 3 || new Set(arbiter.voters).size !== arbiter.voters.length))
      findings.push({ lease: lease.id, rule: "voters", text: `the elected arbiter of ${lease.id} needs three or more voters, each on its own machine` });
  }
  return findings;
};

/**
 * This function gives the lease whose arbiter splits the lease `id` among its children. That is the lease itself, or the
 * nearest ancestor whose arbiter is not `inline`. It gives `undefined` when the tree has no lease `id`.
 */
export const splitterOf = (top: Lease, id: string): Placed | undefined => {
  const placed = new Map(walkLeases(top).map((each) => [each.lease.id, each]));
  for (let at = placed.get(id); at !== undefined; at = at.parent === undefined ? undefined : placed.get(at.parent.id))
    if (arbiterOf(at.lease, at.parent).kind !== "inline") return at;
  return undefined;
};

/**
 * This function gives each lease that the arbiter of the lease `id` splits: the lease, and each descendant that an inline
 * chain reaches. A child with an arbiter that is not `inline` splits its own children.
 */
export const domainOf = (top: Lease, id: string): Lease[] => {
  const start = walkLeases(top).find((each) => each.lease.id === id);
  if (start === undefined) return [];
  const out: Lease[] = [];
  const stack: Lease[] = [start.lease];
  while (stack.length > 0) {
    const lease = stack.pop()!;
    out.push(lease);
    for (const child of lease.children) if (arbiterOf(child, lease).kind === "inline") stack.push(child);
  }
  return out;
};

/** The reason of a new epoch. */
export type EpochReason = "start" | "restart" | "promote" | "elected";

/** A process takes an epoch of the arbiter of a lease. */
export interface EpochEvent {
  readonly id: string;
  readonly at: string;
  readonly type: "epoch";
  /** This value is the lease of the arbiter. */
  readonly lease: string;
  readonly epoch: number;
  readonly writer: string;
  readonly reason: EpochReason;
}

/** The writer of an epoch sets the size of a child of a lease that its arbiter splits. */
export interface GrantEvent {
  readonly id: string;
  readonly at: string;
  readonly type: "grant";
  /** This value is the lease of the arbiter. */
  readonly lease: string;
  readonly epoch: number;
  readonly writer: string;
  /** This value is the lease that the grant splits: the lease of the arbiter, or a lease of its inline domain. */
  readonly split: string;
  readonly child: string;
  readonly size: Resources;
}

/**
 * The writer of an epoch gives a job to its one owner (`claim`), or ends the claim (`release`). A new owner gets the job only
 * after a release.
 */
export interface ClaimEvent {
  readonly id: string;
  readonly at: string;
  readonly type: "claim" | "release";
  /** This value is the lease of the arbiter. */
  readonly lease: string;
  readonly epoch: number;
  readonly writer: string;
  readonly job: string;
  readonly owner: string;
}

/** The writer of an epoch changes the voters of an elected arbiter by one process. The last event in the log gives the voters. */
export interface VotersEvent {
  readonly id: string;
  readonly at: string;
  readonly type: "voters";
  /** This value is the lease of the arbiter. */
  readonly lease: string;
  readonly epoch: number;
  readonly writer: string;
  /** This list is all the voters after the change. */
  readonly voters: readonly string[];
}

/** An event of the log of an arbiter. Each event has the fields `id`, `at` and `type` of a record of `@mark1russell7/sqlite`. */
export type AuthorityEvent = EpochEvent | GrantEvent | ClaimEvent | VotersEvent;

/**
 * The result of the append of one event. The kinds are `added`
 * at a position, an equal `duplicate`, a `conflict` with another event of the same id, and `refused` with a problem.
 */
export type Appended<E, P> =
  | { readonly kind: "added"; readonly seq: number }
  | { readonly kind: "duplicate"; readonly seq: number }
  | { readonly kind: "conflict"; readonly seq: number; readonly stored: E }
  | { readonly kind: "refused"; readonly problem: P };

/**
 * The log of an arbiter: append-only, with a position for each event. The entry `/authority-sqlite` makes one from a
 * file of `@mark1russell7/sqlite`. `accept` gets a new event before the write, and the log writes nothing when it gives a problem.
 */
export interface AuthorityLog {
  append<P = never>(event: AuthorityEvent, accept?: (event: AuthorityEvent) => P | undefined): Appended<AuthorityEvent, P>;
  entries(options?: { readonly after?: number | undefined }): Iterable<{ readonly seq: number; readonly event: AuthorityEvent }>;
  head(): number;
  /**
   * This method gives the position up to which the log removed events that have no effect. A reader that is behind it reads the
   * log again from the start. A log without this method, or with 0, has all its events.
   */
  base?(): number;
}

/**
 * This function gives the events of a log that still have an effect on the state of an arbiter, in the same order. For each lease they are
 * the last epoch, the last change of the voters and the claim of each job that has an owner. For each child, it is the last
 * grant of each lease that split it. The state from these events is the state from all the events.
 */
export const liveEvents = <T extends { readonly event: AuthorityEvent }>(entries: Iterable<T>): T[] => {
  const last = new Map<string, T>();
  for (const entry of entries) {
    const { event } = entry;
    const key = idOf(...(event.type === "grant" ? ["grant", event.split, event.child] : event.type === "claim" || event.type === "release" ? ["job", event.lease, event.job] : [event.type, event.lease]));
    // the entry goes to the end, thus the order stays the order of the log
    last.delete(key);
    if (event.type !== "release") last.set(key, entry);
  }
  return [...last.values()];
};

/** This function makes a log in memory. An event with a known id and the same JSON text is a duplicate. */
export const memoryLog = (): AuthorityLog => {
  const events: AuthorityEvent[] = [];
  const byId = new Map<string, number>();
  return {
    append: (event, accept) => {
      const at = byId.get(event.id);
      if (at !== undefined) {
        const stored = events[at - 1]!;
        return JSON.stringify(stored) === JSON.stringify(event) ? { kind: "duplicate", seq: at } : { kind: "conflict", seq: at, stored };
      }
      const problem = accept?.(event);
      if (problem !== undefined) return { kind: "refused", problem };
      events.push(event);
      byId.set(event.id, events.length);
      return { kind: "added", seq: events.length };
    },
    entries: (options) => events.slice(options?.after ?? 0).map((event, index) => ({ seq: (options?.after ?? 0) + index + 1, event })),
    head: () => events.length,
  };
};

/** The claim of a job: its one owner, with the epoch and the position of the event. A later claim of the job has a higher position. */
export interface JobClaim {
  readonly job: string;
  readonly owner: string;
  readonly epoch: number;
  readonly seq: number;
}

/** The state of the arbiter of a lease, from its log. */
export interface AuthorityState {
  /** The newest epoch, or 0 before the first. */
  readonly epoch: number;
  /** The writer of the newest epoch. */
  readonly writer: string | undefined;
  /** The size of each child of each lease of the domain, by the lease and then by the child. */
  readonly grants: ReadonlyMap<string, ReadonlyMap<string, Resources>>;
  /** The claim of each job that has an owner. */
  readonly claims: ReadonlyMap<string, JobClaim>;
  /** The voters after the last change of them. Without a change it is undefined, and the record of the lease gives the voters. */
  readonly voters: readonly string[] | undefined;
  /** The position of the last event that the state read. */
  readonly head: number;
}

/** The states of a box. A box is a child lease that the arbiter grants. */
export const BOX_STATES = ["live", "frozen", "silent"] as const;

/**
 * The state of a box, as one process of the arbiter sees it:
 * - `live`: the process reads the box, and the arbiter gives it grants.
 * - `frozen`: the arbiter refuses grants, and the log kept no grant for the box after its last refusal. A process that does
 *   not hold the newest epoch refuses each grant, thus it sees each box as frozen. The box keeps its grant and does not grow.
 * - `silent`: the process got no reading of the box for `SILENT_AFTER` intervals. A silent box is not a dead box: it keeps
 *   its grant, and its share does not go back. A box that is frozen and silent is `silent`.
 */
export type BoxState = (typeof BOX_STATES)[number];

/** A box is `silent` after this count of intervals with no reading. */
export const SILENT_AFTER = 3;

/**
 * A reason of the arbiter to refuse a start, a promote or a grant. Each reason is a record, not a text. In `no-fit`, the
 * children of the lease `split` use `used` of a resource, and the lease has room for `size`. For a shrink below the grants
 * inside a child, `split` is that child. A `claimed` job has another owner, or no owner when a release refuses. The refusal
 * `open` comes only from an elected arbiter: the process did not learn in time if a majority has the event. The event can
 * count later. The refusal `renewed` is also of an elected arbiter: the owner renewed its claims, thus nobody takes them back.
 * The refusal `voters` tells why the voters of an elected arbiter do not change.
 */
export type Refusal =
  | { readonly kind: "stale-epoch"; readonly epoch: number; readonly writer: string | undefined }
  | { readonly kind: "no-epoch" }
  | { readonly kind: "not-member"; readonly process: string }
  | { readonly kind: "not-writer"; readonly writer: string }
  | { readonly kind: "not-in-domain"; readonly split: string }
  | { readonly kind: "not-child"; readonly split: string; readonly child: string }
  | { readonly kind: "not-whole" }
  | { readonly kind: "no-fit"; readonly split: string; readonly resource: string; readonly used: number; readonly size: number }
  | { readonly kind: "claimed"; readonly job: string; readonly owner: string | undefined }
  | { readonly kind: "renewed"; readonly owner: string }
  | { readonly kind: "voters"; readonly why: "too-few" | VotersProblem }
  | { readonly kind: "open"; readonly epoch: number }
  | { readonly kind: "conflict"; readonly id: string };

/** The kinds of a refusal. The entry `/otel` gives each kind as the attribute `error.type`. */
export type RefusalKind = Refusal["kind"];

/** A grant as a holder of a child lease gets it. The newest grant wins, by the epoch and then by the position in the log. */
export interface GrantFrame {
  readonly lease: string;
  readonly split: string;
  readonly child: string;
  readonly epoch: number;
  readonly seq: number;
  readonly size: Resources;
}

/** The result of a start, a promote or a grant. */
export type AuthorityResult<T> = ({ readonly ok: true; readonly epoch: number; readonly seq: number } & T) | { readonly ok: false; readonly refusal: Refusal };

/** An action of a process of an arbiter. */
export type AuthorityAction = "start" | "promote" | "grant" | "claim" | "release" | "voters";

/** One record of an arbiter, for metrics and tests. */
export type AuthorityRecord =
  | { readonly kind: "epoch"; readonly lease: string; readonly arbiter: ArbiterKind; readonly process: string; readonly epoch: number; readonly reason: EpochReason }
  | { readonly kind: "grant"; readonly lease: string; readonly arbiter: ArbiterKind; readonly process: string; readonly epoch: number; readonly split: string; readonly child: string }
  | { readonly kind: "claim" | "release"; readonly lease: string; readonly arbiter: ArbiterKind; readonly process: string; readonly epoch: number; readonly job: string; readonly owner: string }
  | { readonly kind: "voters"; readonly lease: string; readonly arbiter: ArbiterKind; readonly process: string; readonly epoch: number; readonly voters: readonly string[] }
  | { readonly kind: "refused"; readonly lease: string; readonly arbiter: ArbiterKind; readonly process: string; readonly action: AuthorityAction; readonly refusal: Refusal }
  | { readonly kind: "box"; readonly lease: string; readonly arbiter: ArbiterKind; readonly process: string; readonly child: string; readonly from: BoxState; readonly to: BoxState };

/** The options of `openAuthority`. */
export interface AuthorityOptions {
  /** This tree holds the lease of the arbiter. */
  readonly tree: Lease;
  /** This value is the id of the lease of the arbiter. Its arbiter is not `inline`. */
  readonly lease: string;
  /** This value names the machine of this process. */
  readonly process: string;
  readonly log: AuthorityLog;
  /**
   * This text tells one open of this process from its other opens, in the transitions. Examples are a process id and a count
   * of restarts. The default is the position of the log at the open. Give it when a process opens two times with no event
   * between the opens.
   */
  readonly instance?: string | undefined;
  /**
   * This function gives the size that the parent granted to the lease of the arbiter, for example
   * `() => inbox.current()?.size`. No value is no grant, thus no room. Without this function, the arbiter uses the grant in
   * its own log, or else the size in the tree.
   */
  readonly granted?: (() => Resources | undefined) | undefined;
  /** This time is the interval between two readings of a box, in milliseconds. Without it, no box is `silent`. */
  readonly interval?: number | undefined;
  /** This clock measures the age of a reading. The default is `realClock`. The arbiter starts no timer on it. */
  readonly clock?: Pick<Clock, "now"> | undefined;
  /** This wall clock gives the time of each event in the log. The default is the wall clock of the platform. */
  readonly wall?: Pick<WallClock, "now"> | undefined;
  /** This function gets each record. `authorityMetrics` of the entry `/otel` takes them. */
  readonly record?: ((record: AuthorityRecord) => void) | undefined;
  /** This function gets each transition of the machines `AUTHORITY_WRITER_MACHINE` and `AUTHORITY_BOX_MACHINE`. */
  readonly onTransition?: ((transition: Transition) => void) | undefined;
  /** This logger gets an entry for each new epoch, each refusal and each box that becomes silent. */
  readonly logger?: Logger | undefined;
}

/** A process of the arbiter of a lease: a handle with a state. */
export interface Authority {
  readonly lease: string;
  readonly process: string;
  readonly arbiter: Arbiter;
  /** This function gives the epoch that this process holds, or `undefined` when it holds none. */
  epoch(): number | undefined;
  /**
   * This function takes the next epoch: the first start or a restart. A dedicated standby cannot start: a person promotes it.
   * For an elected arbiter, only the entry `/elected` calls it, after a majority picked the process.
   */
  start(): AuthorityResult<{ readonly reason: EpochReason }>;
  /** This function takes the next epoch by hand. Only a process of a dedicated arbiter can get a promote. */
  promote(): AuthorityResult<{ readonly reason: EpochReason }>;
  /**
   * This function sets the size of a child of a lease of the domain.
   * - The children of that lease must fit in its granted size. An inline lease with no grant has no room.
   * - The size of the child is not below the sum of the grants inside the child. Make the grants inside smaller first.
   * - A shrink always fits: the arbiter permits it also when the lease itself became smaller.
   */
  grant(split: string, child: string, size: Resources): AuthorityResult<{ readonly frame: GrantFrame }>;
  /**
   * This function gives a job to its owner. A job has one owner. A second claim for the same owner gives the first claim
   * again. A claim for another owner gets the refusal `claimed`.
   */
  claim(job: string, owner: string): AuthorityResult<{ readonly claim: JobClaim }>;
  /**
   * This function ends the claim of an owner. Call it only when the job does not operate at that owner. With `seq`, it ends
   * only the claim at that position. Thus a late copy of the message does not end a newer claim of the same owner.
   */
  release(job: string, owner: string, seq?: number): AuthorityResult<object>;
  /**
   * This function puts a new list of the voters in the log. Only the entry `/elected` calls it, because the voters must
   * permit the change first. An equal list gives the last change again. A list of fewer than three voters gets the refusal `voters`.
   */
  changeVoters(voters: readonly string[]): AuthorityResult<{ readonly voters: readonly string[] }>;
  /** This function reads the new events of the log, and gives the state. */
  state(): AuthorityState;
  /** This function records a reading of a box. It gives the state of the box, or `undefined` for a lease that this arbiter does not grant. */
  read(child: string): BoxState | undefined;
  /**
   * This function gives the state of each box. Before the first reading of a box, its age counts from the open. The
   * arbiter has no timer: it finds a silent box only in this function and in `grant`. Thus call it at each interval.
   */
  boxes(): ReadonlyMap<string, BoxState>;
}

/**
 * The instance of the machine of a process in its transitions: `<lease>#<process>#<open>`. The text `open` is the option
 * `instance`, or else the position of the log at the open. Each start puts an event in the log, thus a process that
 * restarts is a new instance. The entry keeps no state of its own, thus two copies of this package agree.
 */
export const writerInstance = (lease: string, process: string, open: string): string => `${lease}#${process}#${open}`;

/** This function gives the id of an event. The id is a JSON array, thus no two parts can join into the same text. */
const idOf = (...parts: readonly (string | number)[]): string => JSON.stringify(parts);

/**
 * This function opens one process of the arbiter of a lease. The process holds no epoch until `start` or `promote`. It
 * throws a `RangeError` for a tree with problems other than `fits`, an unknown lease or a lease with an `inline` arbiter. It
 * also throws one for an interval that is not a finite time above 0.
 */
export const openAuthority = (options: AuthorityOptions): Authority => {
  const { tree, lease, process, log } = options;
  const problems = leaseProblems(tree).filter((finding) => finding.rule !== "fits");
  if (problems.length > 0) throw new RangeError(`the tree of leases has problems: ${problems.map((finding) => finding.text).join("; ")}`);
  const placed = walkLeases(tree).find((each) => each.lease.id === lease);
  if (placed === undefined) throw new RangeError(`the tree has no lease ${JSON.stringify(lease)}`);
  const arbiter = arbiterOf(placed.lease, placed.parent);
  if (arbiter.kind === "inline") throw new RangeError(`the lease ${lease} is inline: the arbiter of its parent splits it`);
  const domain = new Map(domainOf(tree, lease).map((each) => [each.id, each]));
  const { granted, interval, clock = realClock, wall = wallClock() } = options;
  if (interval !== undefined && !(Number.isFinite(interval) && interval > 0)) throw new RangeError(`an interval of readings is a finite time above 0, not ${interval}`);
  const now = (): string => new Date(wall.now()).toISOString();
  const instance = writerInstance(lease, process, options.instance ?? String(log.head()));

  let epoch = 0;
  let writer: string | undefined;
  // the splits of each arbiter in the log, also of an arbiter below or above this one in the same log
  const splits = new Map<string, Map<string, Resources>>();
  const held = new Map<string, Resources>();
  const claims = new Map<string, JobClaim>();
  let voters: { readonly names: readonly string[]; readonly seq: number } | undefined;
  // each process that was a voter at a time: a process that leaves can win one more election to decide its own removal
  const everVoter = new Set(arbiter.kind === "elected" ? arbiter.voters : []);
  let head = 0;
  let mine: number | undefined;
  let place: "idle" | "writing" | "fenced" = "idle";
  let count = 0;
  const opened = clock.now();
  const boxes = new Map<string, { seen: number; refused: boolean; state: BoxState }>();
  for (const each of domain.values()) for (const child of each.children) boxes.set(child.id, { seen: opened, refused: false, state: "frozen" });

  const fold = (event: AuthorityEvent, seq: number): void => {
    if (event.type === "epoch") {
      if (event.lease !== lease) return;
      epoch = event.epoch;
      writer = event.writer;
      return;
    }
    if (event.type !== "grant") {
      if (event.lease !== lease) return;
      if (event.type === "voters") {
        voters = { names: event.voters, seq };
        for (const name of event.voters) everVoter.add(name);
      } else if (event.type === "claim") claims.set(event.job, { job: event.job, owner: event.owner, epoch: event.epoch, seq });
      else claims.delete(event.job);
      return;
    }
    const children = splits.get(event.split) ?? new Map<string, Resources>();
    children.set(event.child, event.size);
    splits.set(event.split, children);
    held.set(event.child, event.size);
    const box = boxes.get(event.child);
    if (box !== undefined) box.refused = false;
  };
  const sync = (): void => {
    const base = log.base?.() ?? 0;
    if (head < base) {
      // the log removed events that this process did not read, thus the state starts again from the events that stay
      head = 0;
      epoch = 0;
      writer = undefined;
      voters = undefined;
      for (const each of [splits, held, claims]) each.clear();
    }
    for (const entry of log.entries({ after: head })) {
      fold(entry.event, entry.seq);
      head = entry.seq;
    }
    head = Math.max(head, base);
  };
  /** This function calculates the state of a box, and reports a change. The caller reads the log first. */
  const observe = (child: string): BoxState | undefined => {
    const box = boxes.get(child);
    if (box === undefined) return undefined;
    const from = box.state;
    const quiet = interval !== undefined && clock.now() - box.seen >= SILENT_AFTER * interval;
    const to: BoxState = quiet ? "silent" : mine !== undefined && mine === epoch && !box.refused ? "live" : "frozen";
    if (to === from) return to;
    box.state = to;
    const on = to === "silent" ? "silence" : from === "silent" ? "reading" : to === "live" ? "accept" : "refuse";
    options.onTransition?.({ machine: "service.machine.authority-box", instance: `${instance}/${child}`, from, on, to });
    options.record?.({ kind: "box", lease, arbiter: arbiter.kind, process, child, from, to });
    if (to === "silent") options.logger?.log("warn", "a box is silent", { lease, process, child, from, epoch });
    return to;
  };
  const observeAll = (): void => {
    for (const child of boxes.keys()) observe(child);
  };
  /** This function gives the room of a lease of the domain: its size in the tree, but not more than its granted size. */
  const roomOf = (target: Lease): Resources => {
    const inLog = held.get(target.id);
    if (target.id !== lease) return capped(target.size, inLog ?? {});
    const own = inLog === undefined ? target.size : capped(target.size, inLog);
    return granted === undefined ? own : capped(own, granted() ?? {});
  };
  const move = (to: "writing" | "fenced", on: string): void => {
    options.onTransition?.({ machine: "service.machine.authority-writer", instance, from: place, on, to });
    place = to;
  };
  const fence = (): void => {
    mine = undefined;
    if (place !== "fenced") move("fenced", "fence");
    observeAll();
  };
  const refuse = (action: AuthorityAction, refusal: Refusal): { readonly ok: false; readonly refusal: Refusal } => {
    if (refusal.kind === "stale-epoch" || refusal.kind === "conflict") {
      sync();
      if (mine !== undefined && epoch > mine) fence();
    }
    options.record?.({ kind: "refused", lease, arbiter: arbiter.kind, process, action, refusal });
    options.logger?.log("warn", "the arbiter refused an action", { lease, process, action, refusal: refusal.kind, epoch, writer });
    return { ok: false, refusal };
  };

  /** This function appends the next epoch. `allowed` checks the rule of the kind on the state that the accept reads. */
  const take = (action: "start" | "promote", allowed: () => Refusal | undefined): AuthorityResult<{ readonly reason: EpochReason }> => {
    sync();
    const first = allowed();
    if (first !== undefined) return refuse(action, first);
    const reason: EpochReason = action === "promote" ? "promote" : arbiter.kind === "elected" ? "elected" : writer === undefined ? "start" : "restart";
    const next = epoch + 1;
    const event: EpochEvent = { id: idOf(lease, "epoch", next), at: now(), type: "epoch", lease, epoch: next, writer: process, reason };
    const appended = log.append<Refusal>(event, () => {
      sync();
      if (epoch + 1 !== next) return { kind: "stale-epoch", epoch, writer };
      return allowed();
    });
    if (appended.kind === "refused") return refuse(action, appended.problem);
    if (appended.kind === "conflict") return refuse(action, { kind: "conflict", id: event.id });
    sync();
    // the log had this event before the append, thus another open of this process took the epoch
    if (appended.kind === "duplicate") return refuse(action, { kind: "stale-epoch", epoch, writer });
    mine = next;
    count = 0;
    move("writing", action);
    for (const box of boxes.values()) box.refused = false;
    observeAll();
    options.record?.({ kind: "epoch", lease, arbiter: arbiter.kind, process, epoch: next, reason });
    options.logger?.log("info", "the arbiter took an epoch", { lease, process, epoch: next, reason });
    return { ok: true, epoch: next, seq: appended.seq, reason };
  };

  /**
   * This function appends an event of the epoch of this process. `check` gives the refusal of the rules on the state that the
   * accept reads. A refusal does not go to `refuse` here, because a grant also changes its box.
   */
  const write = (make: (base: { readonly id: string; readonly at: string; readonly lease: string; readonly epoch: number; readonly writer: string }) => AuthorityEvent, check: () => Refusal | undefined): AuthorityResult<object> => {
    sync();
    if (mine === undefined) return { ok: false, refusal: place === "fenced" ? { kind: "stale-epoch", epoch, writer } : { kind: "no-epoch" } };
    const at = mine;
    count += 1;
    const event = make({ id: idOf(lease, at, process, count), at: now(), lease, epoch: at, writer: process });
    const appended = log.append<Refusal>(event, () => {
      sync();
      if (epoch !== at || writer !== process) return { kind: "stale-epoch", epoch, writer };
      return check();
    });
    if (appended.kind === "duplicate") {
      // only another writer of the same epoch makes this event, thus this process is not the one writer
      sync();
      fence();
      return { ok: false, refusal: { kind: "stale-epoch", epoch, writer } };
    }
    if (appended.kind === "refused") return { ok: false, refusal: appended.problem };
    if (appended.kind === "conflict") return { ok: false, refusal: { kind: "conflict", id: event.id } };
    sync();
    move("writing", "write");
    return { ok: true, epoch: at, seq: appended.seq };
  };

  return {
    lease,
    process,
    arbiter,
    epoch: () => mine,
    start: () =>
      take("start", () => {
        if (arbiter.kind === "elected") return everVoter.has(process) ? undefined : { kind: "not-member", process };
        if (arbiter.kind === "local") return arbiter.at === process ? undefined : { kind: "not-member", process };
        if (arbiter.kind !== "dedicated") return { kind: "not-member", process };
        if (arbiter.primary !== process) return processesOf(arbiter).includes(process) ? { kind: "not-writer", writer: writer ?? arbiter.primary } : { kind: "not-member", process };
        // after a promote, the old primary does not take the lease back: a person promotes it again
        return writer === undefined || writer === process ? undefined : { kind: "not-writer", writer };
      }),
    promote: () => take("promote", () => (arbiter.kind === "dedicated" && processesOf(arbiter).includes(process) ? undefined : { kind: "not-member", process })),
    grant: (split, child, size) => {
      const target = domain.get(split);
      if (target === undefined) return refuse("grant", { kind: "not-in-domain", split });
      if (!target.children.some((each) => each.id === child)) return refuse("grant", { kind: "not-child", split, child });
      if (!isWhole(size)) return refuse("grant", { kind: "not-whole" });
      const written = write(
        (base) => ({ ...base, type: "grant", split, child, size }),
        () => {
          // the grants inside the child become smaller first, then the child
          const inside = overflowOf(totalOf(splits.get(child)?.values() ?? []), size);
          if (inside !== undefined) return { kind: "no-fit", split: child, ...inside };
          if (overflowOf(size, held.get(child) ?? {}) === undefined) return undefined;
          const children = new Map(splits.get(split) ?? []);
          children.set(child, size);
          const over = overflowOf(totalOf(children.values()), roomOf(target));
          return over === undefined ? undefined : { kind: "no-fit", split, ...over };
        },
      );
      if (!written.ok) {
        const { kind } = written.refusal;
        if (kind !== "stale-epoch" && kind !== "no-epoch") boxes.get(child)!.refused = true;
        const refused = refuse("grant", written.refusal);
        observe(child);
        return refused;
      }
      options.record?.({ kind: "grant", lease, arbiter: arbiter.kind, process, epoch: written.epoch, split, child });
      observe(child);
      return { ...written, frame: { lease, split, child, epoch: written.epoch, seq: written.seq, size } };
    },
    claim: (job, owner) => {
      sync();
      const known = claims.get(job);
      if (mine !== undefined && mine === epoch && known?.owner === owner) return { ok: true, epoch: mine, seq: known.seq, claim: known };
      const written = write(
        (base) => ({ ...base, type: "claim", job, owner }),
        () => (claims.has(job) ? { kind: "claimed", job, owner: claims.get(job)!.owner } : undefined),
      );
      if (!written.ok) return refuse("claim", written.refusal);
      options.record?.({ kind: "claim", lease, arbiter: arbiter.kind, process, epoch: written.epoch, job, owner });
      return { ...written, claim: { job, owner, epoch: written.epoch, seq: written.seq } };
    },
    release: (job, owner, seq) => {
      const written = write(
        (base) => ({ ...base, type: "release", job, owner }),
        () => (claims.get(job)?.owner === owner && (seq === undefined || claims.get(job)?.seq === seq) ? undefined : { kind: "claimed", job, owner: claims.get(job)?.owner }),
      );
      if (!written.ok) return refuse("release", written.refusal);
      options.record?.({ kind: "release", lease, arbiter: arbiter.kind, process, epoch: written.epoch, job, owner });
      return written;
    },
    changeVoters: (names) => {
      sync();
      if (arbiter.kind !== "elected") return refuse("voters", { kind: "not-member", process });
      if (names.length < 3 || new Set(names).size !== names.length) return refuse("voters", { kind: "voters", why: "too-few" });
      if (mine !== undefined && mine === epoch && voters !== undefined && names.length === voters.names.length && names.every((name) => voters!.names.includes(name))) return { ok: true, epoch: mine, seq: voters.seq, voters: voters.names };
      const written = write(
        (base) => ({ ...base, type: "voters", voters: names }),
        () => undefined,
      );
      if (!written.ok) return refuse("voters", written.refusal);
      options.record?.({ kind: "voters", lease, arbiter: arbiter.kind, process, epoch: written.epoch, voters: names });
      return { ...written, voters: names };
    },
    state: () => {
      sync();
      return { epoch, writer, voters: voters?.names, grants: new Map([...splits].filter(([split]) => domain.has(split)).map(([split, children]) => [split, new Map(children)])), claims: new Map(claims), head };
    },
    read: (child) => {
      sync();
      const box = boxes.get(child);
      if (box === undefined) return undefined;
      // a silence that nobody observed before this reading is also a change of the state
      observe(child);
      box.seen = clock.now();
      return observe(child);
    },
    boxes: () => {
      sync();
      observeAll();
      return new Map([...boxes].map(([child, box]) => [child, box.state]));
    },
  };
};

/** What a holder did with a grant frame. */
export type Offered = "kept" | "stale" | "copy" | "other";

/** The holder of a child lease: it keeps the newest grant of the arbiter of its parent. */
export interface GrantInbox {
  /** This function offers a grant frame. Only a frame for this child that is newer than the kept frame changes the grant. */
  offer(frame: GrantFrame): Offered;
  /** This function gives the kept grant, or `undefined` before the first. When the parent is silent, the grant stays. */
  current(): GrantFrame | undefined;
}

/**
 * This function makes the holder of the child lease `child`. A frame is newer when its epoch is higher, or when its epoch is
 * the same and its position in the log is higher. Thus a copy, a frame out of order and a late frame of a fenced writer
 * change nothing.
 */
export const grantInbox = (child: string, onTransition?: (transition: Transition) => void): GrantInbox => {
  let kept: GrantFrame | undefined;
  return {
    offer: (frame) => {
      if (frame.child !== child) return "other";
      if (kept !== undefined) {
        if (frame.epoch === kept.epoch && frame.seq === kept.seq) return "copy";
        if (frame.epoch < kept.epoch || (frame.epoch === kept.epoch && frame.seq < kept.seq)) return "stale";
      }
      onTransition?.({ machine: "service.machine.authority-holder", instance: child, from: kept === undefined ? "waiting" : "held", on: "grant", to: "held" });
      kept = frame;
      return "kept";
    },
    current: () => kept,
  };
};
