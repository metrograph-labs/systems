// @mark1russell7/service/loop: one loop core (SYS-138). A schedule is data, and the poller, the worker loop and a
// stream are three settings of it. Each lane of a loop is an instance of `LOOP_MACHINE`, and each round has a scope of
// the kind `round`. The entry imports no node: module and no zod. Thus a client in a browser can use it.

import type { Transition } from "@mark1russell7/automata/replay";
import type { Extent, Quantity } from "@mark1russell7/quantity";
import { convertible, valueIn } from "@mark1russell7/quantity";
import type { Backoff } from "./backoff.ts";
import type { Clock } from "./clock.ts";
import { countOf } from "./knobs.ts";
import type { TimeField, Timing } from "./loop-kernel.ts";
import { runLoop, timingProblems } from "./loop-kernel.ts";
import { LOOP_MACHINE } from "./machines.ts";
import type { Scope } from "./scope.ts";
import type { Poll } from "./timing.ts";
import { retryOf } from "./units.ts";
import type { WorkerKnobs } from "./worker.ts";

export { LOOP_MACHINE };

/** A budget bounds the starts of the rounds of a loop: at most `rounds` starts in each window of `per`, over all lanes. */
export interface Budget {
  /** This whole number from 1 is the most rounds that start in one window. */
  readonly rounds: number;
  /** This time is the length of the window. It has a bound and it is above zero. */
  readonly per: Quantity;
}

/**
 * A calendar gives planned starts as instants of a wall clock, for example the times of a cron expression in a time zone.
 * `cronCalendar` of the entry `/schedule` makes one.
 */
export interface Calendar {
  /** This method gives the instant of the wall clock, in milliseconds from the epoch. */
  wall(): number;
  /** This method gives the first planned instant after `instant`, or undefined when there is none. */
  next(instant: number): number | undefined;
}

/**
 * A schedule tells when the rounds of a loop start. Each field without a question mark is necessary. The poller, the worker
 * loop and a stream are three settings of it: `pollSchedule`, `workerSchedule` and `streamSchedule`.
 */
export interface Schedule {
  /** `start` plans each round one period after the planned start of the last round. `end` plans it one period after the end. */
  readonly from: "start" | "end";
  /** This time is the period between two rounds of a lane. A time without a bound starts a round only at `wake()`. */
  readonly period: Extent;
  /** This fraction below 1 is the jitter of each period: each period is `period × (1 ± jitter)`. */
  readonly jitter: number;
  /** This time is the delay of the first round of each lane after the start. A time without a bound waits for `wake()`. */
  readonly first: Extent;
  /** This time bounds one round. At it, the scope of the round aborts, and the round is a failure. */
  readonly timeout: Extent;
  /** This policy gives the delay after each failure in sequence. `null` keeps the period after a failure. */
  readonly backoff: Backoff | null;
  /**
   * This setting acts on a round that is due while its lane has a round in flight. The due round fails at once
   * (`fail`), does not occur (`skip`), or starts beside the other round (`allow`). With `queue`, one due round waits for the
   * end of the other round, and each later one does not occur. Only a schedule from `start` reads it: a lane from `end` has
   * one round at a time.
   */
  readonly overlap: "fail" | "skip" | "queue" | "allow";
  /**
   * This setting acts when a loop is late, and one or more later planned starts also passed. An example is a computer that was
   * asleep. With `one`, one round starts for all of them. With `all`, each of them gets a round, in sequence, and at most 100
   * wait. With `none`, no round starts before the next planned start. Only a schedule from `start` reads it. The default is
   * `one`.
   */
  readonly missed?: "one" | "all" | "none" | undefined;
  /**
   * This calendar gives the planned starts in place of the period. Such a schedule is from `start`, its period has no bound and
   * its jitter is 0. The first round is at the first instant after the first delay. The default is `null`.
   */
  readonly calendar?: Calendar | null | undefined;
  /** This whole number from 1 is the count of lanes. Each lane is one instance of the machine. */
  readonly lanes: number;
  /** This budget bounds the starts of all lanes together. `null` is no bound. */
  readonly budget: Budget | null;
  /** `true`: the timers of the schedule keep a Node process alive. `false`: only the deadline of a round in flight keeps it alive. */
  readonly hold: boolean;
  /**
   * This time is the proof that a lane works. `null`: each pass is the proof, and it sets the count of failures in
   * sequence to zero. A time: a round proves its lane when it uses `reset()` of its context, or when it stays in flight
   * for this time. A round with a proof sets the count to zero before its outcome counts. A round with no proof is a
   * failure, also when it passes. Thus a stream that opens and then drops at once backs off up to its cap.
   */
  readonly stable: Extent | null;
}

