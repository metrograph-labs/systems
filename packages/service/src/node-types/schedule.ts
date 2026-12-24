// The node type of a schedule (SYS-177): one source for a loop, a fixed rate and a cron job, on the loop core of the entry
// `/loop`. The type of a lease is here too. A schedule with a lease operates its rounds only in the process that holds it.

import type { WallClock } from "@mark1russell7/automata/clock";
import { wallClock } from "@mark1russell7/automata/clock";
import type { JsonSchema } from "@mark1russell7/optional/schema";
import type { Extent, Quantity } from "@mark1russell7/quantity";
import type { Authority } from "../authority.ts";
import type { Backoff } from "../backoff.ts";
import type { NodeContext, NodeType, Slot, SlotSpec } from "../graph-runner/types.ts";
import { defineType, EXTENT_SCHEMA, QUANTITY_SCHEMA, slot } from "../graph-runner/types.ts";
import type { Loop, RoundContext, Schedule } from "../loop.ts";
import { loop, scheduleProblems } from "../loop.ts";
import { cronCalendar, cronProblems } from "../schedule.ts";

/** The config of a `schedule` node. It has a period or a cron expression, and the time-out of a round is necessary. */
export interface ScheduleConfig {
  /**
   * `end` plans each round one period after the end of the last round: a loop. `start` plans it one period after the planned
   * start: a fixed rate. The default is `end` for a period, and a cron expression is always from `start`.
   */
  readonly from?: "start" | "end" | undefined;
  readonly period?: Quantity | undefined;
  /** This expression has five fields. It takes the place of the period. */
  readonly cron?: string | undefined;
  /** This name is the IANA name of the time zone of the cron expression. The default is UTC. */
  readonly zone?: string | undefined;
  /** This fraction below 1 changes each period: each period is `period × (1 ± jitter)`. The default is 0. */
  readonly jitter?: number | undefined;
  /** This time is the delay of the first round after the node is ready. The default is zero. */
  readonly first?: Quantity | undefined;
  /** This time bounds one round. At it, the signal of the round aborts, and the round is a failure. */
  readonly timeout: Extent;
  /** This policy gives the delay after each failure in sequence, in milliseconds. The default keeps the period. */
  readonly backoff?: Backoff | undefined;
  /**
   * This setting acts on a start from `start` that is due while a round is in flight. The start does not occur (`skip`), waits
   * for the end of the round (`queue`), starts beside it (`allow`), or fails (`fail`). The default is `skip`.
   */
  readonly overlap?: Schedule["overlap"] | undefined;
  /** This count from 1 is the most rounds in flight at one time, for `end` and for the overlap `allow`. The default is 1. */
  readonly lanes?: number | undefined;
  /** This setting acts on the starts that a late loop missed: one round for all of them, each of them, or no round. The default is `one`. */
  readonly missed?: "one" | "all" | "none" | undefined;
}

/** A node lease tells if this process holds a lease. A schedule asks it before each round. */
export interface NodeLease {
  /** This method gives the epoch that this process holds, or null when another process holds the lease or no process does. */
  held(): number | null;
}

/** The facts of one round that the handler of a schedule gets, beside the dependencies of the node. */
export interface ScheduleEvent extends Omit<RoundContext, "planned"> {
  /** This instant is the planned start on the wall clock, in milliseconds from the epoch. */
  readonly instant: number;
  /**
   * This number is the epoch of the lease at the start of the round, or null without a lease. Send it with each write. The
   * target then refuses a write of a process that lost the lease during the round.
   */
  readonly epoch: number | null;
}

/** The value of a `schedule` node. */
export interface ScheduleHandle {
  /** The count of the rounds in flight. */
  readonly inFlight: number;
  /** This method starts a round at once, by the rules of the schedule. It gives false when no round can start. */
  wake(): boolean;
}

/** The slots of a schedule: its lease, and each other dependency by the name that the node gives it. */
export interface ScheduleSlots extends Readonly<Record<string, SlotSpec>> {
  readonly lease: Slot<NodeLease, { readonly kind: "lease"; readonly optional: true }>;
  readonly "*": Slot<unknown, SlotSpec>;
}

