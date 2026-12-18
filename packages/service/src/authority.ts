// @mark1russell7/service/authority: the arbiter of a lease as data (SYS-166).
//
// A lease can have child leases, and a child lease can have its own children, at any depth. A lease with children has an
// arbiter: the thing that splits it among its children. The arbiter is a record of one of these kinds:
//
// - `inline`: no process of its own. The arbiter of the parent lease splits this lease too.
// - `local`: one process on one machine.
// - `dedicated`: one primary and one or more standby processes on other machines. A person promotes a standby.
//
// Each kind gives the same two things to the code above it: a log with one writer, and an epoch that goes up when the
// writer changes. A start, a restart and a promote take the next epoch. The log refuses each write of an older epoch,
// thus an old writer that wakes up changes nothing. A holder of a child lease keeps the newest grant, by the epoch and
// then by the position in the log. The code knows no count of levels: the same record and the same check apply at each lease.
//
// The log is a port. Its shape is a part of the typed event log of `@mark1russell7/sqlite`, thus a log of that package is a
// log of this entry. `memoryLog` is a log in memory. The entry imports no `node:` module, no zod and no OpenTelemetry. The
// entry `/otel` gives the metrics and the spans of an arbiter.

import type { Transition } from "@mark1russell7/algebra/replay";
import type { Logger } from "./logger.ts";

export { AUTHORITY_HOLDER_MACHINE, AUTHORITY_MACHINES, AUTHORITY_WRITER_MACHINE } from "./authority-machines.ts";

/**
 * An amount of each resource of a lease, by the name of the resource. Each amount is a whole count of the base unit of
 * its resource, for example bytes of memory, millicores of processors or slots. A resource that a lease does not name has
 * the amount 0.
 */
export type Resources = Readonly<Record<string, number>>;

/** The kinds of an arbiter in this entry. The kind `elected` (a vote of three or more processes) is planned. */
export const ARBITER_KINDS = ["inline", "local", "dedicated"] as const;

/** The kind of an arbiter. */
export type ArbiterKind = (typeof ARBITER_KINDS)[number];

/** The arbiter of a lease with children: who splits the lease among its children. */
export type Arbiter =
  | { readonly kind: "inline" }
  | { readonly kind: "local"; readonly at: string }
  | { readonly kind: "dedicated"; readonly primary: string; readonly standby: readonly string[]; readonly promote: "by-hand" };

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
export type LeaseRule = "fits" | "whole-size" | "unique-id" | "top-arbiter" | "standby";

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
export type EpochReason = "start" | "restart" | "promote";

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

/** An event of the log of an arbiter. Each event has the fields `id`, `at` and `type` of a record of `@mark1russell7/sqlite`. */
export type AuthorityEvent = EpochEvent | GrantEvent;

/**
 * The result of the append of one event, as the typed event log of `@mark1russell7/sqlite` gives it. The kinds are `added`
 * at a position, an equal `duplicate`, a `conflict` with another event of the same id, and `refused` with a problem.
 */
export type Appended<E, P> =
  | { readonly kind: "added"; readonly seq: number }
  | { readonly kind: "duplicate"; readonly seq: number }
  | { readonly kind: "conflict"; readonly seq: number; readonly stored: E }
  | { readonly kind: "refused"; readonly problem: P };

/**
 * The log of an arbiter: append-only, with a position for each event. Its shape is a part of `EventLog` of
 * `@mark1russell7/sqlite`. `accept` gets a new event before the write, and the log writes nothing when it gives a problem.
 */
export interface AuthorityLog {
  append<P = never>(event: AuthorityEvent, accept?: (event: AuthorityEvent) => P | undefined): Appended<AuthorityEvent, P>;
  entries(options?: { readonly after?: number | undefined }): Iterable<{ readonly seq: number; readonly event: AuthorityEvent }>;
  head(): number;
}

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

/** The state of the arbiter of a lease, from its log. */
export interface AuthorityState {
  /** The newest epoch, or 0 before the first. */
  readonly epoch: number;
  /** The writer of the newest epoch. */
  readonly writer: string | undefined;
  /** The size of each child of each lease of the domain, by the lease and then by the child. */
  readonly grants: ReadonlyMap<string, ReadonlyMap<string, Resources>>;
  /** The position of the last event that the state read. */
  readonly head: number;
}

/** A reason of the arbiter to refuse a start, a promote or a grant. Each reason is a record, not a text. */
export type Refusal =
  | { readonly kind: "stale-epoch"; readonly epoch: number; readonly writer: string | undefined }
  | { readonly kind: "no-epoch" }
  | { readonly kind: "not-member"; readonly process: string }
  | { readonly kind: "not-writer"; readonly writer: string }
  | { readonly kind: "not-in-domain"; readonly split: string }
  | { readonly kind: "not-child"; readonly split: string; readonly child: string }
  | { readonly kind: "not-whole" }
  | { readonly kind: "no-fit"; readonly split: string; readonly resource: string; readonly used: number; readonly size: number }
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
export type AuthorityAction = "start" | "promote" | "grant";

/** One record of an arbiter, for metrics and tests. */
export type AuthorityRecord =
  | { readonly kind: "epoch"; readonly lease: string; readonly arbiter: ArbiterKind; readonly process: string; readonly epoch: number; readonly reason: EpochReason }
  | { readonly kind: "grant"; readonly lease: string; readonly arbiter: ArbiterKind; readonly process: string; readonly epoch: number; readonly split: string; readonly child: string }
  | { readonly kind: "refused"; readonly lease: string; readonly arbiter: ArbiterKind; readonly process: string; readonly action: AuthorityAction; readonly refusal: Refusal };