/** These are the states of a lane, as in `LOOP_MACHINE`. */
export type LoopState = "idle" | "waiting" | "calling" | "hung" | "backoff" | "deferred" | "parked" | "stopped";

/** These are the events of a lane, as in `LOOP_MACHINE`. */
export type LoopEvent = "start" | "tick" | "retry" | "window" | "wake" | "answer" | "more" | "fail" | "timeout" | "late-answer" | "park" | "unpark" | "resume" | "stop";

/** This record tells that a round started. Each time is on the clock of the loop, in milliseconds. */
export interface RoundStart {
  readonly kind: "start";
  readonly loop: string;
  readonly lane: number;
  /** This number is the round, from 1. Each round of a loop has its own number, over all lanes. */
  readonly round: number;
  /** This time is the planned start. The lateness of the round is its start minus this time. */
  readonly planned: number;
  readonly start: number;
}

/** This record tells that a round ended: at its end, at its timeout, or at once because its lane was busy. */
export interface RoundEnd {
  readonly kind: "end";
  readonly loop: string;
  readonly lane: number;
  readonly round: number;
  readonly planned: number;
  readonly start: number;
  readonly end: number;
  readonly outcome: "pass" | "more" | "fail";
  /** `true`: the round was past its timeout. Its lane is `hung` until the round settles. */
  readonly timedOut: boolean;
  /** `true`: the round did not start, because the overlap is `fail` and its lane had a round in flight. */
  readonly blocked: boolean;
  /**
   * This value is the throw of the round, the error of the close of its scope, or the reason of its timeout. For a
   * pass with no proof, it is an `UnprovedRoundError`.
   */
  readonly error: unknown;
}

/** This record tells that rounds did not occur: the overlap is `skip` or `queue`, the loop was late, or its gate was closed. */
export interface RoundSkip {
  readonly kind: "skip";
  readonly loop: string;
  readonly lane: number;
  /** This time is the planned start of the first round that did not occur. */
  readonly planned: number;
  readonly at: number;
  /** This count is the number of rounds. On a calendar, a count of 1,000 is a lower bound. */
  readonly count: number;
  /** This text is the cause that the `gate` gave. Without a closed gate, the record does not have it. */
  readonly because?: string | undefined;
}

/** This record tells that a due round waits for the window of the budget. */
export interface RoundDefer {
  readonly kind: "defer";
  readonly loop: string;
  readonly lane: number;
  readonly planned: number;
  readonly at: number;
  /** This time is the end of the wait: then the lane examines the budget again. */
  readonly until: number;
}

/** A loop gives these records in the order of their events. */
export type LoopRecord = RoundStart | RoundEnd | RoundSkip | RoundDefer;

/** A round gets this context. */
export interface RoundContext {
  /** This scope of the kind `round` has the deadline of the timeout. It closes when the round settles, and at the stop. */
  readonly scope: Scope;
  /** This signal is the signal of the scope. */
  readonly signal: AbortSignal;
  readonly lane: number;
  readonly round: number;
  readonly planned: number;
  /** This count is the number of failures in sequence of the lane before this round. */
  readonly failures: number;
  /**
   * This function is the proof that the lane works: it sets the count of failures in sequence of the lane to zero. Use
   * it at a proof, for example the first useful message of a stream. Do not use it when a connection opens. Else a
   * server that refuses each connection after the handshake gets a new connection with no backoff.
   */
  reset(): void;
}

/** A next round is the backoff of a lane after one failure. Each method gives false when that backoff is over. */
export interface NextRound {
  /** This method starts the next round at once, in place of the backoff. The budget of the schedule still applies. */
  retry(): boolean;
  /** This method keeps the next round back until this time on the clock, in milliseconds. It does not make the backoff shorter. */
  hold(until: number): boolean;
  /**
   * This method moves the lane to `parked`, until this time on the clock at most. At that time, the lane goes back to its
   * backoff. A wake does not end a park. `ended` tells one time how the park ended. The method gives null for a time that
   * passed, and when the backoff is over.
   */
  park(until: number, ended?: (by: ParkEnd) => void): ParkedLane | null;
}

/**
 * This text tells how a park ended:
 *
 * - `bound`: its time passed, and the lane is in its backoff.
 * - `resume`: `resume()` ended it.
 * - `stop`: the loop stopped.
 */
export type ParkEnd = "bound" | "resume" | "stop";

/** A parked lane starts no round until the end of its park. */
export interface ParkedLane {
  /** This time on the clock, in milliseconds, is the bound of the park. */
  readonly until: number;
  /** This method ends the park: the next round starts after this delay in milliseconds. It gives false when the park is over. */
  resume(delay: number): boolean;
}