/** The options of the type `schedule`. */
export interface ScheduleTypeOptions {
  /** This wall clock gives the instants of the cron expressions. The default is the wall clock of the platform. */
  readonly wall?: Pick<WallClock, "now"> | undefined;
}

const ZERO: Quantity = { value: 0, unit: "s" };
const UNBOUNDED: Extent = { value: "infinite", unit: "s" };
const MINUTE = 60_000;

/** This function tells if the rounds of a config start on a grid of planned starts. */
const onGrid = (config: ScheduleConfig): boolean => config.cron !== undefined || config.from === "start";

/** This function gives the schedule of the loop core for a config. A grid has one lane there, and the gate of the node bounds the overlap. */
const scheduleOf = (config: ScheduleConfig, wall: Pick<WallClock, "now">): Schedule => ({
  from: onGrid(config) ? "start" : "end",
  period: config.period ?? UNBOUNDED,
  jitter: config.jitter ?? 0,
  first: config.first ?? ZERO,
  timeout: config.timeout,
  backoff: config.backoff ?? null,
  overlap: config.overlap ?? "skip",
  missed: config.missed,
  calendar: config.cron === undefined ? null : cronCalendar({ cron: config.cron, zone: config.zone }, { wall }),
  lanes: onGrid(config) ? 1 : (config.lanes ?? 1),
  budget: null,
  hold: true,
  stable: null,
});

/** This function gives the problems of a config that its schema cannot tell. */
const configProblems = (config: ScheduleConfig, wall: Pick<WallClock, "now">): string[] => {
  const { cron, zone, from, period, overlap, missed, lanes } = config;
  const problems: string[] = [];
  if ((cron === undefined) === (period === undefined)) problems.push("a schedule has a period or a cron expression: give one of the two");
  if (cron === undefined && zone !== undefined) problems.push("a zone is for a cron expression: remove it");
  if (cron !== undefined && from === "end") problems.push("a cron expression gives planned starts: remove the from end");
  if (!onGrid(config)) {
    if (overlap !== undefined) problems.push("a schedule from end has one round at a time in each lane: remove the overlap");
    if (missed !== undefined) problems.push("a schedule from end has no planned starts to miss: remove the missed");
  } else if (overlap === "allow" && lanes === undefined) problems.push("the overlap allow needs lanes: the most rounds in flight at one time");
  else if (overlap !== "allow" && (lanes ?? 1) > 1) problems.push("more lanes than 1 need the overlap allow or a schedule from end");
  const bad = cron === undefined ? [] : cronProblems({ cron, zone });
  if (bad.length > 0) return [...problems, ...bad];
  return problems.length > 0 ? problems : scheduleProblems(scheduleOf(config, wall));
};

const BACKOFF_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    base: { type: "number", minimum: 0 },
    factor: { type: "number", minimum: 1 },
    cap: { type: "number", minimum: 0 },
    jitter: {
      anyOf: [
        { type: "object", properties: { kind: { const: "none" } }, required: ["kind"], additionalProperties: false },
        { type: "object", properties: { kind: { const: "subtract" }, fraction: { type: "number", minimum: 0, maximum: 1 } }, required: ["kind", "fraction"], additionalProperties: false },
        { type: "object", properties: { kind: { const: "add" }, amount: { type: "number", minimum: 0 } }, required: ["kind", "amount"], additionalProperties: false },
      ],
    },
  },
  required: ["base"],
  additionalProperties: false,
};

const CONFIG_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    from: { enum: ["start", "end"] },
    period: QUANTITY_SCHEMA,
    cron: { type: "string", minLength: 1 },
    zone: { type: "string", minLength: 1 },
    jitter: { type: "number", minimum: 0, exclusiveMaximum: 1 },
    first: QUANTITY_SCHEMA,
    timeout: EXTENT_SCHEMA,
    backoff: BACKOFF_SCHEMA,
    overlap: { enum: ["skip", "queue", "allow", "fail"] },
    lanes: { type: "integer", minimum: 1 },
    missed: { enum: ["one", "all", "none"] },
  },
  required: ["timeout"],
  additionalProperties: false,
};

