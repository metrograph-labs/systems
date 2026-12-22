// @mark1russell7/service/throttle: a trailing throttle on a clock. It starts a function one time in each gap at
// most, and the newest value of a gap always gets its turn. Thus a fast source does not fill a slow reader, and the
// last state is not lost. The entry imports only ./clock.ts: no `node:` module and no zod. Thus a client in a browser
// can use it.

import { realClock, type Clock } from "./clock.ts";

/**
 * The end of one value in a throttle.
 * - `first`: the function got the value at once, because no gap was open.
 * - `waited`: the function got the value at the end of a gap.
 * - `replaced`: a newer value of the same lane took the place of the value.
 * - `dropped`: the throttle stopped before the turn of the value.
 */
export type ThrottleOutcome = "first" | "waited" | "replaced" | "dropped";

/** These options are for `throttle`. */
export interface ThrottleOptions<T, Lane extends string = string> {
  /** The least time between two starts of the function, in milliseconds: a finite number of 0 or more. With 0, no value waits. */
  readonly gapMs: number;
  /**
   * The lanes, the most urgent lane first. Each lane keeps its own newest value. At the end of a gap, the first lane
   * with a value gets the turn, and the other lanes wait for one more gap. The default is one lane.
   */
  readonly lanes?: readonly [Lane, ...Lane[]] | undefined;
  /** The clock of the gap. The default is the real clock. */
  readonly clock?: Pick<Clock, "now" | "after"> | undefined;
  /** This function gets the end of each value, one time for each value. Count the outcomes in a metric with it. */
  readonly onOutcome?: ((outcome: ThrottleOutcome, value: T, lane: Lane) => void) | undefined;
}

/** A throttle of one function. */
export interface Throttle<T, Lane extends string = string> {
  /**
   * This method gives a value to the throttle. With no open gap, the function gets it at once. Else the value waits,
   * and it replaces the value that waits in its lane. The default lane is the last one, which is the least urgent.
   *
   * @throws RangeError - The throttle does not have the lane.
   */
  give(value: T, lane?: Lane): void;
  /** This method stops the timer and drops the values that wait. After it, `give` does nothing. A second use does nothing. */
  stop(): void;
  /** The count of the values that wait: at most one for each lane. */
  readonly waiting: number;
}

/** The name of the lane of a throttle with no lanes. */
const ONE_LANE = "default";

/**
 * This function makes a trailing throttle of `run`. The first value goes to `run` at once, and each start opens a gap of
 * `gapMs`. Only the newest value of each lane waits, and it gets its turn at the end of a gap.
 *
 * An error of `run` goes to the caller of `give`, or to the timer of the clock. It does not stop the throttle: the gap
 * is open, and the other values keep their turns.
 *
 * @param run - The function that gets the values. It can use `give` and `stop`.
 * @param options - The gap, the lanes, the clock and the function that gets the outcomes.
 * @throws RangeError - The gap is not a finite number of 0 or more, or two lanes have one name.
 */
export function throttle<T, Lane extends string = string>(run: (value: T, lane: Lane) => void, options: ThrottleOptions<T, Lane>): Throttle<T, Lane> {
  const { gapMs, onOutcome } = options;
  if (!Number.isFinite(gapMs) || gapMs < 0) throw new RangeError(`The gap is ${String(gapMs)}, and it must be a finite number of 0 or more.`);
  const lanes: readonly Lane[] = options.lanes ?? [ONE_LANE as Lane];
  if (new Set(lanes).size !== lanes.length) throw new RangeError(`Two lanes have one name: ${lanes.join(", ")}.`);
  const lowest = lanes[lanes.length - 1]!;
  const clock = options.clock ?? realClock;
  const waiting = new Map<Lane, { readonly value: T }>();
  /** The end of the open gap. A time in the past is a gap that ended. */
  let due = Number.NEGATIVE_INFINITY;
  let cancel: (() => void) | undefined;
  let stopped = false;

  const start = (value: T, lane: Lane, outcome: ThrottleOutcome): void => {
    due = clock.now() + gapMs;
    // The timer of the next turn is there before `run`, so an error of `run` does not lose a value.
    if (waiting.size > 0) arm(gapMs);
    onOutcome?.(outcome, value, lane);
    run(value, lane);
  };

  const arm = (ms: number): void => {
    cancel = clock.after(ms, turn);
  };

  const turn = (): void => {
    cancel = undefined;
    const early = due - clock.now();
    // A timer of a browser can come some microseconds before its time. One millisecond more keeps the gap whole.
    if (early > 0) return arm(Math.max(1, early));
    const lane = lanes.find((name) => waiting.has(name));
    if (lane === undefined) return;
    const { value } = waiting.get(lane)!;
    waiting.delete(lane);
    start(value, lane, "waited");
  };

  return {
    give(value, lane = lowest) {
      if (!lanes.includes(lane)) throw new RangeError(`The throttle has no lane ${lane}. Its lanes are ${lanes.join(", ")}.`);
      if (stopped) return;
      const left = due - clock.now();
      if (cancel === undefined && left <= 0) {
        start(value, lane, "first");
        return;
      }
      const old = waiting.get(lane);
      waiting.set(lane, { value });
      if (cancel === undefined) arm(left);
      if (old !== undefined) onOutcome?.("replaced", old.value, lane);
    },
    stop() {
      if (stopped) return;
      stopped = true;
      cancel?.();
      cancel = undefined;
      const left = [...waiting];
      waiting.clear();
      for (const [lane, { value }] of left) onOutcome?.("dropped", value, lane);
    },
    get waiting() {
      return waiting.size;
    },
  };
}