/** The options of `openAuthority`. */
export interface AuthorityOptions {
  /** This tree holds the lease of the arbiter. */
  readonly tree: Lease;
  /** This value is the id of the lease of the arbiter. Its arbiter is `local` or `dedicated`. */
  readonly lease: string;
  /** This value names the machine of this process. */
  readonly process: string;
  readonly log: AuthorityLog;
  /** This function gives the time of an event, as an ISO 8601 text. The default is the time of the system. */
  readonly now?: (() => string) | undefined;
  /** This function gets each record. `authorityMetrics` of the entry `/otel` takes them. */
  readonly record?: ((record: AuthorityRecord) => void) | undefined;
  /** This function gets each transition of the machine `AUTHORITY_WRITER_MACHINE`. */
  readonly onTransition?: ((transition: Transition) => void) | undefined;
  /** This logger gets an entry for each new epoch and each refusal. */
  readonly logger?: Logger | undefined;
}

/** A process of the arbiter of a lease: a handle with a state. */
export interface Authority {
  readonly lease: string;
  readonly process: string;
  readonly arbiter: Arbiter;
  /** This function gives the epoch that this process holds, or `undefined` when it holds none. */
  epoch(): number | undefined;
  /** This function takes the next epoch: the first start or a restart. A dedicated standby cannot start: a person promotes it. */
  start(): AuthorityResult<{ readonly reason: EpochReason }>;
  /** This function takes the next epoch by hand. Only a process of a dedicated arbiter can get a promote. */
  promote(): AuthorityResult<{ readonly reason: EpochReason }>;
  /** This function sets the size of a child of a lease of the domain. The children of that lease must fit in it. */
  grant(split: string, child: string, size: Resources): AuthorityResult<{ readonly frame: GrantFrame }>;
  /** This function reads the new events of the log, and gives the state. */
  state(): AuthorityState;
}

/**
 * The instance of the machine of a process in its transitions: `<lease>#<process>#<open>`. The open counts the processes
 * that opened on the same log, from 1. Thus a process that restarts is a new instance.
 */
export const writerInstance = (lease: string, process: string, open: number): string => `${lease}#${process}#${open}`;

/** The count of the processes that opened on each log. */
const OPENS = new WeakMap<AuthorityLog, number>();

/** This function gives the id of an event. The id is a JSON array, thus no two parts can join into the same text. */
const idOf = (...parts: readonly (string | number)[]): string => JSON.stringify(parts);

/**
 * This function opens one process of the arbiter of a lease. The process holds no epoch until `start` or `promote`. It
 * throws a `RangeError` for a tree with problems other than `fits`, an unknown lease, or a lease with an `inline` arbiter.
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
  const now = options.now ?? (() => new Date().toISOString());
  const opened = (OPENS.get(log) ?? 0) + 1;
  OPENS.set(log, opened);
  const instance = writerInstance(lease, process, opened);

  let epoch = 0;
  let writer: string | undefined;
  const grants = new Map<string, Map<string, Resources>>();
  let head = 0;
  let mine: number | undefined;
  let place: "idle" | "writing" | "fenced" = "idle";
  let count = 0;

  const fold = (event: AuthorityEvent): void => {
    if (event.lease !== lease) return;
    if (event.type === "epoch") {
      epoch = event.epoch;
      writer = event.writer;
      return;
    }
    const children = grants.get(event.split) ?? new Map<string, Resources>();
    children.set(event.child, event.size);
    grants.set(event.split, children);
  };
  const sync = (): void => {
    for (const entry of log.entries({ after: head })) {
      fold(entry.event);
      head = entry.seq;
    }
  };
  const move = (to: "writing" | "fenced", on: string): void => {
    options.onTransition?.({ machine: "service.machine.authority-writer", instance, from: place, on, to });
    place = to;
  };
  const fence = (): void => {
    mine = undefined;
    if (place !== "fenced") move("fenced", "fence");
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
    const reason: EpochReason = action === "promote" ? "promote" : writer === undefined ? "start" : "restart";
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
    mine = next;
    count = 0;
    move("writing", action);
    options.record?.({ kind: "epoch", lease, arbiter: arbiter.kind, process, epoch: next, reason });
    options.logger?.log("info", "the arbiter took an epoch", { lease, process, epoch: next, reason });
    return { ok: true, epoch: next, seq: appended.seq, reason };
  };

  return {
    lease,
    process,
    arbiter,
    epoch: () => mine,
    start: () =>
      take("start", () => {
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
      sync();
      if (mine === undefined) return refuse("grant", place === "fenced" ? { kind: "stale-epoch", epoch, writer } : { kind: "no-epoch" });
      const held = mine;
      count += 1;
      const event: GrantEvent = { id: idOf(lease, held, process, count), at: now(), type: "grant", lease, epoch: held, writer: process, split, child, size };
      const appended = log.append<Refusal>(event, () => {
        sync();
        if (epoch !== held || writer !== process) return { kind: "stale-epoch", epoch, writer };
        const children = new Map(grants.get(split) ?? []);
        children.set(child, size);
        const over = overflowOf(totalOf(children.values()), target.size);
        return over === undefined ? undefined : { kind: "no-fit", split, ...over };
      });
      if (appended.kind === "refused") return refuse("grant", appended.problem);
      if (appended.kind === "conflict") return refuse("grant", { kind: "conflict", id: event.id });
      sync();
      move("writing", "grant");
      options.record?.({ kind: "grant", lease, arbiter: arbiter.kind, process, epoch: held, split, child });
      return { ok: true, epoch: held, seq: appended.seq, frame: { lease, split, child, epoch: held, seq: appended.seq, size } };
    },
    state: () => {
      sync();
      return { epoch, writer, grants: new Map([...grants].map(([split, children]) => [split, new Map(children)])), head };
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