type Context = NodeContext<ScheduleConfig, ScheduleSlots, ScheduleEvent>;

/** The work of one schedule: its loop, and the rules that keep a round back. */
class ScheduleWork implements ScheduleHandle {
  private readonly context: Context;
  private readonly wall: Pick<WallClock, "now">;
  private readonly loop: Loop;
  private closed = false;
  private epoch: number | null = null;
  constructor(context: Context, wall: Pick<WallClock, "now">) {
    this.context = context;
    this.wall = wall;
    const { id, config, random, scope, loopMetrics, logger } = context;
    this.loop = loop(scheduleOf(config, wall), (round) => this.round(round), {
      name: id,
      scope,
      random,
      gate: () => this.refusal(),
      record: loopMetrics?.record,
      onTransition: loopMetrics?.onTransition,
      onFailure: ({ end, failures }) => logger.log("warn", "a round of a schedule failed", { node: id, lane: end.lane, round: end.round, failures, timedOut: end.timedOut, error: end.error }),
      onRecovery: ({ lane, round, failures }) => logger.log("info", "a schedule operates again after failures", { node: id, lane, round, failures }),
    });
  }

  get inFlight(): number {
    return this.loop.inFlight();
  }

  wake(): boolean {
    return this.refusal() === null && this.loop.wake();
  }

  /** The loop starts at the first admission: the first delay counts from the time that the node is ready. */
  open(): void {
    if (this.context.admit().ok) return this.loop.start();
    const off = this.context.onAdmission(({ ok }) => {
      if (!ok || this.closed) return;
      off();
      this.loop.start();
    });
  }

  close(): void {
    this.closed = true;
  }

  /** This promise resolves at the end of the rounds in flight. At the abort of the signal, the rounds get the abort too. */
  async drain(signal: AbortSignal): Promise<void> {
    const cut = (): void => this.context.scope.abort(signal.reason);
    if (signal.aborted) cut();
    else signal.addEventListener("abort", cut, { once: true });
    try {
      await this.loop.settle();
    } finally {
      signal.removeEventListener("abort", cut);
    }
  }

  stop(): Promise<void> {
    this.closed = true;
    return this.loop.stop();
  }

  /** The cause that keeps a round back, or null. The texts are few, because each one is an attribute of `loop.skipped`. */
  private refusal(): string | null {
    const { config, deps, admit, logger, id } = this.context;
    if (this.closed) return "closed";
    if (!admit().ok) return "not admitted";
    if (onGrid(config) && config.overlap === "allow" && this.loop.inFlight() >= (config.lanes ?? 1)) return "each lane is busy";
    if (deps.lease === undefined) return null;
    try {
      this.epoch = deps.lease.held();
    } catch (error) {
      // a process that cannot read its lease does not hold it
      logger.log("warn", "a schedule cannot read its lease", { node: id, error });
      return "no lease";
    }
    return this.epoch === null ? "no lease" : null;
  }

  private async round({ planned, ...round }: RoundContext): Promise<void | "more"> {
    const { id, config, callContext: calls, clock, scope, handle } = this.context;
    const epoch = this.epoch;
    const at = this.wall.now() + planned - clock.now();
    // each start of a cron expression is a whole minute, and the difference of the two clocks is a float
    const instant = config.cron === undefined ? Math.round(at) : Math.round(at / MINUTE) * MINUTE;
    const start = (): Promise<unknown> => handle({ ...round, instant, epoch });
    const work = (): Promise<unknown> => (calls === undefined ? start() : calls.run(round.scope, start));
    if (calls?.work === undefined) return (await work()) === "more" ? "more" : undefined;
    return calls.work(scope.trace, { kind: "round", name: id, lane: round.lane, round: round.round }, async (_trace, end) => {
      try {
        const value = await work();
        end({ kind: "done" });
        return value === "more" ? "more" : undefined;
      } catch (error) {
        const cut = scope.signal.aborted;
        end(cut ? { kind: "cut" } : { kind: "failed", error: round.signal.aborted ? round.signal.reason : error });
        throw error;
      }
    });
  }
}

