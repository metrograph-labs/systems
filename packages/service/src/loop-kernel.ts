// The kernel of the loop core (SYS-138): the lanes, the rounds and the timers of a loop, with each time in
// milliseconds. The entry `/loop` gives it a schedule in amounts of quantity. The heartbeat, the watchdog and the ticker
// operate on it directly. At run time it loads only the clock, the scope and the backoff of this package: no `node:`
// module, no zod and no quantity. Thus the entries `/heartbeat` and `/channel` stay small for a client in a browser.

import type { Transition } from "@mark1russell7/automata/replay";
import type { Backoff } from "./backoff.ts";
import { backoffDelay, backoffProblems } from "./backoff.ts";
import type { Cancel } from "./clock.ts";
import { realClock } from "./clock.ts";
import type { Calendar, Loop, LoopEvent, LoopOptions, LoopRecord, LoopState, NextRound, ParkEnd, Round, RoundContext, RoundEnd } from "./loop.ts";
import type { Scope } from "./scope.ts";
import { SCOPE_RANK, rootScope } from "./scope.ts";

/** This id is the id of `LOOP_MACHINE`. The kernel names it here, thus it does not load the machine documents. */
export const LOOP_MACHINE_ID = "service.machine.loop";

/** A timing is a schedule with each time in milliseconds on the clock of the loop. A time without a bound is infinity. */
export interface Timing {
  readonly from: "start" | "end";
  readonly period: number;
  readonly jitter: number;
  readonly first: number;
  readonly timeout: number;
  readonly backoff: Backoff | null;
  readonly overlap: "fail" | "skip" | "queue" | "allow";
  /** The rule of the starts that a late loop missed. The default is `one`. */
  readonly missed?: "one" | "all" | "none" | undefined;
  /** The calendar gives the planned starts in place of the period. */
  readonly calendar?: Calendar | null | undefined;
  readonly lanes: number;
  /** The budget: at most `rounds` starts in each window of `per` milliseconds. */
  readonly budget: { readonly rounds: number; readonly per: number } | null;
  readonly hold: boolean;
  readonly stable: number | null;
}

/** These are the times of a timing. The window is the `per` of the budget. */
export type TimeField = "period" | "first" | "timeout" | "window" | "stable";

/**
 * This function gives the problems of a timing. `notTime` gives the unit of each field of a schedule that is not a
 * time. The function names that unit, and it does not examine the value.
 */
export const timingProblems = (timing: Timing, notTime: Partial<Record<TimeField, string>> = {}): string[] => {
  const problems: string[] = [];
  const time = (field: TimeField, name: string, ms: number): number | undefined => {
    const unit = notTime[field];
    if (unit === undefined) return ms;
    problems.push(`the ${name} in ${unit} is not a time`);
    return undefined;
  };
  if (timing.from !== "start" && timing.from !== "end") problems.push(`the from ${String(timing.from)} is not start or end`);
  if (!["fail", "skip", "queue", "allow"].includes(timing.overlap)) problems.push(`the overlap ${String(timing.overlap)} is not fail, skip, queue or allow`);
  if (timing.missed !== undefined && !["one", "all", "none"].includes(timing.missed)) problems.push(`the missed ${String(timing.missed)} is not one, all or none`);
  if (timing.calendar != null) {
    if (timing.from !== "start") problems.push("a calendar gives planned starts: use it with from start");
    if (timing.period !== Number.POSITIVE_INFINITY) problems.push("a calendar takes the place of the period: give a period without a bound");
    if (timing.jitter !== 0) problems.push("a jitter is a fraction of the period, and a calendar has no period: give the jitter 0");
  }
  const period = time("period", "period", timing.period);
  if (period !== undefined && !(period >= 0)) problems.push(`the period of ${period} ms is less than zero`);
  if (period === 0 && timing.from === "start") problems.push("a schedule from start needs a period above zero: each next round of a zero period is already late");
  const first = time("first", "first delay", timing.first);
  if (first !== undefined && !(first >= 0)) problems.push(`the first delay of ${first} ms is less than zero`);
  const timeout = time("timeout", "timeout", timing.timeout);
  if (timeout !== undefined && !(timeout > 0)) problems.push(`the timeout of ${timeout} ms is not above zero`);
  if (!(timing.jitter >= 0 && timing.jitter < 1)) problems.push(`the jitter ${timing.jitter} is not a fraction from 0 and below 1`);
  if (!(Number.isInteger(timing.lanes) && timing.lanes >= 1)) problems.push(`the lanes ${timing.lanes} are not a whole number from 1`);
  if (timing.backoff !== null) {
    for (const problem of backoffProblems(timing.backoff)) problems.push(`the backoff: ${problem}`);
    if (timing.from === "start" && timing.overlap === "allow")
      problems.push("a backoff spaces the rounds of a lane, and the overlap allow starts a round at each due time: give one of the two");
  }
  if (timing.budget !== null) {
    const { rounds, per } = timing.budget;
    if (!(Number.isInteger(rounds) && rounds >= 1)) problems.push(`the rounds ${rounds} of the budget are not a whole number from 1`);
    const window = time("window", "window of the budget", per);
    if (window !== undefined && !(window > 0 && Number.isFinite(window))) problems.push("the window of the budget is not a time above zero with a bound");
  }
  if (timing.stable !== null) {
    const stable = time("stable", "stable time", timing.stable);
    if (stable !== undefined && !(stable >= 0)) problems.push(`the stable time of ${stable} ms is less than zero`);
  }
  return problems;
};