/** A round failure is a round that failed, after its lane has its next timer. */
export interface RoundFailure {
  readonly end: RoundEnd;
  /** This scope is the scope of the failed round. It is closed, or it closes when the round settles. */
  readonly scope: Scope;
  /** This count is the number of failures in sequence of the lane, with this failure. */
  readonly failures: number;
  /** This value moves the backoff of this failure. It is `null` when the lane has no backoff after the failure. */
  readonly next: NextRound | null;
}

/** A round recovery is the first proof that a lane works after one or more failures. */
export interface RoundRecovery {
  readonly loop: string;
  readonly lane: number;
  readonly round: number;
  /** This time is on the clock of the loop, in milliseconds. */
  readonly at: number;
  /** This count is the number of failures in sequence that ended. */
  readonly failures: number;
}

/** A round gives `"more"` for the next round at once, or nothing for a pass. A throw or a rejection is a failure. */
export type Round = (context: RoundContext) => void | "more" | PromiseLike<void | "more">;

/** These options tell where a loop operates and where its reports go. */
export interface LoopOptions {
  /** This name is in each record and in the instance of each transition: `<name>#<lane>`. */
  readonly name: string;
  /**
   * This scope is the parent of the scope of each round: a `process`, `service` or `phase` scope. An abort of it
   * stops the loop. Without it, the loop makes a root scope of the kind `service` and closes it at the stop.
   */
  readonly scope?: Scope | undefined;
  /** This clock is only for a loop without a scope. A loop with a scope operates on the clock of the scope. */
  readonly clock?: Clock | undefined;
  /** This function gives a number from 0 up to 1, for the jitter and the backoff. The default is `Math.random`. */
  readonly random?: (() => number) | undefined;
  /**
   * This function tells before each round why it does not start, for example `not admitted`. A round that starts gets `null`. A
   * refused round is a skip record with this text, and the lane goes to its next planned start. From `end`, the lane asks again
   * after its period, and after 100 ms at least. Give a small set of texts, because the text is an attribute of a metric. The
   * function does not throw.
   */
  readonly gate?: (() => string | null) | undefined;
  /** This function gets each record. An error of it goes to the host as an error that nothing catches, and the loop goes on. */
  readonly record?: ((record: LoopRecord) => void) | undefined;
  /**
   * This function gets each failed round, after its lane has its next timer. A blocked round did not start, thus the
   * function does not get it. From `end`, a round past its timeout comes when it settles. The entry `/diagnosis` gives
   * a function for this option.
   */
  readonly onFailure?: ((failure: RoundFailure) => void) | undefined;
  /**
   * This function gets the end of each sequence of failures: the first pass of the lane, or the first `reset()` of a
   * round. The entry `/diagnosis` gives a function for this option too.
   */
  readonly onRecovery?: ((recovery: RoundRecovery) => void) | undefined;
  /** This function gets each transition of each lane, for `replay` of `@mark1russell7/automata/replay`. */
  readonly onTransition?: ((transition: Transition) => void) | undefined;
}

/** A loop starts its rounds on the schedule. */
export interface Loop {
  readonly name: string;
  readonly schedule: Schedule;
  /** This method gives the state of each lane. */
  states(): LoopState[];
  /** This method starts each lane. A second start, or a start after the stop, does nothing. */
  start(): void;
  /**
   * This method makes a round due at once on each lane that waits for its period. It does not end a backoff, a park or the
   * wait of a budget. A lane from `end` with a round in flight starts its next round at once after that round, in its settle,
   * with no timer. A failure with a backoff comes first: then the lane waits its backoff. It gives true when it changed a
   * lane, and false before the start and after the stop.
   */
  wake(): boolean;
  /** This method gives the count of rounds whose scope did not close yet. */
  inFlight(): number;
  /** This promise resolves when no round is in flight. */
  settle(): Promise<void>;
  /**
   * This method stops the loop: no round starts after it, and no timer of the schedule stays. It aborts and closes the
   * scope of each round in flight. Its promise rejects with an `AggregateError` of the errors of those closes. A second
   * stop gives the same promise. After the stop, the loop gives no record and no transition.
   */
  stop(): Promise<void>;
}

const ZERO: Quantity = { value: 0, unit: "s" };
const UNBOUNDED: Extent = { value: "infinite", unit: "s" };
const STABLE: Quantity = { value: 30, unit: "s" };

/** This function gives a time in milliseconds: infinity for a time without a bound, and undefined for an amount that is not a time. */
const millisecondsOf = (extent: Extent): number | undefined => {
  if (!convertible(extent.unit, "s")) return undefined;
  return extent.value === "infinite" ? Number.POSITIVE_INFINITY : valueIn(extent, "ms");
};