/**
 * This function makes the type `schedule`. A node of the type starts its handler on a period or on a cron expression. While the
 * node is not ready, or while another process holds its lease, the rounds do not start, and `loop.skipped` counts them with
 * the cause. A handler that gives `"more"` gets its next round at once.
 */
export const scheduleType = (options: ScheduleTypeOptions = {}): NodeType<ScheduleConfig, ScheduleHandle, ScheduleSlots, ScheduleEvent> => {
  const wall = options.wall ?? wallClock();
  return defineType<ScheduleConfig, ScheduleHandle, ScheduleSlots, ScheduleEvent>({
    type: "schedule",
    role: "source",
    description: "Rounds of a handler on a period or on a cron expression.",
    slots: {
      lease: slot<NodeLease>()({ kind: "lease", optional: true, description: "With a lease, only the process that holds it starts rounds." }),
      "*": slot<unknown>()({ description: "Each dependency of the handler." }),
    },
    handler: true,
    config: CONFIG_SCHEMA,
    problems: (config) => configProblems(config, wall),
    create: (context) => new ScheduleWork(context, wall),
    open: ({ value }) => (value as ScheduleWork).open(),
    close: ({ value }) => (value as ScheduleWork).close(),
    drain: ({ value, signal }) => (value as ScheduleWork).drain(signal),
    stop: ({ value }) => (value as ScheduleWork).stop(),
  });
};

/** What the type of a lease uses of an arbiter. An `Authority` has it, and so has an `Elected` of the entry `/elected`. */
export interface LeaseArbiter {
  epoch(): number | undefined;
  state(): { readonly epoch: number };
  /** This function starts the process. The answer of an `Authority` tells if the process holds the lease. An elected process has no answer yet. */
  start(): { readonly ok: true } | { readonly ok: false; readonly refusal: { readonly kind: string } } | undefined;
  /** This function stops the process of an elected arbiter. An `Authority` has no timer, thus it has no stop. */
  stop?(): void;
}

/** The options of the type of a lease. */
export interface AuthorityLeaseOptions<Config, Arbiter extends LeaseArbiter = Authority> {
  /** This text is the name of the type. The default is `authority-lease`. */
  readonly type?: string | undefined;
  /** This JSON Schema accepts the config of a node. The default accepts an empty config. */
  readonly config?: JsonSchema | undefined;
  /** This function opens the process of the arbiter, with `openAuthority` of the entry `/authority` or `openElected` of the entry `/elected`. */
  open(config: Config, context: NodeContext<Config>): Arbiter;
}

/** The value of an authority lease node: the lease, and the arbiter for the program that promotes a standby. */
export interface AuthorityLease<Arbiter extends LeaseArbiter = Authority> extends NodeLease {
  readonly authority: Arbiter;
}

/**
 * This function makes a type that gives an arbiter of the entry `/authority` as a lease. At the step `start`, the node takes the
 * next epoch. A process that the arbiter refuses is a standby: its node is ready, and it does not hold the lease. Each
 * question reads the log of the arbiter, thus a process that lost its epoch knows it before its next round.
 */
export const authorityLeaseType = <Config = Readonly<Record<string, never>>, Arbiter extends LeaseArbiter = Authority>(
  options: AuthorityLeaseOptions<Config, Arbiter>,
): NodeType<Config, AuthorityLease<Arbiter>> =>
  defineType<Config, AuthorityLease<Arbiter>>({
    type: options.type ?? "authority-lease",
    role: "policy",
    description: "A lease of an arbiter with epochs. One process holds it.",
    provides: ["lease"],
    config: options.config ?? { type: "object", additionalProperties: false },
    create: (context) => {
      const authority = options.open(context.config, context as unknown as NodeContext<Config>);
      return {
        authority,
        held: () => {
          const mine = authority.epoch();
          return mine !== undefined && authority.state().epoch === mine ? mine : null;
        },
      };
    },
    start: ({ id, value, logger }) => {
      const taken = value.authority.start();
      if (taken?.ok === false) logger.log("info", "the process is a standby of its lease", { node: id, refusal: taken.refusal.kind });
    },
    stop: ({ value }) => value.authority.stop?.(),
  });