/** A late loop skips its rounds one period at a time, up to this count of periods. Past it, one step skips whole periods. */
const STEPS = 64;

/** A late loop on a calendar counts its missed starts one at a time, up to this count. Past it, the count of the record is a lower bound. */
const COUNTED = 1000;

/** With `missed: "all"`, at most this count of starts waits in a lane. The later starts go to the skip record. */
const MOST_WAITING = 100;

/** A timer of a calendar reads the wall clock again after this time at most. Thus a step of the wall clock moves the start. */
const RECHECK = 60_000;

/** From end: a lane asks a closed gate again after this time at least. Thus a period of zero does not turn into a busy loop. */
const REFUSED = 100;

/** A round in flight, from its start until its scope closes. */
interface Flight {
  readonly round: number;
  readonly planned: number;
  readonly start: number;
  readonly scope: Scope;
  /** `true` after the timeout of the round. */
  late: boolean;
  /** `true` after the round settles. */
  done: boolean;
  /** `true` after the round used `reset()`. */
  proved: boolean;
  /** From end: the end record of a round past its timeout, until the round settles. */
  expired: RoundEnd | null;
}

/** The next timer of a lane. A lane has at most one. */
interface Next {
  readonly kind: "first" | "period" | "now" | "backoff" | "window" | "park";
  /** The time on the clock at which the timer fires. */
  readonly at: number;
  cancel: Cancel | undefined;
  /** Of a park: this function gets its end. */
  ended?: ((by: ParkEnd) => void) | undefined;
}

interface Lane {
  readonly index: number;
  readonly instance: string;
  readonly flights: Set<Flight>;
  started: boolean;
  next: Next | null;
  failures: number;
  /** From end: a wake came while the round was in flight. */
  woken: boolean;
  /** From start: the planned starts that wait for the end of the round in flight. */
  readonly waiting: number[];
  /**
   * The next planned start, when the lane holds it apart from its timer. On a calendar, it is an instant of the wall clock, and
   * infinity after the last one. On a period, it is a time of the clock, and it is null while the timer holds the start.
   */
  tick: number | null;
}

/** Planned starts that do not occur: the first one, their count, and the cause when the gate is closed. */
interface Skipped {
  readonly first: number;
  readonly count: number;
  readonly because?: string | undefined;
}

const isTimeout = (reason: unknown): boolean =>
  typeof reason === "object" && reason !== null && (reason as { readonly name?: unknown }).name === "TimeoutError";

/** This function gives the error of a round that passed with no proof that its lane works. */
const unproved = (duration: number, stable: number): Error => {
  const error = new Error(`The round ended after ${duration} ms with no proof: no reset() and less than the stable time of ${stable} ms.`);
  error.name = "UnprovedRoundError";
  return error;
};

/**
 * This function makes a loop on a timing. It throws for a timing with problems and for a scope of the rank of a round or
 * higher. It also throws for a clock that is not the clock of the scope. The loop starts at `start()`.
 *
 * - Each lane has at most one timer. It is for the first delay, the period, a round at once, the backoff, the budget or a park.
 * - From `start`, the period timer starts with the round, from the planned start. A round past the timeout keeps its lane
 *   `hung`, and the period and the backoff go on.
 * - From `end`, a lane has no timer while its round is in flight. Its next timer starts when the round settles.
 * - Each round gets its scope of the kind `round`. The scope closes when the round settles, and the end record of the
 *   round comes after the close. An error of the close is a failure of the round.
 */