/** This function gives the timing of a schedule: each time in milliseconds, from `time`. */
const timingOf = (schedule: Schedule, time: (field: TimeField, extent: Extent) => number): Timing => ({
  from: schedule.from,
  period: time("period", schedule.period),
  jitter: schedule.jitter,
  first: time("first", schedule.first),
  timeout: time("timeout", schedule.timeout),
  backoff: schedule.backoff,
  overlap: schedule.overlap,
  missed: schedule.missed,
  calendar: schedule.calendar,
  lanes: schedule.lanes,
  budget: schedule.budget === null ? null : { rounds: schedule.budget.rounds, per: time("window", schedule.budget.per) },
  hold: schedule.hold,
  stable: schedule.stable === null ? null : time("stable", schedule.stable),
});

/** This function gives the problems of a schedule. A loop with a schedule that has problems throws when it is made. */
export const scheduleProblems = (schedule: Schedule): string[] => {
  const notTime: Partial<Record<TimeField, string>> = {};
  const timing = timingOf(schedule, (field, extent) => {
    const ms = millisecondsOf(extent);
    if (ms !== undefined) return ms;
    notTime[field] = extent.unit;
    return Number.NaN;
  });
  return timingProblems(timing, notTime);
};

/**
 * This function gives the schedule of the health poller: from start, the jitter of the poll, no backoff and one lane.
 * A poll that is due while the last poll is in flight fails at once. The first poll is at the start by default.
 */
export const pollSchedule = (poll: Poll, options: { readonly first?: Extent; readonly hold?: boolean } = {}): Schedule => ({
  from: "start",
  period: poll.interval,
  jitter: poll.jitter,
  first: options.first ?? ZERO,
  timeout: poll.timeout,
  backoff: null,
  overlap: "fail",
  lanes: 1,
  budget: null,
  hold: options.hold ?? true,
  stable: null,
});

/**
 * This function gives the schedule of a worker loop: from end, with the sleep of the knobs as the period. The bound of
 * an iteration is the timeout. The backoff doubles from `retry_base` to `retry_cap`. Each unit of `concurrency` is one lane.
 */
export const workerSchedule = (knobs: WorkerKnobs, options: { readonly hold?: boolean } = {}): Schedule => {
  const lanes = countOf(knobs, "concurrency", "workerSchedule");
  if (!Number.isFinite(lanes)) throw new Error("workerSchedule needs a concurrency with a bound: each lane is a loop");
  return {
    from: "end",
    period: knobs.worker_sleep,
    jitter: 0,
    first: ZERO,
    timeout: knobs.unit_processing_time,
    backoff: retryOf(knobs, "workerSchedule"),
    overlap: "skip",
    lanes,
    budget: null,
    hold: options.hold ?? true,
    stable: null,
  };
};

/**
 * This function gives the schedule of a stream, for example a push feed: one round is one long connection. When a
 * connection ends, the next connection opens after the backoff. A connection proves the stream when it stays up for
 * the stable time (30 s by default), or when the round uses `reset()` at its first useful message. A connection with
 * no proof is a failure, thus a feed that drops after each open backs off up to the cap. A budget bounds the opens.
 */
export const streamSchedule = (
  backoff: Backoff,
  options: { readonly stable?: Extent; readonly budget?: Budget | null; readonly hold?: boolean } = {},
): Schedule => ({
  from: "end",
  period: ZERO,
  jitter: 0,
  first: ZERO,
  timeout: UNBOUNDED,
  backoff,
  overlap: "skip",
  lanes: 1,
  budget: options.budget ?? null,
  hold: options.hold ?? true,
  stable: options.stable ?? STABLE,
});

/**
 * This function makes a loop. It throws for a schedule with problems and for a scope of the rank of a round or higher.
 * It also throws for a clock that is not the clock of the scope. The loop starts at `start()`.
 *
 * - Each lane has at most one timer: the first delay, the period, a round at once, the backoff or the window of the budget.
 * - From `start`, the period timer starts with the round, from the planned start. A round past the timeout keeps its lane
 *   `hung`, and the period and the backoff go on.
 * - From `end`, a lane has no timer while its round is in flight. Its next timer starts when the round settles.
 * - Each round gets its scope of the kind `round`. The scope closes when the round settles, and the end record of the
 *   round comes after the close. An error of the close is a failure of the round.
 */
export const loop = (schedule: Schedule, round: Round, options: LoopOptions): Loop => {
  const problems = scheduleProblems(schedule);
  if (problems.length > 0) throw new Error(`the schedule of the loop "${options.name}" has problems: ${problems.join("; ")}`);
  return { ...runLoop(timingOf(schedule, (_, extent) => millisecondsOf(extent)!), round, options), schedule };
};