export const runLoop = (timing: Timing, round: Round, options: LoopOptions): Omit<Loop, "schedule"> => {
  const name = options.name;
  const problems = timingProblems(timing);
  if (problems.length > 0) throw new Error(`the schedule of the loop "${name}" has problems: ${problems.join("; ")}`);
  if (options.scope !== undefined && SCOPE_RANK[options.scope.kind] >= SCOPE_RANK.round)
    throw new Error(`the loop "${name}" needs a process, service or phase scope for its rounds, not a ${options.scope.kind}`);
  if (options.scope !== undefined && options.clock !== undefined && options.clock !== options.scope.clock)
    throw new Error(`the loop "${name}" operates on the clock of its scope: give a clock or a scope, not two clocks`);
  const owned = options.scope === undefined;
  const parent = options.scope ?? rootScope({ name, kind: "service", clock: options.clock ?? realClock });
  const clock = parent.clock;
  const random = options.random ?? Math.random;
  const { period, first, timeout, stable, backoff, budget, overlap } = timing;
  const missed = timing.missed ?? "one";
  const calendar = timing.calendar ?? null;

  let started = false;
  let stopped = false;
  let stopping: Promise<void> | undefined;
  let count = 0;
  /** The starts in the window of the budget: at most `budget.rounds`, the oldest first. */
  const starts: number[] = [];
  /** Each round until its scope closes. */
  const pending = new Set<Flight>();
  let waiters: Array<() => void> = [];
  const lanes: Lane[] = Array.from({ length: timing.lanes }, (_, index) => ({
    index,
    instance: `${name}#${index}`,
    flights: new Set<Flight>(),
    started: false,
    next: null,
    failures: 0,
    woken: false,
    waiting: [],
    tick: null,
  }));

  // The reports leave in order, after the change of state that they report. A change operates no code of the caller.
  const out: Array<() => void> = [];
  let holding = 0;
  let flushing = false;
  const flush = (): void => {
    if (holding > 0 || flushing) return;
    flushing = true;
    try {
      for (let next = out.shift(); next !== undefined; next = out.shift()) {
        try {
          next();
        } catch (error) {
          // an error of a reader is the reader's: the host gets it, and the state of the loop stays whole
          queueMicrotask(() => {
            throw error;
          });
        }
      }
    } finally {
      flushing = false;
    }
  };
  const report = (record: LoopRecord): void => {
    const write = options.record;
    if (write !== undefined && !stopped) out.push(() => write(record));
  };

  const stateOf = (lane: Lane): LoopState => {
    if (stopped) return "stopped";
    if (!lane.started) return "idle";
    if (lane.flights.size > 0) {
      for (const flight of lane.flights) if (flight.late) return "hung";
      return "calling";
    }
    if (lane.next?.kind === "window") return "deferred";
    if (lane.next?.kind === "backoff") return "backoff";
    if (lane.next?.kind === "park") return "parked";
    return "waiting";
  };

  const act = (lane: Lane, on: LoopEvent, change: () => void): void => {
    const from = stateOf(lane);
    holding += 1;
    try {
      change();
    } finally {
      holding -= 1;
    }
    const to = stateOf(lane);
    const tell = options.onTransition;
    if (tell !== undefined && !stopped) {
      const transition: Transition = { machine: LOOP_MACHINE_ID, instance: lane.instance, from, on, to, at: clock.now() };
      out.push(() => tell(transition));
    }
    flush();
  };

  const jittered = (): number => (timing.jitter === 0 ? period : period * (1 + timing.jitter * (2 * random() - 1)));

  const cancel = (lane: Lane): void => {
    lane.next?.cancel?.();
    lane.next = null;
  };

  /** On a calendar: the next instant after `instant`, or infinity after the last one. */
  const instantAfter = (instant: number): number => calendar!.next(instant) ?? Number.POSITIVE_INFINITY;

  /** On a calendar: the next planned start of a lane on the clock of the loop. */
  const tickTime = (lane: Lane): number => clock.now() + lane.tick! - calendar!.wall();

  const arm = (lane: Lane, kind: Next["kind"], delay: number, planned: number): void => {
    cancel(lane);
    if (!Number.isFinite(delay)) return;
    const next: Next = { kind, at: clock.now() + Math.max(0, delay), cancel: undefined };
    lane.next = next;
    const dated = calendar !== null && (kind === "first" || kind === "period");
    const set = (wait: number): void => {
      const timer = clock.after(Math.max(0, dated ? Math.min(wait, RECHECK) : wait), fire);
      if (!timing.hold) timer.unref?.();
      next.cancel = timer;
    };
    const fire = (): void => {
      if (lane.next !== next || stopped) return;
      if (kind === "park") return unpark(lane, next);
      if (!dated) return due(lane, kind === "backoff" ? "retry" : kind === "window" ? "window" : "tick", planned, true);
      // the wall clock decides, because it can step or stop while the timer runs
      const time = tickTime(lane);
      if (time > clock.now()) return set(time - clock.now());
      lane.tick = instantAfter(lane.tick!);
      due(lane, "tick", time, true);
    };
    set(delay);
  };

  const armBackoff = (lane: Lane, now: number): void => {
    const delay = backoffDelay(backoff!, lane.failures, random);
    arm(lane, "backoff", delay, now + delay);
  };

  /** The park of a lane ended. The report goes to the owner of the park after the change of state. */
  const endPark = (park: Next, by: ParkEnd): void => {
    const { ended } = park;
    if (ended !== undefined) out.push(() => ended(by));
  };

  /** A park is at its bound: the lane goes back to its own backoff. */
  const unpark = (lane: Lane, park: Next): void =>
    act(lane, "unpark", () => {
      endPark(park, "bound");
      armBackoff(lane, clock.now());
    });

  /**
   * A round failed, and its lane has its next timer. The report goes to `onFailure` after the change of state. Its
   * `next` moves only the backoff of this failure: after that backoff fires or stops, it does nothing.
   */
  const failed = (lane: Lane, flight: Flight, end: RoundEnd): void => {
    const tell = options.onFailure;
    if (tell === undefined) return;
    const failures = lane.failures;
    let own = lane.next?.kind === "backoff" ? lane.next : null;
    const next: NextRound | null =
      own === null
        ? null
        : {
            retry: (): boolean => {
              if (stopped || own === null || lane.next !== own || lane.flights.size > 0) return false;
              due(lane, "retry", clock.now(), false);
              return true;
            },
            hold: (until: number): boolean => {
              if (stopped || own === null || lane.next !== own || !Number.isFinite(until)) return false;
              if (until > own.at) {
                arm(lane, "backoff", until - clock.now(), until);
                own = lane.next;
              }
              return true;
            },
            park: (until, ended) => {
              const now = clock.now();
              if (stopped || own === null || lane.next !== own || !(Number.isFinite(until) && until > now)) return null;
              act(lane, "park", () => arm(lane, "park", until - now, until));
              const park = lane.next as Next;
              park.ended = ended;
              return {
                until,
                resume: (delay) => {
                  if (stopped || lane.next !== park) return false;
                  act(lane, "resume", () => {
                    endPark(park, "resume");
                    const at = clock.now();
                    arm(lane, "backoff", delay, at + delay);
                  });
                  return true;
                },
              };
            },
          };
    out.push(() => {
      if (!stopped) tell({ end, scope: flight.scope, failures, next });
    });
  };

  /** A lane has a proof that it works: the count of its failures goes to zero. */
  const recovered = (lane: Lane, flight: Flight, now: number): void => {
    const failures = lane.failures;
    lane.failures = 0;
    const tell = options.onRecovery;
    if (tell === undefined || failures === 0) return;
    out.push(() => {
      if (!stopped) tell({ loop: name, lane: lane.index, round: flight.round, at: now, failures });
    });
  };

  /** This function records starts that do not occur, with the cause that the gate gives. */
  const skip = (lane: Lane, { first, count: skips, because }: Skipped, now: number): void =>
    report({ kind: "skip", loop: name, lane: lane.index, planned: first, at: now, count: skips, ...(because === undefined ? {} : { because }) });

  /**
   * From start: the next planned start after `planned` and after `now`. The planned starts that passed are one skip record. With
   * `missed: "all"`, they wait in the lane, but not when the gate is closed.
   */
  const planNext = (lane: Lane, planned: number, now: number, skipped: Skipped | null): void => {
    let next = calendar !== null ? tickTime(lane) : (lane.tick ?? planned + jittered());
    if (calendar === null) lane.tick = null;
    let firstSkipped = skipped?.first ?? next;
    let skips = skipped?.count ?? 0;
    const keeps = missed === "all" && skipped?.because === undefined;
    while (next <= now) {
      const kept = keeps && lane.waiting.length < MOST_WAITING;
      if (kept) lane.waiting.push(next);
      else if (skips === 0) firstSkipped = next;
      const gap = now - next;
      if (calendar !== null) {
        if (!kept) skips += 1;
        lane.tick = instantAfter(skips < COUNTED ? lane.tick! : calendar.wall());
        next = tickTime(lane);
      } else if (!kept && gap > period * STEPS) {
        const whole = Math.floor(gap / period);
        next += whole * period;
        skips += whole;
      } else {
        next += jittered();
        if (!kept) skips += 1;
      }
    }
    if (skips > 0) skip(lane, { first: firstSkipped, count: skips, because: skipped?.because }, now);
    arm(lane, "period", next - now, next);
  };

  /** From start: this function gives true when the planned start after `planned` passed too, thus the loop missed `planned`. */
  const passed = (lane: Lane, planned: number, now: number): boolean => (calendar !== null ? tickTime(lane) : planned + period) <= now;

  /**
   * From end: the timer of a lane after its round, at the settle. It gives true for a wake during the round. Then the
   * next round starts at once after the settle, with no timer, as a wake of a waiting lane does. A "more" gets a timer
   * of zero, thus the event loop can do other work between the rounds.
   */
  const rest = (lane: Lane, outcome: "pass" | "more" | "fail", now: number): boolean => {
    const woken = lane.woken;
    lane.woken = false;
    if (outcome === "more") arm(lane, "now", 0, now);
    else if (outcome === "fail" && backoff !== null) armBackoff(lane, now);
    else if (woken) return true;
    else {
      const delay = jittered();
      arm(lane, "period", delay, now + delay);
    }
    return false;
  };

  /** A round is due on a lane, from its timer (`fired`) or from a wake. */
  const due = (lane: Lane, on: "tick" | "retry" | "window" | "wake", planned: number, fired: boolean): void =>
    act(lane, on, () => {
      // a timer that fired is done. A wake keeps the timer of a busy lane
      if (fired) lane.next = null;
      const now = clock.now();
      if (missed === "none" && fired && on === "tick" && timing.from === "start" && passed(lane, planned, now)) planNext(lane, planned, now, { first: planned, count: 1 });
      else if (lane.flights.size > 0) overlapping(lane, planned, now);
      else {
        cancel(lane);
        begin(lane, planned, now);
      }
    });

  /** From start: a round is due, and its lane has a round in flight. */
  const overlapping = (lane: Lane, planned: number, now: number): void => {
    if (overlap === "allow") return begin(lane, planned, now);
    if ((overlap === "queue" && lane.waiting.length === 0) || (missed === "all" && lane.waiting.length < MOST_WAITING && passed(lane, planned, now))) {
      lane.waiting.push(planned);
      if (lane.next === null) planNext(lane, planned, now, null);
      return;
    }
    if (overlap !== "fail") {
      if (lane.next === null) planNext(lane, planned, now, { first: planned, count: 1 });
      else skip(lane, { first: planned, count: 1 }, now);
      return;
    }
    count += 1;
    lane.failures += 1;
    report({ kind: "end", loop: name, lane: lane.index, round: count, planned, start: now, end: now, outcome: "fail", timedOut: false, blocked: true, error: undefined });
    if (backoff !== null) armBackoff(lane, now);
    else if (lane.next === null) planNext(lane, planned, now, null);
  };

  /** The budget has a start for the lane at `now`, or the lane waits for the window. */
  const spend = (lane: Lane, planned: number, now: number): boolean => {
    if (budget === null) return true;
    if (starts.length >= budget.rounds && now < starts[0]! + budget.per) {
      const until = starts[0]! + budget.per;
      report({ kind: "defer", loop: name, lane: lane.index, planned, at: now, until });
      arm(lane, "window", until - now, planned);
      return false;
    }
    starts.push(now);
    if (starts.length > budget.rounds) starts.shift();
    return true;
  };

  /** A round is due on a lane. It starts, or it waits for the window of the budget. With a closed gate, it does not occur. */
  const begin = (lane: Lane, planned: number, now: number): void => {
    const because = options.gate?.() ?? undefined;
    if (because !== undefined) {
      const skipped: Skipped = { first: lane.waiting[0] ?? planned, count: Math.max(1, lane.waiting.length), because };
      lane.waiting.length = 0;
      if (timing.from === "start") return planNext(lane, planned, now, skipped);
      skip(lane, skipped, now);
      const delay = Math.max(jittered(), REFUSED);
      return arm(lane, "period", delay, now + delay);
    }
    if (!spend(lane, planned, now)) return;
    // a start that waits comes before a start of the backoff, of a "more" or of the window
    const own = lane.waiting.shift() ?? planned;
    if (timing.from === "start") planNext(lane, planned, now, null);
    else cancel(lane);
    launch(lane, own, now);
    if (overlap === "allow") drain(lane, now);
  };

  /** From start: the planned starts that wait in a lane start, one after the other, or all at once with the overlap `allow`. */
  const drain = (lane: Lane, now: number): void => {
    while (lane.waiting.length > 0 && (overlap === "allow" || lane.flights.size === 0)) {
      // the timer of a backoff, a park, a "more" or a window starts the next one
      if (lane.next !== null && lane.next.kind !== "period") return;
      const because = options.gate?.() ?? undefined;
      if (because !== undefined) {
        skip(lane, { first: lane.waiting[0]!, count: lane.waiting.length, because }, now);
        lane.waiting.length = 0;
        return;
      }
      // the window takes the timer of the period, thus the lane holds its next planned start
      if (calendar === null) lane.tick = lane.next?.at ?? null;
      if (!spend(lane, lane.waiting[0]!, now)) return;
      if (calendar === null) lane.tick = null;
      launch(lane, lane.waiting.shift()!, now);
    }
  };

  const launch = (lane: Lane, planned: number, now: number): void => {
    count += 1;
    const number = count;
    const scope = parent.entry("round", `${lane.instance}.${number}`, {
      timeout: Number.isFinite(timeout) ? timeout : undefined,
      trace: undefined,
      identity: undefined,
    });
    const flight: Flight = { round: number, planned, start: now, scope, late: false, done: false, proved: false, expired: null };
    lane.flights.add(flight);
    pending.add(flight);
    report({ kind: "start", loop: name, lane: lane.index, round: number, planned, start: now });
    scope.signal.addEventListener("abort", () => expire(lane, flight), { once: true });
    const context: RoundContext = {
      scope,
      signal: scope.signal,
      lane: lane.index,
      round: number,
      planned,
      failures: lane.failures,
      reset: () => {
        if (flight.done || flight.late || stopped) return;
        flight.proved = true;
        recovered(lane, flight, clock.now());
        flush();
      },
    };
    // the round starts after the change of state: thus a round that stops or wakes the loop sees a whole state
    void Promise.resolve()
      .then(() => round(context))
      .then(
        (value): "pass" | "more" => (value === "more" ? "more" : "pass"),
        (error: unknown) => ({ error }),
      )
      .then((result) => finish(lane, flight, result));
  };

  /** This function gives true if a round has its proof at `now`: with a stable time, a `reset()` or the stable time in flight. */
  const proven = (flight: Flight, now: number): boolean => stable !== null && (flight.proved || now - flight.start >= stable);

  /** The deadline of a round: the round is a failure, and its lane stays `hung` until the round settles. */
  const expire = (lane: Lane, flight: Flight): void => {
    const reason: unknown = flight.scope.signal.reason;
    if (stopped || flight.done || parent.signal.aborted || !isTimeout(reason)) return;
    act(lane, "timeout", () => {
      const now = clock.now();
      flight.late = true;
      if (proven(flight, now)) recovered(lane, flight, now);
      lane.failures += 1;
      const end: RoundEnd = { kind: "end", loop: name, lane: lane.index, round: flight.round, planned: flight.planned, start: flight.start, end: now, outcome: "fail", timedOut: true, blocked: false, error: reason };
      report(end);
      if (timing.from === "end") {
        // the lane has no timer until the round settles, thus the failure is told then
        flight.expired = end;
        return;
      }
      if (backoff !== null) armBackoff(lane, now);
      failed(lane, flight, end);
    });
  };

  const finish = async (lane: Lane, flight: Flight, result: "pass" | "more" | { readonly error: unknown }): Promise<void> => {
    flight.done = true;
    let closeError: unknown;
    let closeFailed = false;
    try {
      await flight.scope.close();
    } catch (error) {
      closeFailed = true;
      closeError = error;
    }
    // from end: a wake came during the round, and the next round starts after the settle
    let wakeNow = false;
    try {
      if (stopped) lane.flights.delete(flight);
      else if (flight.late) {
        act(lane, "late-answer", () => {
          lane.flights.delete(flight);
          if (timing.from === "end") wakeNow = rest(lane, "fail", clock.now());
          else drain(lane, clock.now());
          if (flight.expired !== null) failed(lane, flight, flight.expired);
        });
      } else {
        const now = clock.now();
        const thrown = typeof result === "object";
        let outcome: "pass" | "more" | "fail" = thrown || closeFailed ? "fail" : result;
        let error: unknown = thrown ? result.error : closeError;
        const proof = proven(flight, now);
        if (stable !== null && !proof && outcome !== "fail") {
          outcome = "fail";
          error = unproved(now - flight.start, stable);
        }
        act(lane, outcome === "pass" ? "answer" : outcome, () => {
          lane.flights.delete(flight);
          if (proof || outcome !== "fail") recovered(lane, flight, now);
          if (outcome === "fail") lane.failures += 1;
          const end: RoundEnd = { kind: "end", loop: name, lane: lane.index, round: flight.round, planned: flight.planned, start: flight.start, end: now, outcome, timedOut: false, blocked: false, error };
          report(end);
          if (timing.from === "end") wakeNow = rest(lane, outcome, now);
          else if (outcome === "more") arm(lane, "now", 0, now);
          else if (outcome === "fail" && backoff !== null) armBackoff(lane, now);
          else drain(lane, now);
          if (outcome === "fail") failed(lane, flight, end);
        });
      }
      // a reader of the settle can stop the loop: then no round starts
      if (wakeNow && !stopped) due(lane, "wake", clock.now(), false);
    } finally {
      pending.delete(flight);
      if (pending.size === 0) {
        const done = waiters;
        waiters = [];
        for (const resolve of done) resolve();
      }
    }
  };

  const onParentAbort = (): void => {
    void stop().catch(() => undefined);
  };

  const stop = (): Promise<void> => {
    if (stopping !== undefined) return stopping;
    const froms = lanes.map(stateOf);
    stopped = true;
    for (const lane of lanes) {
      if (lane.next?.kind === "park") endPark(lane.next, "stop");
      cancel(lane);
    }
    if (!owned) parent.signal.removeEventListener("abort", onParentAbort);
    const flights = [...pending];
    stopping = (async () => {
      const errors: unknown[] = [];
      const closes = owned ? [parent.close()] : flights.map((flight) => flight.scope.close());
      for (const result of await Promise.allSettled(closes)) if (result.status === "rejected") errors.push(result.reason);
      if (errors.length > 0) throw new AggregateError(errors, `The loop "${name}" closed its rounds with ${errors.length} errors.`);
    })();
    const tell = options.onTransition;
    if (tell !== undefined) {
      const at = clock.now();
      lanes.forEach((lane, index) => {
        const transition: Transition = { machine: LOOP_MACHINE_ID, instance: lane.instance, from: froms[index]!, on: "stop", to: "stopped", at };
        out.push(() => tell(transition));
      });
    }
    flush();
    return stopping;
  };

  if (!owned) {
    if (parent.signal.aborted) void stop().catch(() => undefined);
    else parent.signal.addEventListener("abort", onParentAbort, { once: true });
  }

  return {
    name,
    states: () => lanes.map(stateOf),
    start: () => {
      if (started || stopped) return;
      started = true;
      for (const lane of lanes)
        act(lane, "start", () => {
          lane.started = true;
          if (calendar === null) return arm(lane, "first", first, clock.now() + first);
          lane.tick = instantAfter(calendar.wall() + first);
          arm(lane, "first", tickTime(lane) - clock.now(), tickTime(lane));
        });
    },
    wake: () => {
      if (!started || stopped) return false;
      let changed = false;
      for (const lane of lanes) {
        const kind = lane.next?.kind;
        if (kind === "backoff" || kind === "window" || kind === "park") continue;
        changed = true;
        if (timing.from === "end" && lane.flights.size > 0)
          act(lane, "wake", () => {
            lane.woken = true;
          });
        else due(lane, "wake", clock.now(), false);
      }
      return changed;
    },
    inFlight: () => pending.size,
    settle: () => (pending.size === 0 ? Promise.resolve() : new Promise<void>((resolve) => waiters.push(resolve))),
    stop,
  };
};
